import { TransportRegistry } from "../registry";
import type { TransportAdapter } from "../types";
import { BleTransportAdapter, type BleTransportConfig } from "./ble-transport";
import { EthernetTransportAdapter, type EthernetTransportConfig } from "./ethernet-transport";

export interface MultiTransportConfig {
  ble?: BleTransportConfig;
  ethernet?: EthernetTransportConfig;
}

/** Create and register the requested adapters alongside existing LoRa/simulator adapters. */
export function registerMultiTransports(
  registry: TransportRegistry,
  config: MultiTransportConfig,
): { adapters: TransportAdapter[]; ble?: BleTransportAdapter; ethernet?: EthernetTransportAdapter } {
  const adapters: TransportAdapter[] = [];
  let ble: BleTransportAdapter | undefined;
  let ethernet: EthernetTransportAdapter | undefined;
  if (config.ble) { ble = new BleTransportAdapter(config.ble); registry.register(ble); adapters.push(ble); }
  if (config.ethernet) { ethernet = new EthernetTransportAdapter(config.ethernet); registry.register(ethernet); adapters.push(ethernet); }
  return { adapters, ble, ethernet };
}

/**
 * Controlled cross-transport relay for gateway/bridge nodes. It forwards an
 * inbound message over every ready adapter except the ingress adapter. This is
 * bounded flooding, not route selection; the existing mesh routing layer can
 * later replace the adapter selection with next-hop decisions.
 */
export class MultiTransportForwarder {
  private unsubscribe?: () => void;
  private readonly seen = new Map<string, number>();
  constructor(
    private readonly manager: import("../manager").TransportManager,
    private readonly localNodeId: string,
    private readonly options: { maxSeenMessages?: number; seenTtlMs?: number } = {},
  ) {
    if (!localNodeId.trim()) throw new Error("Multi-transport forwarder requires a local node ID");
  }
  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.manager.onMessage((ingressAdapterId, message) => { void this.forward(ingressAdapterId, message); });
  }
  stop(): void { this.unsubscribe?.(); this.unsubscribe = undefined; this.seen.clear(); }
  private async forward(ingressAdapterId: string, message: import("../types").TransportMessage): Promise<void> {
    const now = Date.now();
    for (const [id, seenAt] of this.seen) if (now - seenAt > (this.options.seenTtlMs ?? 5 * 60_000)) this.seen.delete(id);
    if (this.seen.has(message.messageId)) return;
    this.seen.set(message.messageId, now);
    while (this.seen.size > (this.options.maxSeenMessages ?? 10_000)) {
      const oldest = this.seen.keys().next().value as string | undefined;
      if (!oldest) break;
      this.seen.delete(oldest);
    }
    if (message.sourceNodeId === this.localNodeId || message.destinationNodeId === this.localNodeId) return;
    if (message.hopCount + 1 >= message.maxHops || Date.parse(message.expiresAt) <= now) return;
    const forwarded = { ...message, payload: message.payload.slice(), hopCount: message.hopCount + 1 };
    const adapters = await this.manager.getReadyAdapters();
    await Promise.all(adapters.filter(adapter => adapter.id !== ingressAdapterId).map(adapter => this.manager.send(adapter.id, forwarded)));
  }
}
