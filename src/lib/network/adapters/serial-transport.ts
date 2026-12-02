/**
 * Phase 10 — Hardware-Independent Serial/LoRa Transport Adapter
 *
 * Provides a hardware-agnostic interface for communicating over a serial port
 * connected to a LoRa radio module (e.g. RYLR998, E22, SX1276 with AT firmware).
 *
 * Architecture:
 *   - SerialPortDriver: abstract interface that any concrete serial driver
 *     must implement.  The real Node.js implementation (using the `serialport`
 *     npm package) is separated into RealSerialDriver so it is NEVER loaded
 *     unless explicitly instantiated.  Tests inject a MockSerialDriver.
 *   - LoRaSerialAdapter: a TransportAdapter that wraps a SerialPortDriver and
 *     translates between TransportMessage ↔ AT command frames.
 *   - MockSerialDriver: a fully testable in-process serial driver simulation.
 *
 * Hardware status:
 *   This module is TESTABLE using MockSerialDriver.
 *   PHYSICAL radio communication via RealSerialDriver requires:
 *     - An actual serial port (COMn on Windows, /dev/ttyUSBn on Linux).
 *     - A compatible LoRa module that accepts AT commands.
 *     - Correct baud rate, spreading factor, and frequency settings.
 *   Physical testing has NOT been performed.  MockSerialDriver is used for all
 *   automated tests in this codebase.
 *
 * AT command framing (compatible with RYLR series modules):
 *   Send:    AT+SEND=<address>,<length>,<hex-data>\r\n
 *   Receive: +RCV=<address>,<length>,<hex-data>,<rssi>,<snr>\r\n
 *
 * Design constraints:
 *   - The adapter does not break existing SimulatorAdapter functionality.
 *   - Packet framing and validation use the existing Phase 3 codec.
 *   - Hardware signal info (RSSI/SNR) is recorded only when actually provided
 *     by the hardware — never fabricated.
 *   - Pure TypeScript; no browser or framework dependencies.
 */

import type { TransportAdapter, TransportCapabilities, TransportMessage, TransportState } from "../types";
import { encodePacket, decodePacket, transportMessageToEnvelope, envelopeToTransportMessage, DEFAULT_MAX_PACKET_BYTES } from "../codec";
import { fragment, isFragment, Reassembler } from "../fragmentation";

// ---------------------------------------------------------------------------
// Serial Port Driver Interface
// ---------------------------------------------------------------------------

/**
 * Abstract interface for a serial port connection.
 * Implementations: MockSerialDriver (testing), RealSerialDriver (production).
 */
export interface SerialPortDriver {
  /** Open the serial port with the given configuration. */
  open(config: SerialPortConfig): Promise<void>;
  /** Close the serial port and release OS resources. */
  close(): Promise<void>;
  /** Write raw bytes to the serial port. */
  write(data: Uint8Array): Promise<void>;
  /** Register a handler for incoming raw bytes. */
  onData(handler: (data: Uint8Array) => void): () => void;
  /** Register a handler for driver errors. */
  onError(handler: (error: Error) => void): () => void;
  /** Whether the port is currently open and operational. */
  readonly isOpen: boolean;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface SerialPortConfig {
  /** Serial port path, e.g. "COM3" (Windows) or "/dev/ttyUSB0" (Linux). */
  path: string;
  /** Baud rate.  Common LoRa module values: 9600, 115200. */
  baudRate: number;
  /** Data bits (default 8). */
  dataBits?: 5 | 6 | 7 | 8;
  /** Stop bits (default 1). */
  stopBits?: 1 | 1.5 | 2;
  /** Parity (default "none"). */
  parity?: "none" | "even" | "odd" | "mark" | "space";
}

export interface LoRaRadioParams {
  /** LoRa module address (0–65535). */
  address?: number;
  /** Network ID (0–16, some modules). */
  networkId?: number;
  /** Frequency in MHz (e.g. 915.0 for US, 868.0 for EU). */
  frequencyMHz?: number;
  /** Spreading factor (6–12). Higher = longer range, slower. */
  spreadingFactor?: number;
  /** Bandwidth in kHz (e.g. 125, 250, 500). */
  bandwidthKhz?: number;
  /** Coding rate denominator (5–8). */
  codingRate?: number;
  /** Output power in dBm (depends on module; e.g. 1–22). */
  outputPowerDbm?: number;
}

export interface LoRaSerialAdapterConfig {
  /** Adapter ID (must be unique in the registry). */
  id: string;
  /** Serial port configuration. */
  serial: SerialPortConfig;
  /** Optional LoRa radio parameters. */
  radio?: LoRaRadioParams;
  /** Serial port driver implementation. Defaults to MockSerialDriver if not provided. */
  driver?: SerialPortDriver;
  /** Maximum packet bytes for this link.  LoRa typically limits payloads to 250 bytes. */
  maxPacketBytes?: number;
  /**
   * Connection recovery: number of times to attempt reconnection after
   * an error before giving up.  Default 3.
   */
  maxReconnectAttempts?: number;
  /** Delay between reconnection attempts in ms.  Default 5000. */
  reconnectDelayMs?: number;
}

// ---------------------------------------------------------------------------
// Signal Information
// ---------------------------------------------------------------------------

/**
 * Hardware-provided signal quality data.
 * Fields are populated only when the hardware reports them.
 * Never fabricate these values.
 */
export interface SignalInfo {
  /** Received Signal Strength Indicator in dBm (hardware provided). */
  rssiDbm?: number;
  /** Signal-to-Noise Ratio in dB (hardware provided). */
  snrDb?: number;
}

// ---------------------------------------------------------------------------
// Received Frame
// ---------------------------------------------------------------------------

export interface LoRaReceivedFrame {
  sourceAddress: number;
  dataHex: string;
  signal: SignalInfo;
  receivedAt: string;
}

// ---------------------------------------------------------------------------
// AT command helpers
// ---------------------------------------------------------------------------

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s/g, "");
  if (clean.length % 2 !== 0) throw new Error(`Invalid hex string length: ${clean.length}`);
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    const byte = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error(`Invalid hex byte at position ${i * 2}`);
    bytes[i] = byte;
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

function buildAtSendCommand(address: number, data: Uint8Array): Uint8Array {
  const hex = bytesToHex(data);
  const cmd = `AT+SEND=${address},${data.byteLength},${hex}\r\n`;
  return TEXT_ENCODER.encode(cmd);
}

/**
 * Parse an incoming AT response line.
 * Returns null if the line does not match the expected +RCV= format.
 */
function parseRcvLine(line: string): LoRaReceivedFrame | null {
  // Format: +RCV=<addr>,<len>,<hexdata>,<rssi>,<snr>
  const match = /^\+RCV=(\d+),(\d+),([0-9A-Fa-f]+),(-?\d+),(-?\d+(?:\.\d+)?)/.exec(line.trim());
  if (!match) return null;

  const sourceAddress = parseInt(match[1], 10);
  const declaredLen = parseInt(match[2], 10);
  const dataHex = match[3];
  const rssiDbm = parseInt(match[4], 10);
  const snrDb = parseFloat(match[5]);

  // Validate declared length matches actual hex data.
  if (dataHex.length !== declaredLen * 2) return null;

  return {
    sourceAddress,
    dataHex,
    signal: { rssiDbm, snrDb },
    receivedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// LoRaSerialAdapter
// ---------------------------------------------------------------------------

export class LoRaSerialAdapter implements TransportAdapter {
  readonly id: string;
  readonly kind = "lora" as const;
  readonly capabilities: TransportCapabilities;

  private readonly driver: SerialPortDriver;
  private readonly serialConfig: SerialPortConfig;
  private readonly radioParams: LoRaRadioParams;
  private readonly maxPacketBytes: number;
  private readonly maxReconnectAttempts: number;
  private readonly reconnectDelayMs: number;

  private state: TransportState = "stopped";
  private readonly handlers = new Set<(message: TransportMessage) => void>();
  private readonly errorHandlers = new Set<(error: Error) => void>();

  /** Rolling line buffer for incomplete AT responses. */
  private lineBuffer = "";
  /** Bounded fragment reassembly state for inbound LoRa packets. */
  private readonly reassembler: Reassembler;
  /** Reconnect attempt counter. */
  private reconnectCount = 0;
  private reconnecting = false;

  /** Hardware signal info from the last received packet (never fabricated). */
  private lastSignal: SignalInfo = {};

  /** Transmission and reception statistics. */
  private txCount = 0;
  private rxCount = 0;
  private txErrorCount = 0;
  private lastError: string | undefined;

  private unsubscribeDriverData: (() => void) | null = null;
  private unsubscribeDriverError: (() => void) | null = null;

  constructor(config: LoRaSerialAdapterConfig) {
    if (!config.id?.trim()) throw new Error("LoRaSerialAdapter requires a valid id");
    if (!config.serial?.path) throw new Error("LoRaSerialAdapter requires a serial port path");

    this.id = config.id.trim();
    this.serialConfig = config.serial;
    this.radioParams = config.radio ?? {};
    this.maxPacketBytes = config.maxPacketBytes ?? 240; // Conservative LoRa limit
    if (!Number.isInteger(this.maxPacketBytes) || this.maxPacketBytes <= 26 || this.maxPacketBytes > 65_535) {
      throw new Error("LoRaSerialAdapter maxPacketBytes must be an integer between 27 and 65535");
    }
    this.reassembler = new Reassembler({
      maxPendingMessages: 64,
      reassemblyTimeoutMs: 30_000,
      maxFragmentBytes: this.maxPacketBytes,
      maxBufferedBytes: 1_048_576,
    });
    this.maxReconnectAttempts = config.maxReconnectAttempts ?? 3;
    this.reconnectDelayMs = config.reconnectDelayMs ?? 5_000;
    this.driver = config.driver ?? new MockSerialDriver();

    this.capabilities = {
      maxPayloadBytes: this.maxPacketBytes,
      estimatedBandwidthBps: 2_400, // Conservative LoRa estimate at SF12
      supportsBroadcast: true,
      supportsUnicast: true,
      supportsAcknowledgements: true,
      longRange: true,
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async initialize(): Promise<void> {
    this.state = "starting";
    // Nothing to do until start() opens the driver.
  }

  async start(): Promise<void> {
    try {
      await this.driver.open(this.serialConfig);
      this.hookDriverEvents();
      await this.configureRadio();
      this.state = "ready";
      this.reconnectCount = 0;
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Serial port open failed";
      this.lastError = msg;
      this.state = "error";
      this.emitError(new Error(`LoRaSerialAdapter start failed: ${msg}`));
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.unsubscribeDriverData?.();
    this.unsubscribeDriverError?.();
    this.unsubscribeDriverData = null;
    this.unsubscribeDriverError = null;

    try {
      // Close even when isOpen is false: a native driver may still hold a
      // stale handle after an unexpected close/error event.
      await this.driver.close();
    } catch {
      // Best-effort close.
    } finally {
      this.state = "stopped";
      this.lineBuffer = "";
      this.reassembler.pruneTimedOut();
    }
  }

  async getStatus(): Promise<TransportState> {
    if (this.state === "ready" && !this.driver.isOpen) {
      this.state = "degraded";
    }
    return this.state;
  }

  // ---------------------------------------------------------------------------
  // Send
  // ---------------------------------------------------------------------------

  async send(message: TransportMessage): Promise<{ accepted: boolean; reason?: string }> {
    if (this.state !== "ready") {
      return { accepted: false, reason: `Adapter not ready (state: ${this.state})` };
    }
    if (!this.driver.isOpen) {
      this.state = "degraded";
      return { accepted: false, reason: "Serial port is not open" };
    }
    if (Date.parse(message.expiresAt) <= Date.now()) {
      return { accepted: false, reason: "Message expired" };
    }

    // Encode the complete GhostNet packet first. The radio MTU applies to
    // each transmitted frame, not to the logical message as a whole.
    let encoded: Uint8Array;
    try {
      const envelope = transportMessageToEnvelope(message);
      encoded = encodePacket(envelope, DEFAULT_MAX_PACKET_BYTES);
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Packet encoding failed";
      return { accepted: false, reason: msg };
    }

    let frames: Uint8Array[];
    try {
      frames = encoded.byteLength <= this.maxPacketBytes
        ? [encoded]
        : fragment(message.messageId, encoded, this.maxPacketBytes);
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Packet fragmentation failed";
      return { accepted: false, reason: msg };
    }

    const targetAddress = this.radioParams.address ?? 0;
    try {
      // Send sequentially to preserve fragment order on serial-backed radios.
      for (const frame of frames) {
        if (frame.byteLength > this.maxPacketBytes) {
          throw new Error(`Fragment (${frame.byteLength} bytes) exceeds LoRa MTU (${this.maxPacketBytes} bytes)`);
        }
        await this.driver.write(buildAtSendCommand(targetAddress, frame));
        this.txCount++;
      }
      return { accepted: true };
    } catch (error) {
      this.txErrorCount++;
      const msg = error instanceof Error ? error.message : "Serial write failed";
      this.lastError = msg;
      this.state = "degraded";
      this.emitError(new Error(msg));
      return { accepted: false, reason: msg };
    }
  }

  // ---------------------------------------------------------------------------
  // Receive
  // ---------------------------------------------------------------------------

  onReceive(handler: (message: TransportMessage) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  // ---------------------------------------------------------------------------
  // Error handling
  // ---------------------------------------------------------------------------

  onError(handler: (error: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  // ---------------------------------------------------------------------------
  // Signal info (hardware-provided only)
  // ---------------------------------------------------------------------------

  /** Returns signal info from the most recently received packet. */
  getLastSignal(): SignalInfo {
    return { ...this.lastSignal };
  }

  // ---------------------------------------------------------------------------
  // Statistics
  // ---------------------------------------------------------------------------

  getStats(): { txCount: number; rxCount: number; txErrorCount: number; lastError?: string } {
    return { txCount: this.txCount, rxCount: this.rxCount, txErrorCount: this.txErrorCount, lastError: this.lastError };
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private hookDriverEvents(): void {
    this.unsubscribeDriverData?.();
    this.unsubscribeDriverError?.();

    this.unsubscribeDriverData = this.driver.onData(chunk => {
      this.processIncomingChunk(chunk);
    });

    this.unsubscribeDriverError = this.driver.onError(error => {
      this.lastError = error.message;
      this.state = "degraded";
      this.emitError(error);
      void this.attemptReconnect();
    });
  }

  /** Buffer incoming bytes and process complete lines. */
  private processIncomingChunk(chunk: Uint8Array): void {
    this.lineBuffer += TEXT_DECODER.decode(chunk);
    // A malformed radio stream must not grow memory without bound while it
    // withholds a newline. Drop the oversized partial line and report it.
    if (this.lineBuffer.length > 131_072) {
      this.lineBuffer = "";
      this.emitError(new Error("LoRaSerialAdapter: dropped oversized unterminated serial line"));
      return;
    }
    const lines = this.lineBuffer.split("\n");
    // All complete lines are lines[0..n-2]; the incomplete tail stays in buffer.
    this.lineBuffer = lines.pop() ?? "";
    for (const line of lines) {
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    const frame = parseRcvLine(trimmed);
    if (!frame) return; // Not a +RCV line (could be AT+OK, error, etc.)

    this.rxCount++;
    // Record hardware signal info.
    this.lastSignal = { ...frame.signal };

    // Decode either a complete GhostNet packet or a transport fragment.
    let dataBytes: Uint8Array;
    try {
      dataBytes = hexToBytes(frame.dataHex);
    } catch {
      return;
    }

    if (isFragment(dataBytes)) {
      const assembled = this.reassembler.accept(dataBytes);
      if (!assembled?.done) return;
      dataBytes = assembled.payload;
    }

    let parsed: ReturnType<typeof decodePacket>;
    try {
      parsed = decodePacket(dataBytes, DEFAULT_MAX_PACKET_BYTES);
    } catch {
      // Malformed, incomplete, or non-GhostNet packet — drop silently.
      return;
    }

    const message = envelopeToTransportMessage(parsed);
    this.handlers.forEach(handler => {
      try {
        handler({ ...message, payload: new Uint8Array(message.payload) });
      } catch {
        // Handler errors must not crash the receive pipeline.
      }
    });
  }

  private async configureRadio(): Promise<void> {
    // Send AT configuration commands if radio params are specified.
    // This is a best-effort sequence; individual failures are non-fatal.
    const cmds: string[] = [];

    if (this.radioParams.address !== undefined) {
      cmds.push(`AT+ADDRESS=${this.radioParams.address}\r\n`);
    }
    if (this.radioParams.networkId !== undefined) {
      cmds.push(`AT+NETWORKID=${this.radioParams.networkId}\r\n`);
    }
    if (this.radioParams.frequencyMHz !== undefined) {
      cmds.push(`AT+BAND=${Math.round(this.radioParams.frequencyMHz * 1_000_000)}\r\n`);
    }
    if (
      this.radioParams.spreadingFactor !== undefined ||
      this.radioParams.bandwidthKhz !== undefined ||
      this.radioParams.codingRate !== undefined ||
      this.radioParams.outputPowerDbm !== undefined
    ) {
      const sf = this.radioParams.spreadingFactor ?? 10;
      const bw = this.radioParams.bandwidthKhz ?? 125;
      const cr = this.radioParams.codingRate ?? 1;
      const pwr = this.radioParams.outputPowerDbm ?? 14;
      cmds.push(`AT+PARAMETER=${sf},${bw},${cr},${pwr}\r\n`);
    }

    for (const cmd of cmds) {
      try {
        await this.driver.write(TEXT_ENCODER.encode(cmd));
      } catch {
        // Non-fatal configuration errors — log but continue.
      }
    }
  }

  private async attemptReconnect(): Promise<void> {
    if (this.reconnecting || this.state === "stopped") return;
    if (this.reconnectCount >= this.maxReconnectAttempts) {
      this.state = "error";
      this.emitError(new Error(`LoRaSerialAdapter: max reconnect attempts (${this.maxReconnectAttempts}) reached`));
      return;
    }

    this.reconnecting = true;
    this.reconnectCount++;
    try {
      await delay(this.reconnectDelayMs);
      if (this.isStopped()) return;
      await this.stop();
      await this.start();
    } catch {
      // A subsequent driver error or explicit restart can trigger recovery.
    } finally {
      this.reconnecting = false;
    }
  }

  private isStopped(): boolean {
    return this.state === "stopped";
  }

  private emitError(error: Error): void {
    this.errorHandlers.forEach(h => {
      try { h(error); } catch { /* isolate */ }
    });
  }
}

// ---------------------------------------------------------------------------
// MockSerialDriver
// ---------------------------------------------------------------------------

/**
 * In-process serial driver for testing without physical hardware.
 *
 * Features:
 *   - Bidirectional loopback: bytes written are echoed back as received data
 *     (useful for round-trip codec tests).
 *   - Inject incoming bytes via `simulateIncoming()`.
 *   - Simulate connection errors via `simulateError()`.
 *   - Simulate disconnection via `simulateDisconnect()`.
 */
export class MockSerialDriver implements SerialPortDriver {
  private _isOpen = false;
  private readonly dataHandlers = new Set<(data: Uint8Array) => void>();
  private readonly errorHandlers = new Set<(error: Error) => void>();
  private config: SerialPortConfig | null = null;

  /** When true, written bytes are looped back as received data. */
  public loopback = false;
  /** Simulated latency for loopback in ms.  0 = microtask. */
  public loopbackLatencyMs = 0;
  /** Error to throw on the next write call.  Cleared after throwing. */
  public nextWriteError: Error | null = null;

  get isOpen(): boolean { return this._isOpen; }
  get portConfig(): SerialPortConfig | null { return this.config; }

  async open(config: SerialPortConfig): Promise<void> {
    if (this._isOpen) throw new Error("MockSerialDriver: already open");
    this.config = { ...config };
    this._isOpen = true;
  }

  async close(): Promise<void> {
    this._isOpen = false;
    this.config = null;
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this._isOpen) throw new Error("MockSerialDriver: port not open");
    if (this.nextWriteError) {
      const err = this.nextWriteError;
      this.nextWriteError = null;
      throw err;
    }

    if (this.loopback) {
      const copy = new Uint8Array(data);
      if (this.loopbackLatencyMs > 0) {
        setTimeout(() => this.dispatchData(copy), this.loopbackLatencyMs);
      } else {
        queueMicrotask(() => this.dispatchData(copy));
      }
    }
  }

  onData(handler: (data: Uint8Array) => void): () => void {
    this.dataHandlers.add(handler);
    return () => this.dataHandlers.delete(handler);
  }

  onError(handler: (error: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  // ---------------------------------------------------------------------------
  // Test helpers
  // ---------------------------------------------------------------------------

  /**
   * Inject raw bytes as if received from the serial port.
   * Use this to simulate incoming AT response lines from the LoRa module.
   */
  simulateIncoming(data: Uint8Array): void {
    this.dispatchData(data);
  }

  /**
   * Inject a +RCV= response line as if received from the LoRa module.
   * Convenience wrapper for end-to-end receive tests.
   */
  simulateRcvLine(sourceAddress: number, hexData: string, rssiDbm = -60, snrDb = 9.5): void {
    const line = `+RCV=${sourceAddress},${hexData.length / 2},${hexData},${rssiDbm},${snrDb}\r\n`;
    this.simulateIncoming(TEXT_ENCODER.encode(line));
  }

  /** Fire an error on all registered error handlers (simulates hardware fault). */
  simulateError(error: Error): void {
    this.errorHandlers.forEach(h => {
      try { h(error); } catch { /* isolate */ }
    });
  }

  /** Simulate a physical disconnection. */
  simulateDisconnect(): void {
    this._isOpen = false;
    this.simulateError(new Error("MockSerialDriver: simulated disconnection"));
  }

  private dispatchData(data: Uint8Array): void {
    this.dataHandlers.forEach(h => {
      try { h(new Uint8Array(data)); } catch { /* isolate */ }
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
