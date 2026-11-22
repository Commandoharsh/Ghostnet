/**
 * Phase 6 — LoRa Message Fragmentation and Reassembly
 *
 * Splits large GhostNet TransportMessages into LoRa-compatible fragments
 * and reassembles received fragments back into complete messages.
 *
 * Design constraints:
 *   - Fragment payload is always <= maxFragmentPayloadBytes.
 *   - Total fragments per message <= 255.
 *   - Incomplete assemblies expire after assemblyTtlMs.
 *   - Maximum concurrent assemblies is bounded.
 *   - Duplicate fragments are silently discarded.
 *   - Missing fragments prevent reassembly until all arrive or TTL expires.
 *
 * Pure TypeScript; no imports from Node.js or browser APIs.
 */

import { encodeLoRaPacket, decodeLoRaPacket } from "./lora-packet-codec";
import {
  LORA_FLAG_ACK_REQUEST,
  LORA_FLAG_FRAGMENT,
  LORA_FLAG_LAST_FRAGMENT,
  LORA_HEADER_SIZE,
  type FragmentAssembly,
  type FragmentationConfig,
  type LoRaPacket,
} from "./lora-types";

export class FragmentationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FragmentationError";
  }
}

export class ReassemblyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReassemblyError";
  }
}

/** Derive a 32-bit message sequence number from a string message ID. */
export function messageIdToSeq(messageId: string): number {
  let hash = 0x811c9dc5; // FNV-1a offset basis
  for (let i = 0; i < messageId.length; i++) {
    hash ^= messageId.charCodeAt(i);
    hash = (Math.imul(hash, 0x01000193)) >>> 0; // FNV prime, force uint32
  }
  return hash >>> 0;
}

/**
 * Fragment a payload into LoRa-compatible packets.
 *
 * @param messageId              GhostNet message ID (used to derive sequence number).
 * @param payload                Full message payload bytes.
 * @param hopCount               Current hop count.
 * @param maxHops                Maximum hops allowed.
 * @param requestAck             Whether to set the ACK_REQUEST flag on the last fragment.
 * @param config                 Fragmentation configuration.
 * @param maxPacketSize          Maximum total encoded packet size for the radio link.
 */
export function fragmentPayload(
  messageId: string,
  payload: Uint8Array,
  hopCount: number,
  maxHops: number,
  requestAck = false,
  config: FragmentationConfig = {},
  maxPacketSize = LORA_HEADER_SIZE + 222,
): Uint8Array[] {
  const maxFragPayload = config.maxFragmentPayloadBytes ?? maxPacketSize - LORA_HEADER_SIZE;

  if (maxFragPayload < 1) {
    throw new FragmentationError(
      `maxFragmentPayloadBytes must be at least 1, got ${maxFragPayload}`,
    );
  }
  if (payload.length === 0) {
    throw new FragmentationError("Payload must not be empty");
  }

  const totalFragments = Math.ceil(payload.length / maxFragPayload);
  if (totalFragments > 255) {
    throw new FragmentationError(
      `Message requires ${totalFragments} fragments but maximum is 255. ` +
      `Reduce payload size or increase maxFragmentPayloadBytes.`,
    );
  }

  const baseSeq = messageIdToSeq(messageId);
  const packets: Uint8Array[] = [];

  for (let i = 0; i < totalFragments; i++) {
    const start = i * maxFragPayload;
    const end = Math.min(start + maxFragPayload, payload.length);
    const fragment = payload.slice(start, end);

    const isLast = i === totalFragments - 1;
    let flags = 0;
    if (totalFragments > 1) {
      flags |= LORA_FLAG_FRAGMENT;
    }
    if (isLast && totalFragments > 1) {
      flags |= LORA_FLAG_LAST_FRAGMENT;
    }
    if (isLast && requestAck) {
      flags |= LORA_FLAG_ACK_REQUEST;
    }

    // Encode sequence number: upper 24 bits = message base seq, lower 8 = fragment index.
    const seqNumber = ((baseSeq & 0xffffff) << 8 | (i & 0xff)) >>> 0;

    const packet: LoRaPacket = {
      version: 0x01,
      flags,
      fragmentIndex: i,
      totalFragments,
      payloadLength: fragment.length,
      crc16: 0, // computed by encodeLoRaPacket
      hopCount,
      maxHops,
      sequenceNumber: seqNumber,
      payload: fragment,
    };

    packets.push(encodeLoRaPacket(packet, maxPacketSize));
  }

  return packets;
}

/**
 * Reassembler manages in-progress fragment assemblies, one per message ID.
 */
export class LoRaReassembler {
  private readonly assemblies = new Map<string, FragmentAssembly>();
  private readonly assemblyTtlMs: number;
  private readonly maxConcurrentAssemblies: number;

  constructor(config: FragmentationConfig = {}) {
    this.assemblyTtlMs = config.assemblyTtlMs ?? 30_000;
    this.maxConcurrentAssemblies = config.maxConcurrentAssemblies ?? 32;
  }

  /**
   * Ingest a raw LoRa packet (encoded bytes).
   *
   * Returns the fully reassembled payload when all fragments have arrived,
   * or undefined if more fragments are still expected.
   *
   * Throws ReassemblyError on malformed packets.
   */
  ingest(rawPacket: Uint8Array, messageId: string): Uint8Array | undefined {
    this.pruneExpired();

    let packet: LoRaPacket;
    try {
      packet = decodeLoRaPacket(rawPacket);
    } catch (err) {
      throw new ReassemblyError(
        `Failed to decode packet for message "${messageId}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (packet.totalFragments === 1) {
      // Single-fragment message — return payload immediately.
      return new Uint8Array(packet.payload);
    }

    // Multi-fragment message.
    let assembly = this.assemblies.get(messageId);

    if (!assembly) {
      if (this.assemblies.size >= this.maxConcurrentAssemblies) {
        // Evict oldest assembly to make room.
        const oldest = this.getOldestAssemblyId();
        if (oldest) this.assemblies.delete(oldest);
      }

      assembly = {
        messageId,
        totalFragments: packet.totalFragments,
        receivedFragments: new Map(),
        firstReceivedAtMs: Date.now(),
        expiresAtMs: Date.now() + this.assemblyTtlMs,
      };
      this.assemblies.set(messageId, assembly);
    }

    // Consistency check: totalFragments must match across all fragments.
    if (assembly.totalFragments !== packet.totalFragments) {
      throw new ReassemblyError(
        `Fragment count mismatch for "${messageId}": ` +
        `assembly expects ${assembly.totalFragments}, packet declares ${packet.totalFragments}`,
      );
    }

    // Duplicate fragment — discard silently.
    if (assembly.receivedFragments.has(packet.fragmentIndex)) {
      return undefined;
    }

    assembly.receivedFragments.set(packet.fragmentIndex, new Uint8Array(packet.payload));

    // Check if all fragments have arrived.
    if (assembly.receivedFragments.size === assembly.totalFragments) {
      return this.reassemble(assembly);
    }

    return undefined;
  }

  /**
   * Concatenate all fragments in order and return the complete payload.
   */
  private reassemble(assembly: FragmentAssembly): Uint8Array {
    let totalLength = 0;
    for (let i = 0; i < assembly.totalFragments; i++) {
      const frag = assembly.receivedFragments.get(i);
      if (!frag) {
        throw new ReassemblyError(
          `Missing fragment ${i} of ${assembly.totalFragments} for message "${assembly.messageId}"`,
        );
      }
      totalLength += frag.length;
    }

    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (let i = 0; i < assembly.totalFragments; i++) {
      const frag = assembly.receivedFragments.get(i)!;
      result.set(frag, offset);
      offset += frag.length;
    }

    this.assemblies.delete(assembly.messageId);
    return result;
  }

  /** Prune assemblies that have exceeded their TTL. */
  pruneExpired(): number {
    const now = Date.now();
    let count = 0;
    for (const [id, assembly] of this.assemblies) {
      if (now > assembly.expiresAtMs) {
        this.assemblies.delete(id);
        count++;
      }
    }
    return count;
  }

  /** Number of in-progress assemblies. */
  assemblyCount(): number {
    return this.assemblies.size;
  }

  /** Whether any fragments have been received for messageId. */
  hasAssembly(messageId: string): boolean {
    return this.assemblies.has(messageId);
  }

  /** How many fragments have been received so far for messageId. */
  fragmentsReceived(messageId: string): number {
    return this.assemblies.get(messageId)?.receivedFragments.size ?? 0;
  }

  private getOldestAssemblyId(): string | undefined {
    let oldest: string | undefined;
    let oldestTime = Infinity;
    for (const [id, assembly] of this.assemblies) {
      if (assembly.firstReceivedAtMs < oldestTime) {
        oldestTime = assembly.firstReceivedAtMs;
        oldest = id;
      }
    }
    return oldest;
  }
}
