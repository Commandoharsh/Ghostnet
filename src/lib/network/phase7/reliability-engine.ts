import { AckManager } from "./ack-manager";
import { DeliveryTracker } from "./delivery-tracker";
import { NodeHealthMonitor } from "./node-health-monitor";
import { PartitionRecoveryCoordinator } from "./partition-recovery";
import { RetryManager } from "./retry-manager";
import { RouteRecoveryCoordinator } from "./route-recovery";
import type {
  Clock, DeliveryRecord, MessageId, NodeId, ReliabilityMesh, ReliabilityQueue, RetryPolicy,
} from "./types";
import { systemClock } from "./types";

export interface ReliabilityEngineOptions {
  retryPolicy?: Partial<RetryPolicy>;
  ackTimeoutMs?: number;
  clock?: Clock;
  random?: () => number;
  onNeighborUnreachable?: (nodeId: NodeId) => void;
  onNetworkStateChange?: (state: "online" | "partitioned") => void;
}

export class ReliabilityEngine {
  readonly acknowledgments: AckManager;
  readonly deliveries: DeliveryTracker;
  readonly health: NodeHealthMonitor;
  readonly partitions: PartitionRecoveryCoordinator;
  private readonly retry: RetryManager;
  private readonly routes: RouteRecoveryCoordinator;
  private readonly clock: Clock;
  private readonly ackTimeoutMs: number;
  private readonly unsubscribePartition: () => void;
  private closed = false;

  constructor(
    private readonly queue: ReliabilityQueue,
    private readonly mesh: ReliabilityMesh,
    private readonly options: ReliabilityEngineOptions = {},
  ) {
    this.clock = options.clock ?? systemClock;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 15_000;
    if (!Number.isFinite(this.ackTimeoutMs) || this.ackTimeoutMs <= 0) {
      throw new RangeError("ackTimeoutMs must be > 0");
    }
    this.retry = new RetryManager(options.retryPolicy, options.random);
    this.acknowledgments = new AckManager(this.clock);
    this.deliveries = new DeliveryTracker(this.clock);
    this.health = new NodeHealthMonitor({}, this.clock);
    this.partitions = new PartitionRecoveryCoordinator(() => this.clock.now());
    this.routes = new RouteRecoveryCoordinator(mesh);
    this.unsubscribePartition = this.partitions.subscribe((event) => {
      options.onNetworkStateChange?.(event.current);
    });
  }

  registerNeighbor(nodeId: NodeId): void {
    this.ensureOpen();
    this.health.register(nodeId);
  }

  recordHeartbeat(nodeId: NodeId): void {
    this.ensureOpen();
    this.health.heartbeat(nodeId);
  }

  async trackOutgoing(messageId: MessageId, destination: NodeId): Promise<DeliveryRecord> {
    this.ensureOpen();
    const queued = await this.queue.getMessage(messageId);
    if (!queued) throw new Error(`Message ${messageId} was not found in the Phase 5 queue`);
    if (queued.destination !== destination) throw new Error("Destination does not match queued message");
    return this.deliveries.create(messageId, destination, queued.attempts ?? 0);
  }

  async waitForAcknowledgment(messageId: MessageId): Promise<boolean> {
    this.ensureOpen();
    this.deliveries.transition(messageId, "awaiting_ack");
    const acked = await this.acknowledgments.waitForAck(messageId, this.ackTimeoutMs);
    if (acked) {
      await this.queue.markDelivered(messageId);
      this.deliveries.transition(messageId, "delivered");
    } else {
      await this.scheduleRetry(messageId, "End-to-end ACK timeout");
    }
    return acked;
  }

  async acknowledge(messageId: MessageId): Promise<boolean> {
    this.ensureOpen();
    const accepted = this.acknowledgments.acknowledge(messageId);
    if (accepted) {
      await this.queue.markDelivered(messageId);
      const record = this.deliveries.get(messageId);
      if (record && record.status !== "delivered" && record.status !== "failed") {
        this.deliveries.transition(messageId, "delivered");
      }
    }
    return accepted;
  }

  async scheduleRetry(messageId: MessageId, reason: string): Promise<boolean> {
    this.ensureOpen();
    const message = await this.queue.getMessage(messageId);
    if (!message) throw new Error(`Message ${messageId} was not found in the Phase 5 queue`);
    const decision = this.retry.decide(message.attempts ?? this.deliveries.get(messageId)?.attempts ?? 0, reason);
    if (!decision.retry) {
      await this.queue.markFailed(messageId, decision.reason);
      const record = this.deliveries.get(messageId);
      if (record && record.status !== "failed" && record.status !== "delivered") {
        this.deliveries.transition(messageId, "failed", decision.reason);
      }
      return false;
    }
    await this.queue.scheduleRetry(messageId, decision.delayMs, reason);
    const record = this.deliveries.get(messageId);
    if (record && record.status !== "retry_scheduled" && record.status !== "delivered" && record.status !== "failed") {
      this.deliveries.transition(messageId, "retry_scheduled", reason);
    }
    return true;
  }

  async recoverMessage(messageId: MessageId, failedNextHop?: NodeId): Promise<boolean> {
    this.ensureOpen();
    const message = await this.queue.getMessage(messageId);
    if (!message) throw new Error(`Message ${messageId} was not found in the Phase 5 queue`);
    const result = await this.routes.recover(
      messageId, message.destination, message.payload, failedNextHop,
    );
    if (result.recovered) {
      const record = this.deliveries.get(messageId);
      if (record && record.status === "retry_scheduled") this.deliveries.transition(messageId, "sending");
      return true;
    }
    return this.scheduleRetry(messageId, result.reason);
  }

  evaluateNeighbors(): void {
    this.ensureOpen();
    for (const record of this.health.evaluate()) {
      if (record.health === "unreachable") this.options.onNeighborUnreachable?.(record.nodeId);
    }
  }

  markNetworkPartitioned(): void {
    this.ensureOpen();
    this.partitions.markPartitioned();
  }

  markNetworkOnline(): void {
    this.ensureOpen();
    this.partitions.markOnline();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.acknowledgments.close();
    this.unsubscribePartition();
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error("ReliabilityEngine is closed");
  }
}
