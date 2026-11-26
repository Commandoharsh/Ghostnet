import type { Clock, DeliveryRecord, DeliveryStatus, MessageId, NodeId } from "./types";
import { systemClock } from "./types";

const ALLOWED: Record<DeliveryStatus, ReadonlySet<DeliveryStatus>> = {
  queued: new Set(["sending", "failed"]),
  sending: new Set(["awaiting_ack", "retry_scheduled", "delivered", "failed"]),
  awaiting_ack: new Set(["delivered", "retry_scheduled", "failed"]),
  retry_scheduled: new Set(["sending", "failed"]),
  delivered: new Set(),
  failed: new Set(),
};

export class DeliveryTracker {
  private readonly records = new Map<MessageId, DeliveryRecord>();
  constructor(private readonly clock: Clock = systemClock) {}

  create(messageId: MessageId, destination: NodeId, attempts = 0): DeliveryRecord {
    if (!messageId || !destination) throw new Error("messageId and destination are required");
    if (this.records.has(messageId)) return this.get(messageId)!;
    const now = this.clock.now();
    const record: DeliveryRecord = {
      messageId, destination, status: "queued", attempts, createdAt: now, updatedAt: now,
    };
    this.records.set(messageId, record);
    return { ...record };
  }

  transition(messageId: MessageId, status: DeliveryStatus, error?: string): DeliveryRecord {
    const current = this.records.get(messageId);
    if (!current) throw new Error(`Unknown message: ${messageId}`);
    if (current.status !== status && !ALLOWED[current.status].has(status)) {
      throw new Error(`Invalid delivery transition: ${current.status} -> ${status}`);
    }
    const next: DeliveryRecord = {
      ...current,
      status,
      updatedAt: this.clock.now(),
      ...(error === undefined ? {} : { lastError: error }),
      ...(status === "sending" ? { attempts: current.attempts + 1 } : {}),
    };
    this.records.set(messageId, next);
    return { ...next };
  }

  get(messageId: MessageId): DeliveryRecord | undefined {
    const value = this.records.get(messageId);
    return value ? { ...value } : undefined;
  }

  list(): DeliveryRecord[] {
    return [...this.records.values()].map((record) => ({ ...record }));
  }

  delete(messageId: MessageId): boolean {
    return this.records.delete(messageId);
  }
}
