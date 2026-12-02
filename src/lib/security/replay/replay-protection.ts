export interface ReplayWindowOptions { maxTrackedSenders?: number; maxSequenceGap?: number; }
interface SenderWindow { highest: number; seen: Set<number>; touchedAt: number; }
export class ReplayProtection {
  private windows = new Map<string, SenderWindow>();
  private readonly maxSenders: number;
  private readonly maxGap: number;
  constructor(options: ReplayWindowOptions = {}) {
    this.maxSenders = options.maxTrackedSenders ?? 2048;
    this.maxGap = options.maxSequenceGap ?? 100_000;
    if (this.maxSenders < 1 || this.maxGap < 1) throw new RangeError("Replay limits must be positive");
  }
  accept(sender: string, sequence: number, now = Date.now()): boolean {
    if (!sender || !Number.isSafeInteger(sequence) || sequence < 0) return false;
    let window = this.windows.get(sender);
    if (!window) {
      if (this.windows.size >= this.maxSenders) {
        const oldest = [...this.windows].sort((a,b) => a[1].touchedAt-b[1].touchedAt)[0];
        if (oldest) this.windows.delete(oldest[0]);
      }
      window = { highest: sequence, seen: new Set(), touchedAt: now };
      window.seen.add(sequence); this.windows.set(sender, window); return true;
    }
    if (window.seen.has(sequence) || sequence > window.highest + this.maxGap) return false;
    if (sequence > window.highest) window.highest = sequence;
    window.seen.add(sequence); window.touchedAt = now;
    const floor = Math.max(0, window.highest - 1024);
    for (const n of window.seen) if (n < floor) window.seen.delete(n);
    return true;
  }
  clear(sender?: string): void { if (sender) this.windows.delete(sender); else this.windows.clear(); }
  get senderCount(): number { return this.windows.size; }
}
