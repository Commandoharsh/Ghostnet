/**
 * Phase 6 — LoRa Virtual Radio Simulator
 *
 * Implements a functional multi-node virtual radio environment for testing
 * and development without physical hardware.
 *
 * Features:
 *   - Multiple simulated nodes with configurable positions.
 *   - Radio range enforcement based on Euclidean distance.
 *   - RSSI and SNR simulation from distance.
 *   - Configurable packet loss and corruption rates.
 *   - Transmission delay (baseLatency + per-byte component).
 *   - Node online/offline toggling.
 *   - Deterministic operation via injectable random source.
 *   - Delivers packets to all nodes within range (not just the sender).
 *
 * This simulator does NOT represent physical LoRa communication.
 */

import { encodeLoRaPacket, decodeLoRaPacket } from "./lora-packet-codec";
import { crc16 } from "./lora-crc";
import { LORA_HEADER_SIZE, type SimulatedNode, type SimulatorConfig, type LoRaPacket } from "./lora-types";

export interface SimulatorNodeHandle {
  nodeId: string;
  /** Register a callback for packets received by this node. */
  onReceive(handler: (packet: LoRaPacket, rssi: number, snr: number, fromNodeId: string) => void): () => void;
  /** Transmit a raw LoRa packet from this node. */
  transmit(rawPacket: Uint8Array): Promise<{ accepted: boolean; reason?: string }>;
  /** Set node online/offline. */
  setOnline(online: boolean): void;
  /** Move node to new position. */
  moveTo(x: number, y: number): void;
}

export class LoRaSimulator {
  private readonly nodes = new Map<string, SimulatedNode>();
  private readonly handlers = new Map<
    string,
    Set<(packet: LoRaPacket, rssi: number, snr: number, fromNodeId: string) => void>
  >();

  private readonly maxPayloadBytes: number;
  private readonly baseLatencyMs: number;
  private readonly bytesLatencyMs: number;
  private readonly packetLossRate: number;
  private readonly corruptionRate: number;
  private readonly random: () => number;

  constructor(config: SimulatorConfig = {}) {
    this.maxPayloadBytes = config.maxPayloadBytes ?? 222;
    this.baseLatencyMs = config.baseLatencyMs ?? 50;
    this.bytesLatencyMs = config.bytesLatencyMs ?? 10;
    this.packetLossRate = config.packetLossRate ?? 0;
    this.corruptionRate = config.corruptionRate ?? 0;
    this.random = config.random ?? (() => Math.random());
  }

  /**
   * Register a node in the simulator.
   * @param nodeId    Unique node identifier.
   * @param x         X coordinate.
   * @param y         Y coordinate.
   * @param range     Transmission range in coordinate units (default 100).
   */
  addNode(nodeId: string, x = 0, y = 0, range = 100): SimulatorNodeHandle {
    if (this.nodes.has(nodeId)) {
      throw new Error(`Node "${nodeId}" is already registered in the simulator`);
    }

    const node: SimulatedNode = { nodeId, x, y, rangeUnits: range, online: true };
    this.nodes.set(nodeId, node);
    this.handlers.set(nodeId, new Set());

    return {
      nodeId,
      onReceive: (handler) => {
        const set = this.handlers.get(nodeId)!;
        set.add(handler);
        return () => set.delete(handler);
      },
      transmit: (rawPacket) => this.transmit(nodeId, rawPacket),
      setOnline: (online) => {
        const n = this.nodes.get(nodeId);
        if (n) n.online = online;
      },
      moveTo: (x, y) => {
        const n = this.nodes.get(nodeId);
        if (n) { n.x = x; n.y = y; }
      },
    };
  }

  /** Remove a node from the simulator. */
  removeNode(nodeId: string): void {
    this.nodes.delete(nodeId);
    this.handlers.delete(nodeId);
  }

  /** Whether a node is registered. */
  hasNode(nodeId: string): boolean {
    return this.nodes.has(nodeId);
  }

  /** Number of registered nodes. */
  nodeCount(): number {
    return this.nodes.size;
  }

  /**
   * Simulate transmission from a node.
   * Delivers the packet to all online nodes within range, respecting loss and corruption rates.
   */
  private transmit(
    fromNodeId: string,
    rawPacket: Uint8Array,
  ): Promise<{ accepted: boolean; reason?: string }> {
    const sender = this.nodes.get(fromNodeId);
    if (!sender) {
      return Promise.resolve({ accepted: false, reason: `Node "${fromNodeId}" not found` });
    }
    if (!sender.online) {
      return Promise.resolve({ accepted: false, reason: `Node "${fromNodeId}" is offline` });
    }

    // Validate the packet can be decoded.
    let decoded: LoRaPacket;
    try {
      decoded = decodeLoRaPacket(rawPacket);
    } catch (err) {
      return Promise.resolve({
        accepted: false,
        reason: `Malformed packet: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    // Global packet loss.
    if (this.packetLossRate > 0 && this.random() < this.packetLossRate) {
      return Promise.resolve({ accepted: true, reason: "Simulated packet loss" });
    }

    const latencyMs =
      this.baseLatencyMs + Math.floor((rawPacket.length / 100) * this.bytesLatencyMs);

    // Deliver to all in-range nodes asynchronously.
    for (const [targetId, target] of this.nodes) {
      if (targetId === fromNodeId) continue;
      if (!target.online) continue;

      const distance = Math.hypot(target.x - sender.x, target.y - sender.y);
      if (distance > sender.rangeUnits) continue;

      const quality = Math.max(0, 1 - distance / sender.rangeUnits);
      const rssi = -40 - distance * 0.5;  // simulated RSSI dBm
      const snr = 10 * quality - 5;       // simulated SNR dB

      // Per-link packet loss based on quality.
      const linkLossRate = 1 - quality;
      if (linkLossRate > 0 && this.random() < linkLossRate) {
        continue; // dropped on this link
      }

      const handlersForTarget = this.handlers.get(targetId);
      if (!handlersForTarget || handlersForTarget.size === 0) continue;

      // Schedule delivery after simulated latency.
      const deliverPacket = this.maybeCorrupt(rawPacket, decoded);
      const targetHandlers = Array.from(handlersForTarget);
      const capturedRssi = rssi;
      const capturedSnr = snr;

      setTimeout(() => {
        for (const handler of targetHandlers) {
          try {
            handler(deliverPacket.packet, capturedRssi, capturedSnr, fromNodeId);
          } catch {
            // Isolate handler errors.
          }
        }
      }, latencyMs);
    }

    return Promise.resolve({ accepted: true });
  }

  /**
   * Optionally corrupt a packet's payload bytes for simulation of RF errors.
   * Returns the original decoded packet if no corruption occurs.
   */
  private maybeCorrupt(
    rawPacket: Uint8Array,
    decoded: LoRaPacket,
  ): { packet: LoRaPacket } {
    if (this.corruptionRate <= 0 || this.random() >= this.corruptionRate) {
      return { packet: decoded };
    }

    // Flip a random bit in the payload.
    const corrupted = new Uint8Array(decoded.payload);
    if (corrupted.length > 0) {
      const byteIdx = Math.floor(this.random() * corrupted.length);
      corrupted[byteIdx] ^= 1 << Math.floor(this.random() * 8);
    }

    // Recompute CRC so the codec-level detection still works
    // (we want mesh-level corruption detection, not codec rejection).
    // For CRC mismatch tests, callers must bypass this by injecting raw bytes.
    const corruptedPacket: LoRaPacket = {
      ...decoded,
      payload: corrupted,
      crc16: crc16(corrupted),
    };

    return { packet: corruptedPacket };
  }

  /** List all registered node IDs. */
  listNodes(): string[] {
    return Array.from(this.nodes.keys());
  }

  /** Get the position and state of a node. */
  getNode(nodeId: string): SimulatedNode | undefined {
    const n = this.nodes.get(nodeId);
    return n ? { ...n } : undefined;
  }
}
