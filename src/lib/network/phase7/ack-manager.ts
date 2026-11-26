import { systemClock, type Clock, type MessageId } from "./types";

interface PendingAck {
  timer: ReturnType<typeof setTimeout>;
  resolve: (acked: boolean) => void;
}

export class AckManager {
  private readonly pending = new Map<MessageId, PendingAck>();
  private readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  waitForAck(messageId: MessageId, timeoutMs: number): Promise<boolean> {
    if (!messageId) throw new Error("messageId is required");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be > 0");
    this.cancel(messageId);
    return new Promise<boolean>((resolve) => {
      const timer = this.clock.setTimeout(() => {
        this.pending.delete(messageId);
        resolve(false);
      }, timeoutMs);
      this.pending.set(messageId, { timer, resolve });
    });
  }

  acknowledge(messageId: MessageId): boolean {
    const item = this.pending.get(messageId);
    if (!item) return false;
    this.clock.clearTimeout(item.timer);
    this.pending.delete(messageId);
    item.resolve(true);
    return true;
  }

  cancel(messageId: MessageId): boolean {
    const item = this.pending.get(messageId);
    if (!item) return false;
    this.clock.clearTimeout(item.timer);
    this.pending.delete(messageId);
    item.resolve(false);
    return true;
  }

  close(): void {
    for (const id of [...this.pending.keys()]) this.cancel(id);
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}
