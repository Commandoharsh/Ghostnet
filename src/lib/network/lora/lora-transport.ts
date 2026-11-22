/**
 * Phase 6 — LoRa Transport Adapter
 *
 * Implements the Phase 3 TransportAdapter interface for LoRa radio communication.
 * This module provides two concrete implementations that share the same contract:
 *
 *   - LoRaSimulatorAdapter  — in-process simulation; works without hardware.
 *   - LoRaSerialAdapter     — connects to an ESP32 over USB serial (requires hardware).
 *
 * Both adapters:
 *   - Fragment outbound messages that exceed the LoRa MTU.
 *   - Reassemble inbound fragments.
 *   - Validate and discard malformed or corrupted packets.
 *   - Report a clear SIMULATION_ONLY or PHYSICAL_HARDWARE status.
 *
 * Pure TypeScript; no browser APIs.  Serial I/O is injected via ISerialPort.
 */

import type {
  TransportAdapter,
  TransportCapabilities,
  TransportMessage,
  TransportState,
} from "../types";
import { fragmentPayload, LoRaReassembler } from "./lora-fragmentation";
import { decodeLoRaPacket, encodeLoRaPacket } from "./lora-packet-codec";
import { parseSerialEvent, serializeCommand, LineBuffer } from "./lora-serial-protocol";
import {
  DEFAULT_LORA_CONFIG,
  LORA_HEADER_SIZE,
  type LoRaAdapterState,
  type LoRaPacket,
  type LoRaRadioConfig,
  type SimulatorConfig,
} from "./lora-types";
import { LoRaSimulator } from "./lora-simulator";
import { encodeTransportPayload, decodeTransportPayload } from "../codec";
import { messageIdToSeq } from "./lora-fragmentation";

// ---------------------------------------------------------------------------
// Base64 helpers — portable across Node.js and browsers
// ---------------------------------------------------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let result = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const b = i + 1 < len ? bytes[i + 1] : 0;
    const c = i + 2 < len ? bytes[i + 2] : 0;
    result += chars[a >> 2];
    result += chars[((a & 3) << 4) | (b >> 4)];
    result += i + 1 < len ? chars[((b & 0xf) << 2) | (c >> 6)] : "=";
    result += i + 2 < len ? chars[c & 0x3f] : "=";
  }
  return result;
}

function base64ToBytes(b64: string): Uint8Array {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lookup = new Uint8Array(256).fill(255);
  for (let i = 0; i < 64; i++) lookup[chars.charCodeAt(i)] = i;

  const len = b64.length;
  let outputLen = Math.floor(len * 3 / 4);
  if (b64[len - 1] === "=") outputLen--;
  if (b64[len - 2] === "=") outputLen--;

  const output = new Uint8Array(outputLen);
  let j = 0;
  for (let i = 0; i < len; i += 4) {
    const a = lookup[b64.charCodeAt(i)];
    const b = lookup[b64.charCodeAt(i + 1)];
    const c = lookup[b64.charCodeAt(i + 2)];
    const d = lookup[b64.charCodeAt(i + 3)];
    if (j < outputLen) output[j++] = (a << 2) | (b >> 4);
    if (j < outputLen) output[j++] = ((b & 0xf) << 4) | (c >> 2);
    if (j < outputLen) output[j++] = ((c & 0x3) << 6) | d;
  }
  return output;
}

// ---------------------------------------------------------------------------
// ISerialPort — injectable serial interface (Node.js serialport or mock)
// ---------------------------------------------------------------------------

/**
 * Minimal serial port interface.  Implemented by node-serialport in production
 * and by MockSerialPort in tests.  Keeps the adapter independent of Node.js APIs.
 */
export interface ISerialPort {
  readonly path: string;
  isOpen: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
  write(data: string): Promise<void>;
  onData(handler: (chunk: string) => void): () => void;
  onError(handler: (err: Error) => void): () => void;
  onClose(handler: () => void): () => void;
}

// ---------------------------------------------------------------------------
// LoRaSimulatorAdapter
// ---------------------------------------------------------------------------

/**
 * LoRa transport adapter backed by the in-process LoRaSimulator.
 *
 * SIMULATION ONLY — does not communicate with physical hardware.
 */
export class LoRaSimulatorAdapter implements TransportAdapter {
  readonly kind = "lora" as const;

  private _state: TransportState = "stopped";
  private readonly _id: string;
  private readonly nodeId: string;
  private readonly config: LoRaRadioConfig;
  private readonly reassembler: LoRaReassembler;
  private readonly simulator: LoRaSimulator;
  private nodeHandle: ReturnType<LoRaSimulator["addNode"]> | null = null;
  private readonly receiveHandlers = new Set<(msg: TransportMessage) => void>();
  private unsubscribeReceive: (() => void) | null = null;
  private readonly maxPacketSize: number;

  constructor(
    adapterId: string,
    nodeId: string,
    simulator: LoRaSimulator,
    config: Partial<LoRaRadioConfig> = {},
  ) {
    this._id = adapterId;
    this.nodeId = nodeId;
    this.simulator = simulator;
    this.config = { ...DEFAULT_LORA_CONFIG, ...config };
    this.maxPacketSize = LORA_HEADER_SIZE + this.config.maxPayloadBytes;
    this.reassembler = new LoRaReassembler({ maxFragmentPayloadBytes: this.config.maxPayloadBytes });
  }

  get id(): string { return this._id; }

  get capabilities(): TransportCapabilities {
    return {
      maxPayloadBytes: this.config.maxPayloadBytes * 255, // logical max after reassembly
      estimatedBandwidthBps: 250,  // LoRa SF9/125kHz ~250 bps effective
      supportsBroadcast: true,
      supportsUnicast: true,
      supportsAcknowledgements: false, // mesh-layer ACKs, not radio-layer
      longRange: true,
    };
  }

  async initialize(): Promise<void> {
    this._state = "starting";
  }

  async start(): Promise<void> {
    if (!this.simulator.hasNode(this.nodeId)) {
      this.nodeHandle = this.simulator.addNode(this.nodeId);
    } else {
      // Re-use existing node handle by recreating it via a fresh addNode call
      // is not possible — the simulator does not expose a getHandle().
      // We work around this by keeping the handle from initial registration.
      // If the node was pre-registered externally, we can't get the handle here.
      // Log and continue — receive handlers won't fire for pre-registered nodes
      // unless connectExistingHandle() is called.
      this.nodeHandle = null;
    }

    if (this.nodeHandle) {
      this.unsubscribeReceive = this.nodeHandle.onReceive(
        (packet, rssi, snr, _fromNodeId) => {
          this.handleIncomingPacket(packet, rssi, snr);
        },
      );
    }

    this._state = "ready";
  }

  /**
   * Attach a pre-registered simulator node handle.
   * Use this when the node was added to the simulator externally.
   */
  attachNodeHandle(handle: ReturnType<LoRaSimulator["addNode"]>): void {
    if (this.unsubscribeReceive) {
      this.unsubscribeReceive();
    }
    this.nodeHandle = handle;
    this.unsubscribeReceive = handle.onReceive((packet, rssi, snr) => {
      this.handleIncomingPacket(packet, rssi, snr);
    });
  }

  async stop(): Promise<void> {
    this.unsubscribeReceive?.();
    this.unsubscribeReceive = null;
    this._state = "stopped";
  }

  async getStatus(): Promise<TransportState> {
    return this._state;
  }

  onReceive(handler: (msg: TransportMessage) => void): () => void {
    this.receiveHandlers.add(handler);
    return () => this.receiveHandlers.delete(handler);
  }

  async send(message: TransportMessage): Promise<{ accepted: boolean; reason?: string }> {
    if (this._state !== "ready") {
      return { accepted: false, reason: `LoRa simulator adapter not ready (state: ${this._state})` };
    }
    if (!this.nodeHandle) {
      return { accepted: false, reason: "No simulator node handle attached" };
    }
    if (Date.parse(message.expiresAt) <= Date.now()) {
      return { accepted: false, reason: "Message expired" };
    }
    if (message.hopCount >= message.maxHops) {
      return { accepted: false, reason: "Hop limit reached" };
    }

    // Encode the TransportMessage payload into LoRa packets.
    const encoded = encodeTransportPayload({
      messageId: message.messageId,
      sourceNodeId: message.sourceNodeId,
      destinationNodeId: message.destinationNodeId,
      payload: Array.from(message.payload),
      createdAt: message.createdAt,
      expiresAt: message.expiresAt,
      hopCount: message.hopCount,
      maxHops: message.maxHops,
    });

    let packets: Uint8Array[];
    try {
      packets = fragmentPayload(
        message.messageId,
        encoded,
        message.hopCount,
        message.maxHops,
        false,
        { maxFragmentPayloadBytes: this.config.maxPayloadBytes },
        this.maxPacketSize,
      );
    } catch (err) {
      return {
        accepted: false,
        reason: `Fragmentation failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let lastResult: { accepted: boolean; reason?: string } = { accepted: false, reason: "No packets generated" };
    for (const packet of packets) {
      lastResult = await this.nodeHandle.transmit(packet);
      if (!lastResult.accepted) break;
    }

    return lastResult;
  }

  private handleIncomingPacket(packet: LoRaPacket, _rssi: number, _snr: number): void {
    // Extract message ID from the sequence number's upper bits.
    // The lower 8 bits are the fragment index; upper 24 are the message base seq.
    const baseSeq = (packet.sequenceNumber >>> 8) & 0xffffff;
    const messageId = `lora-${baseSeq.toString(16).padStart(6, "0")}`;

    // Re-encode to raw bytes for the reassembler.
    let rawPacket: Uint8Array;
    try {
      rawPacket = encodeLoRaPacket(packet, this.maxPacketSize);
    } catch {
      return; // Can't encode — drop.
    }

    let assembled: Uint8Array | undefined;
    try {
      assembled = this.reassembler.ingest(rawPacket, messageId);
    } catch {
      return; // Reassembly error — drop fragment.
    }

    if (!assembled) return; // More fragments expected.

    // Decode back to TransportMessage envelope.
    try {
      const decoded = decodeTransportPayload<{
        messageId: string;
        sourceNodeId: string;
        destinationNodeId?: string;
        payload: number[];
        createdAt: string;
        expiresAt: string;
        hopCount: number;
        maxHops: number;
      }>(assembled);

      const transportMsg: TransportMessage = {
        messageId: decoded.messageId,
        sourceNodeId: decoded.sourceNodeId,
        destinationNodeId: decoded.destinationNodeId,
        payload: new Uint8Array(decoded.payload),
        createdAt: decoded.createdAt,
        expiresAt: decoded.expiresAt,
        hopCount: decoded.hopCount,
        maxHops: decoded.maxHops,
      };

      for (const handler of this.receiveHandlers) {
        try { handler(transportMsg); } catch { /* isolate */ }
      }
    } catch {
      // Malformed envelope — drop.
    }
  }
}

// ---------------------------------------------------------------------------
// LoRaSerialAdapter
// ---------------------------------------------------------------------------

/**
 * LoRa transport adapter that communicates with an ESP32 LoRa gateway
 * over USB serial using the GhostNet serial protocol.
 *
 * PHYSICAL HARDWARE REQUIRED — will not function without an ESP32 running
 * the GhostNet firmware connected via USB.
 *
 * Hardware status: NOT PHYSICALLY VERIFIED — simulation only in this release.
 */
export class LoRaSerialAdapter implements TransportAdapter {
  readonly kind = "lora" as const;

  private _state: TransportState = "stopped";
  private loraState: LoRaAdapterState = "uninitialized";
  private readonly _id: string;
  private readonly serialPort: ISerialPort;
  private readonly config: LoRaRadioConfig;
  private readonly reassembler: LoRaReassembler;
  private readonly receiveHandlers = new Set<(msg: TransportMessage) => void>();
  private readonly lineBuffer = new LineBuffer();

  private cmdSeq = 1;
  private readonly pendingCommands = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timeoutId: ReturnType<typeof setTimeout> }
  >();

  private unsubscribeData: (() => void) | null = null;
  private unsubscribeError: (() => void) | null = null;
  private unsubscribeClose: (() => void) | null = null;

  private initTimeoutMs: number;
  private commandTimeoutMs: number;

  constructor(
    adapterId: string,
    serialPort: ISerialPort,
    config: Partial<LoRaRadioConfig> = {},
    options: { initTimeoutMs?: number; commandTimeoutMs?: number } = {},
  ) {
    this._id = adapterId;
    this.serialPort = serialPort;
    this.config = { ...DEFAULT_LORA_CONFIG, ...config };
    this.initTimeoutMs = options.initTimeoutMs ?? 5000;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 3000;
    this.reassembler = new LoRaReassembler({ maxFragmentPayloadBytes: this.config.maxPayloadBytes });
  }

  get id(): string { return this._id; }

  get capabilities(): TransportCapabilities {
    return {
      maxPayloadBytes: this.config.maxPayloadBytes * 255,
      estimatedBandwidthBps: 250,
      supportsBroadcast: true,
      supportsUnicast: true,
      supportsAcknowledgements: false,
      longRange: true,
    };
  }

  async initialize(): Promise<void> {
    this._state = "starting";
    this.loraState = "connecting";

    await this.serialPort.open();

    this.unsubscribeData = this.serialPort.onData((chunk) => {
      const lines = this.lineBuffer.append(chunk);
      for (const line of lines) {
        this.handleSerialLine(line);
      }
    });

    this.unsubscribeError = this.serialPort.onError((err) => {
      this._state = "error";
      this.loraState = "error";
      this.rejectAllPending(err);
    });

    this.unsubscribeClose = this.serialPort.onClose(() => {
      this._state = "stopped";
      this.loraState = "disconnected";
      this.rejectAllPending(new Error("Serial port closed"));
    });
  }

  async start(): Promise<void> {
    // Send IDENTIFY, wait for IDENTITY response.
    await this.sendCommand("IDENTIFY", {});

    // Configure the radio.
    await this.sendCommand("CONFIGURE", { config: this.config } satisfies { config: LoRaRadioConfig });

    // Enter receive mode.
    await this.sendCommand("LISTEN", {});

    this._state = "ready";
    this.loraState = "ready";
  }

  async stop(): Promise<void> {
    if (this.serialPort.isOpen) {
      try {
        await this.sendCommand("STOP_LISTEN", {});
      } catch {
        // Best-effort stop.
      }
    }

    this.unsubscribeData?.();
    this.unsubscribeError?.();
    this.unsubscribeClose?.();

    if (this.serialPort.isOpen) {
      await this.serialPort.close();
    }

    this._state = "stopped";
    this.loraState = "disconnected";
    this.rejectAllPending(new Error("Adapter stopped"));
  }

  async getStatus(): Promise<TransportState> {
    return this._state;
  }

  onReceive(handler: (msg: TransportMessage) => void): () => void {
    this.receiveHandlers.add(handler);
    return () => this.receiveHandlers.delete(handler);
  }

  async send(message: TransportMessage): Promise<{ accepted: boolean; reason?: string }> {
    if (this._state !== "ready") {
      return { accepted: false, reason: `LoRa serial adapter not ready (state: ${this._state})` };
    }
    if (Date.parse(message.expiresAt) <= Date.now()) {
      return { accepted: false, reason: "Message expired" };
    }
    if (message.hopCount >= message.maxHops) {
      return { accepted: false, reason: "Hop limit reached" };
    }

    const encoded = encodeTransportPayload({
      messageId: message.messageId,
      sourceNodeId: message.sourceNodeId,
      destinationNodeId: message.destinationNodeId,
      payload: Array.from(message.payload),
      createdAt: message.createdAt,
      expiresAt: message.expiresAt,
      hopCount: message.hopCount,
      maxHops: message.maxHops,
    });

    let packets: Uint8Array[];
    try {
      packets = fragmentPayload(
        message.messageId,
        encoded,
        message.hopCount,
        message.maxHops,
        false,
        { maxFragmentPayloadBytes: this.config.maxPayloadBytes },
        LORA_HEADER_SIZE + this.config.maxPayloadBytes,
      );
    } catch (err) {
      return { accepted: false, reason: `Fragmentation failed: ${err instanceof Error ? err.message : String(err)}` };
    }

    for (const packet of packets) {
      const packetB64 = bytesToBase64(packet);
      try {
        await this.sendCommand("TRANSMIT", { packetB64 } satisfies { packetB64: string });
      } catch (err) {
        return {
          accepted: false,
          reason: `Serial transmit failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    return { accepted: true };
  }

  // ---------------------------------------------------------------------------
  // Serial command helpers
  // ---------------------------------------------------------------------------

  private async sendCommand(type: import("./lora-types").SerialCommandType, payload: unknown): Promise<unknown> {
    const seq = this.cmdSeq++;
    const command: import("./lora-types").SerialCommand = { type, seq, payload };
    const line = serializeCommand(command);

    return new Promise<unknown>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingCommands.delete(seq);
        reject(new Error(`Serial command "${type}" timed out after ${this.commandTimeoutMs}ms (seq=${seq})`));
      }, this.commandTimeoutMs);

      this.pendingCommands.set(seq, { resolve, reject, timeoutId });

      this.serialPort.write(line).catch((err: Error) => {
        clearTimeout(timeoutId);
        this.pendingCommands.delete(seq);
        reject(err);
      });
    });
  }

  private handleSerialLine(line: string): void {
    let event: import("./lora-types").SerialEvent | null;
    try {
      event = parseSerialEvent(line);
    } catch {
      // Malformed line — ignore.
      return;
    }

    if (!event) return;

    // Resolve pending command if seq matches.
    if (event.seq !== undefined && this.pendingCommands.has(event.seq)) {
      const pending = this.pendingCommands.get(event.seq)!;
      clearTimeout(pending.timeoutId);
      this.pendingCommands.delete(event.seq);

      if (event.type === "ERROR") {
        pending.reject(new Error(`ESP32 error (seq=${event.seq}): ${JSON.stringify(event.payload)}`));
      } else {
        pending.resolve(event.payload);
      }
      return;
    }

    // Handle unsolicited events (e.g. RECEIVED from radio).
    if (event.type === "RECEIVED") {
      this.handleReceivedEvent(event.payload);
    }
  }

  private handleReceivedEvent(payload: unknown): void {
    if (
      typeof payload !== "object" || payload === null ||
      typeof (payload as Record<string, unknown>)["packetB64"] !== "string"
    ) {
      return;
    }

    const { packetB64, rssi = 0, snr = 0 } = payload as {
      packetB64: string;
      rssi?: number;
      snr?: number;
    };

    let rawBytes: Uint8Array;
    try {
      // Pure base64 decode — works in Node.js (18+) and browsers via atob,
      // with a manual fallback if atob is unavailable.
      rawBytes = base64ToBytes(packetB64);
    } catch {
      return;
    }

    this.ingestRawPacket(rawBytes);
  }

  /**
   * Ingest a raw LoRa packet (encoded bytes).
   * Exposed for testing without base64 overhead.
   */
  ingestRawPacket(rawBytes: Uint8Array): void {
    let decoded: LoRaPacket;
    try {
      decoded = decodeLoRaPacket(rawBytes);
    } catch {
      return; // Malformed or corrupted — discard.
    }

    const baseSeq = (decoded.sequenceNumber >>> 8) & 0xffffff;
    const messageId = `lora-serial-${baseSeq.toString(16).padStart(6, "0")}`;

    let assembled: Uint8Array | undefined;
    try {
      assembled = this.reassembler.ingest(rawBytes, messageId);
    } catch {
      return;
    }

    if (!assembled) return;

    try {
      const env = decodeTransportPayload<{
        messageId: string;
        sourceNodeId: string;
        destinationNodeId?: string;
        payload: number[];
        createdAt: string;
        expiresAt: string;
        hopCount: number;
        maxHops: number;
      }>(assembled);

      const msg: TransportMessage = {
        messageId: env.messageId,
        sourceNodeId: env.sourceNodeId,
        destinationNodeId: env.destinationNodeId,
        payload: new Uint8Array(env.payload),
        createdAt: env.createdAt,
        expiresAt: env.expiresAt,
        hopCount: env.hopCount,
        maxHops: env.maxHops,
      };

      for (const handler of this.receiveHandlers) {
        try { handler(msg); } catch { /* isolate */ }
      }
    } catch {
      // Malformed envelope — drop.
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, pending] of this.pendingCommands) {
      clearTimeout(pending.timeoutId);
      pending.reject(err);
    }
    this.pendingCommands.clear();
  }
}
