export type NetworkState = "online" | "partitioned";

export interface PartitionEvent {
  previous: NetworkState;
  current: NetworkState;
  changedAt: number;
}

export class PartitionRecoveryCoordinator {
  private state: NetworkState = "online";
  private readonly listeners = new Set<(event: PartitionEvent) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  getState(): NetworkState {
    return this.state;
  }

  markPartitioned(): boolean {
    return this.change("partitioned");
  }

  markOnline(): boolean {
    return this.change("online");
  }

  subscribe(listener: (event: PartitionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private change(next: NetworkState): boolean {
    if (next === this.state) return false;
    const event: PartitionEvent = { previous: this.state, current: next, changedAt: this.now() };
    this.state = next;
    for (const listener of this.listeners) listener(event);
    return true;
  }
}
