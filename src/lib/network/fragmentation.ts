/**
 * Phase 9/10 Hardening — LoRa Packet Fragmentation and Reassembly
 *
 * Splits oversized GhostNet messages into transport-compatible fragments and
 * reassembles them safely.  Designed for LoRa's ~240-byte MTU but applicable
 * to any low-bandwidth transport.
 *
 * Fragment packet layout (binary, appended to the GhostNet header area):
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ Byte 0-1  │ Magic "GF" (0x47 0x46)                                       │
 * │ Byte 2    │ Version (0x01)                                                │
 * │ Byte 3    │ Fragment index (0–254)                                        │
 * │ Byte 4    │ Total fragment count (1–255)                                  │
 * │ Byte 5-20 │ 64-bit message-ID fingerprint (16 ASCII hex bytes)            │
 * │ Byte 21-24│ CRC-32 of this fragment's payload data                       │
 * │ Byte 25   │ Reserved (zero)                                               │
 * │ Byte 26+  │ Fragment payload data                                         │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * Design constraints:
 *   - Maximum 255 fragments per message (limits max message size to ~54 KB
 *     at 240-byte MTU with a 26-byte fragment header).
 *   - Reassembly state is bounded in memory: maxPendingMessages, maxFragmentBytes,
 *     maxBufferedBytes, and reassemblyTimeoutMs constrain fragment flooding.
 *   - CRC-32 corruption check on each fragment before acceptance (not authentication).
 *   - Duplicate fragments are silently discarded.
 *   - Missing fragments are detected on timeout; partial state is discarded.
 *   - Fragment indices are validated: out-of-range values are rejected.
 *   - Total-count consistency: fragments declaring different total counts for
 *     the same fingerprint are rejected.
 *   - v2 framing is intentionally versioned separately from the old 18-byte v1 header.
 *
 * This module is intentionally independent of the codec, adapter, and mesh
 * engine layers.  Callers (e.g. LoRaSerialAdapter) integrate it as a
 * pre-send splitter and post-receive reassembler.
 */

// ---------------------------------------------------------------------------
// CRC-32 (IEEE 802.3 polynomial — same as used in many radio protocols)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Fragment header constants
// ---------------------------------------------------------------------------

export const FRAG_MAGIC_1 = 0x47; // 'G'
export const FRAG_MAGIC_2 = 0x46; // 'F'
export const FRAG_VERSION = 0x02; // v2: 26-byte header with 64-bit message-ID fingerprint
export const FRAG_HEADER_SIZE = 26; // bytes
export const FRAG_MAX_COUNT = 255;
export const FRAG_MSG_ID_BYTES = 16; // ASCII hex encoding of a 64-bit ID fingerprint

// ---------------------------------------------------------------------------
// Fragment types
// ---------------------------------------------------------------------------

export interface FragmentHeader {
  /** 64-bit non-cryptographic fingerprint of the original message ID, encoded as 16 hex characters. */
  messageIdShort: string;
  /** Zero-based index of this fragment. */
  index: number;
  /** Total number of fragments for this message. */
  total: number;
  /** CRC-32 of this fragment's payload bytes. */
  crc32: number;
}

export interface Fragment {
  header: FragmentHeader;
  /** Raw payload bytes for this fragment (after the header). */
  payload: Uint8Array;
}

export interface ReassembledMessage {
  /** Short message ID as embedded in fragments. */
  messageIdShort: string;
  /** Complete reassembled payload bytes. */
  payload: Uint8Array;
}

// ---------------------------------------------------------------------------
// Fragmentation
// ---------------------------------------------------------------------------

/**
 * Encode a fragment header into the first FRAG_HEADER_SIZE bytes of `buf`.
 */
function encodeFragmentHeader(
  buf: Uint8Array,
  header: FragmentHeader,
  payloadBytes: Uint8Array,
): void {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  buf[0] = FRAG_MAGIC_1;
  buf[1] = FRAG_MAGIC_2;
  buf[2] = FRAG_VERSION;
  buf[3] = header.index & 0xff;
  buf[4] = header.total & 0xff;

  // Fingerprint is fixed-width ASCII hex and does not expose/truncate a
  // potentially non-ASCII message ID directly in the radio frame.
  const idBytes = new TextEncoder().encode(header.messageIdShort);
  if (idBytes.length !== FRAG_MSG_ID_BYTES) throw new Error("Invalid fragment message ID fingerprint");
  buf.set(idBytes, 5);

  // CRC-32 of payload bytes.
  const checksum = header.crc32 !== 0 ? header.crc32 : crc32(payloadBytes);
  view.setUint32(21, checksum, false);

  // Byte 25 is reserved; set to 0.
  buf[25] = 0;
}

/**
 * Decode a fragment header from the first FRAG_HEADER_SIZE bytes of `buf`.
 * Returns null if the header is invalid (bad magic, version, or indices).
 */
function decodeFragmentHeader(buf: Uint8Array): FragmentHeader | null {
  if (buf.byteLength < FRAG_HEADER_SIZE) return null;
  if (buf[0] !== FRAG_MAGIC_1 || buf[1] !== FRAG_MAGIC_2) return null;
  if (buf[2] !== FRAG_VERSION) return null;

  const index = buf[3];
  const total = buf[4];

  if (total === 0 || index >= total) return null; // invalid indices

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const checksum = view.getUint32(21, false);
  const idBytes = buf.subarray(5, 5 + FRAG_MSG_ID_BYTES);
  const messageIdShort = new TextDecoder().decode(idBytes);
  if (!/^[0-9a-f]{16}$/.test(messageIdShort)) return null;

  return { messageIdShort, index, total, crc32: checksum };
}

// ---------------------------------------------------------------------------
// Fragmenter
// ---------------------------------------------------------------------------

export interface FragmenterConfig {
  /**
   * Maximum bytes per fragment (including the FRAG_HEADER_SIZE header).
   * Default 240 (LoRa conservative limit).
   */
  mtu?: number;
}

/**
 * Split `payload` into one or more transport-sized fragments.
 *
 * @param messageId  Full original message ID (fingerprinted into the fragment header).
 * @param payload    Complete message payload bytes.
 * @param mtu        Maximum bytes per fragment packet (including header).
 * @returns          Array of encoded fragment Uint8Arrays, ready for transmission.
 * @throws           If the payload cannot be split into at most FRAG_MAX_COUNT fragments.
 */
export function fragment(
  messageId: string,
  payload: Uint8Array,
  mtu = 240,
): Uint8Array[] {
  if (!messageId || !messageId.trim()) throw new Error("Message ID must not be empty");
  if (!Number.isInteger(mtu) || mtu < 1 || mtu > 65_535) throw new Error("MTU must be an integer between 1 and 65535");
  const maxPayloadPerFragment = mtu - FRAG_HEADER_SIZE;
  if (maxPayloadPerFragment < 1) {
    throw new Error(`MTU (${mtu}) is too small to fit fragment header (${FRAG_HEADER_SIZE} bytes)`);
  }

  const totalFragments = Math.ceil(payload.byteLength / maxPayloadPerFragment);
  if (totalFragments > FRAG_MAX_COUNT) {
    throw new Error(
      `Payload (${payload.byteLength} bytes) produces ${totalFragments} fragments at MTU ${mtu}, ` +
      `which exceeds the maximum of ${FRAG_MAX_COUNT}`,
    );
  }
  if (totalFragments === 0) {
    throw new Error("Payload must not be empty");
  }

  // A pair of independently seeded 32-bit FNV-1a hashes gives a compact
  // 64-bit session identifier, avoiding collisions from common shared ID prefixes.
  const idBytes = new TextEncoder().encode(messageId);
  const hash32 = (seed: number): number => {
    let hash = seed >>> 0;
    for (const byte of idBytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    return hash >>> 0;
  };
  const shortId = hash32(0x811c9dc5).toString(16).padStart(8, "0") +
    hash32(0x9e3779b9).toString(16).padStart(8, "0");
  const fragments: Uint8Array[] = [];

  for (let i = 0; i < totalFragments; i++) {
    const start = i * maxPayloadPerFragment;
    const end = Math.min(start + maxPayloadPerFragment, payload.byteLength);
    const fragPayload = payload.subarray(start, end);

    const checksum = crc32(fragPayload);
    const header: FragmentHeader = {
      messageIdShort: shortId,
      index: i,
      total: totalFragments,
      crc32: checksum,
    };

    const buf = new Uint8Array(FRAG_HEADER_SIZE + fragPayload.byteLength);
    encodeFragmentHeader(buf, header, fragPayload);
    buf.set(fragPayload, FRAG_HEADER_SIZE);
    fragments.push(buf);
  }

  return fragments;
}

/**
 * Returns true if `buf` starts with the GhostNet fragment magic bytes.
 * Use this to distinguish fragment packets from unfragmented ones.
 */
export function isFragment(buf: Uint8Array): boolean {
  return buf.byteLength >= FRAG_HEADER_SIZE &&
    buf[0] === FRAG_MAGIC_1 &&
    buf[1] === FRAG_MAGIC_2;
}

// ---------------------------------------------------------------------------
// Reassembler
// ---------------------------------------------------------------------------

export interface ReassemblerConfig {
  /**
   * Maximum number of in-progress reassembly sessions.
   * Prevents DoS via fragment flooding.  Default 64.
   */
  maxPendingMessages?: number;
  /**
   * How long (ms) to wait for all fragments before discarding state.
   * Default 30 000 (30 seconds).
   */
  reassemblyTimeoutMs?: number;
  /**
   * Optional clock function for deterministic testing.
   * Defaults to Date.now.
   */
  now?: () => number;
  /** Maximum accepted encoded fragment size. Default 240 bytes. */
  maxFragmentBytes?: number;
  /** Maximum total fragment payload buffered across all sessions. Default 1 MiB. */
  maxBufferedBytes?: number;
}

interface ReassemblySession {
  messageIdShort: string;
  total: number;
  fragments: (Uint8Array | undefined)[];
  receivedCount: number;
  bufferedBytes: number;
  startedAtMs: number;
}

export class Reassembler {
  private readonly sessions = new Map<string, ReassemblySession>();
  private readonly maxPending: number;
  private readonly timeoutMs: number;
  private readonly nowFn: () => number;
  private readonly maxFragmentBytes: number;
  private readonly maxBufferedBytes: number;

  constructor(config: ReassemblerConfig = {}) {
    this.maxPending = config.maxPendingMessages ?? 64;
    this.timeoutMs = config.reassemblyTimeoutMs ?? 30_000;
    this.nowFn = config.now ?? Date.now;
    this.maxFragmentBytes = config.maxFragmentBytes ?? 240;
    this.maxBufferedBytes = config.maxBufferedBytes ?? 1_048_576;
    if (!Number.isInteger(this.maxPending) || this.maxPending < 1) throw new Error("maxPendingMessages must be a positive integer");
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 1) throw new Error("reassemblyTimeoutMs must be positive");
    if (!Number.isInteger(this.maxFragmentBytes) || this.maxFragmentBytes < FRAG_HEADER_SIZE + 1) throw new Error("maxFragmentBytes must fit the fragment header and payload");
    if (!Number.isInteger(this.maxBufferedBytes) || this.maxBufferedBytes < 1) throw new Error("maxBufferedBytes must be a positive integer");
  }

  /**
   * Accept a raw fragment packet.
   *
   * @returns  `{ done: true, payload }` when all fragments have arrived and
   *           the message is reassembled.
   *           `{ done: false }` when waiting for more fragments.
   *           `null` when the fragment is invalid or was dropped.
   */
  accept(buf: Uint8Array): { done: true; payload: Uint8Array; messageIdShort: string } | { done: false } | null {
    if (buf.byteLength > this.maxFragmentBytes) return null;
    const header = decodeFragmentHeader(buf);
    if (!header) return null; // invalid header

    const fragPayload = buf.subarray(FRAG_HEADER_SIZE);
    if (fragPayload.byteLength === 0) return null;

    // CRC-32 integrity check.
    const actualCrc = crc32(fragPayload);
    if (actualCrc !== header.crc32) return null; // corrupted fragment

    // Prune timed-out sessions before accepting new ones.
    this.pruneTimedOut();

    const key = `${header.messageIdShort}:${header.total}`;
    let session = this.sessions.get(key);

    if (!session) {
      // Reject a fragment whose total contradicts an already-open session for
      // the same message ID short prefix (prevents total-count spoofing).
      for (const existingKey of this.sessions.keys()) {
        if (existingKey.startsWith(`${header.messageIdShort}:`)) {
          // A session with a different total exists — reject this fragment.
          return null;
        }
      }

      // Reject if at capacity.
      if (this.sessions.size >= this.maxPending) return null;

      // Start a new session.
      session = {
        messageIdShort: header.messageIdShort,
        total: header.total,
        fragments: new Array(header.total).fill(undefined),
        receivedCount: 0,
        bufferedBytes: 0,
        startedAtMs: this.nowFn(),
      };
      this.sessions.set(key, session);
    } else {
      // Consistency check: total must match the already-known value.
      if (session.total !== header.total) return null;
    }

    // Duplicate fragment — discard.
    if (session.fragments[header.index] !== undefined) return { done: false };

    let totalBuffered = 0;
    for (const active of this.sessions.values()) totalBuffered += active.bufferedBytes;
    if (totalBuffered + fragPayload.byteLength > this.maxBufferedBytes) return null;

    session.fragments[header.index] = new Uint8Array(fragPayload);
    session.bufferedBytes += fragPayload.byteLength;
    session.receivedCount++;

    // All fragments received?
    if (session.receivedCount === session.total) {
      this.sessions.delete(key);
      const complete = this.assemble(session);
      return { done: true, payload: complete, messageIdShort: header.messageIdShort };
    }

    return { done: false };
  }

  /**
   * Force-discard a reassembly session (e.g. after confirmed failure).
   */
  discard(messageIdShort: string): void {
    for (const key of this.sessions.keys()) {
      if (key.startsWith(`${messageIdShort}:`)) {
        this.sessions.delete(key);
        break;
      }
    }
  }

  /** Number of active reassembly sessions. */
  activeSessions(): number {
    return this.sessions.size;
  }

  /** Prune sessions that have exceeded the reassembly timeout. */
  pruneTimedOut(): number {
    const now = this.nowFn();
    let count = 0;
    for (const [key, session] of this.sessions) {
      if (now - session.startedAtMs > this.timeoutMs) {
        this.sessions.delete(key);
        count++;
      }
    }
    return count;
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private assemble(session: ReassemblySession): Uint8Array {
    // All fragments guaranteed present (receivedCount === total).
    let totalBytes = 0;
    for (const frag of session.fragments) {
      totalBytes += (frag as Uint8Array).byteLength;
    }
    const result = new Uint8Array(totalBytes);
    let offset = 0;
    for (const frag of session.fragments) {
      result.set(frag as Uint8Array, offset);
      offset += (frag as Uint8Array).byteLength;
    }
    return result;
  }
}
