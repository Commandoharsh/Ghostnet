import type { Clock, NeighborHealth, NeighborHealthRecord, NodeId } from "./types";
import { systemClock } from "./types";

export interface HealthMonitorOptions {
  heartbeatIntervalMs: number;
  suspectAfterMisses: number;
  unreachableAfterMisses: number;
}

const DEFAULTS: HealthMonitorOptions = {
  heartbeatIntervalMs: 5_000,
  suspectAfterMisses: 2,
  unreachableAfterMisses: 4,
};

export class NodeHealthMonitor {
  private readonly nodes = new Map<NodeId, NeighborHealthRecord>();
  private readonly options: HealthMonitorOptions;

  constructor(options: Partial<HealthMonitorOptions> = {}, private readonly clock: Clock = systemClock) {
    this.options = { ...DEFAULTS, ...options };
    if (this.options.heartbeatIntervalMs <= 0 ||
        this.options.suspectAfterMisses < 1 ||
        this.options.unreachableAfterMisses <= this.options.suspectAfterMisses) {
      throw new RangeError("Invalid health monitor thresholds");
    }
  }

  register(nodeId: NodeId): NeighborHealthRecord {
    if (!nodeId) throw new Error("nodeId is required");
    const existing = this.nodes.get(nodeId);
    if (existing) return { ...existing };
    const record: NeighborHealthRecord = {
      nodeId, lastSeenAt: this.clock.now(), missedHeartbeats: 0, health: "healthy",
    };
    this.nodes.set(nodeId, record);
    return { ...record };
  }

  heartbeat(nodeId: NodeId): NeighborHealthRecord {
    const record = this.nodes.get(nodeId) ?? this.register(nodeId);
    const updated: NeighborHealthRecord = {
      ...record, lastSeenAt: this.clock.now(), missedHeartbeats: 0, health: "healthy",
    };
    this.nodes.set(nodeId, updated);
    return { ...updated };
  }

  evaluate(): NeighborHealthRecord[] {
    const now = this.clock.now();
    for (const [nodeId, record] of this.nodes) {
      const missed = Math.max(0, Math.floor((now - record.lastSeenAt) / this.options.heartbeatIntervalMs));
      let health: NeighborHealth = "healthy";
      if (missed >= this.options.unreachableAfterMisses) health = "unreachable";
      else if (missed >= this.options.suspectAfterMisses) health = "suspect";
      this.nodes.set(nodeId, { ...record, missedHeartbeats: missed, health });
    }
    return this.list();
  }

  get(nodeId: NodeId): NeighborHealthRecord | undefined {
    const record = this.nodes.get(nodeId);
    return record ? { ...record } : undefined;
  }

  list(): NeighborHealthRecord[] {
    return [...this.nodes.values()].map((record) => ({ ...record }));
  }

  remove(nodeId: NodeId): boolean {
    return this.nodes.delete(nodeId);
  }
}
