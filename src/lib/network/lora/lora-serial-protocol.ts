/**
 * Phase 6 — Serial Protocol Parser/Serializer
 *
 * Implements the line-delimited JSON protocol between the GhostNet host
 * application and the ESP32 firmware over USB serial.
 *
 * Wire format:
 *   - One JSON object per line, UTF-8 encoded, LF-terminated (\n).
 *   - Maximum line length: 4096 characters.
 *   - Both commands (host→ESP32) and events (ESP32→host) use this format.
 *
 * This module handles framing, parsing, and validation only.
 * It does not open or manage the serial port itself.
 *
 * Pure TypeScript; no Node.js or browser serial API imports here.
 */

import type {
  SerialCommand,
  SerialCommandType,
  SerialEvent,
  SerialEventType,
  TransmitPayload,
  ReceivedPayload,
  IdentityPayload,
  TransmittedPayload,
  StatusPayload,
  ConfigurePayload,
} from "./lora-types";

export const MAX_SERIAL_LINE_LENGTH = 4096;

export class SerialProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SerialProtocolError";
  }
}

/** Valid command types for guard checks. */
const VALID_COMMAND_TYPES = new Set<SerialCommandType>([
  "IDENTIFY", "CONFIGURE", "TRANSMIT", "STATUS", "RESET", "LISTEN", "STOP_LISTEN",
]);

/** Valid event types for guard checks. */
const VALID_EVENT_TYPES = new Set<SerialEventType>([
  "IDENTITY", "CONFIGURED", "TRANSMITTED", "RECEIVED", "STATUS", "ERROR", "READY",
]);

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

/**
 * Serialize a SerialCommand to a line-framed JSON string (LF-terminated).
 */
export function serializeCommand(command: SerialCommand): string {
  if (!VALID_COMMAND_TYPES.has(command.type)) {
    throw new SerialProtocolError(`Unknown serial command type: "${command.type}"`);
  }
  if (typeof command.seq !== "number" || !Number.isInteger(command.seq) || command.seq < 0) {
    throw new SerialProtocolError("Command seq must be a non-negative integer");
  }

  const line = JSON.stringify(command) + "\n";
  if (line.length > MAX_SERIAL_LINE_LENGTH) {
    throw new SerialProtocolError(
      `Serialized command exceeds maximum line length (${line.length} > ${MAX_SERIAL_LINE_LENGTH})`,
    );
  }
  return line;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Parse a raw line received from the ESP32 into a SerialEvent.
 *
 * Returns null for empty/whitespace-only lines (firmware keepalives).
 * Throws SerialProtocolError for malformed or oversized lines.
 */
export function parseSerialEvent(line: string): SerialEvent | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.length > MAX_SERIAL_LINE_LENGTH) {
    throw new SerialProtocolError(
      `Serial line exceeds maximum allowed length (${trimmed.length} > ${MAX_SERIAL_LINE_LENGTH})`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new SerialProtocolError(`Failed to parse JSON from serial line: ${trimmed.slice(0, 80)}`);
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new SerialProtocolError("Serial event must be a JSON object");
  }

  const obj = parsed as Record<string, unknown>;

  if (typeof obj["type"] !== "string") {
    throw new SerialProtocolError("Serial event missing or invalid 'type' field");
  }

  if (!VALID_EVENT_TYPES.has(obj["type"] as SerialEventType)) {
    throw new SerialProtocolError(`Unknown serial event type: "${obj["type"] as string}"`);
  }

  return {
    type: obj["type"] as SerialEventType,
    seq: typeof obj["seq"] === "number" ? obj["seq"] : undefined,
    payload: obj["payload"],
    timestamp: typeof obj["timestamp"] === "string" ? obj["timestamp"] : undefined,
  };
}

// ---------------------------------------------------------------------------
// Line buffer — splits a byte stream into complete lines
// ---------------------------------------------------------------------------

/**
 * LineBuffer accumulates incoming bytes and emits complete lines
 * delimited by LF (\n).  Handles partial writes and multi-line chunks.
 */
export class LineBuffer {
  private buffer = "";

  /**
   * Append raw data to the buffer and emit complete lines.
   * @param data  Raw text received from serial port.
   * @returns     Array of complete lines (without the trailing \n).
   */
  append(data: string): string[] {
    this.buffer += data;
    const lines: string[] = [];

    let newlineIdx: number;
    while ((newlineIdx = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newlineIdx);
      this.buffer = this.buffer.slice(newlineIdx + 1);
      lines.push(line);
    }

    // Discard oversized partial lines to prevent memory exhaustion.
    if (this.buffer.length > MAX_SERIAL_LINE_LENGTH * 2) {
      this.buffer = "";
    }

    return lines;
  }

  /** Remaining incomplete line in the buffer. */
  pending(): string {
    return this.buffer;
  }

  /** Reset the buffer. */
  clear(): void {
    this.buffer = "";
  }
}

// ---------------------------------------------------------------------------
// Payload type guards
// ---------------------------------------------------------------------------

export function isTransmitPayload(p: unknown): p is TransmitPayload {
  return typeof p === "object" && p !== null && typeof (p as Record<string, unknown>)["packetB64"] === "string";
}

export function isReceivedPayload(p: unknown): p is ReceivedPayload {
  return (
    typeof p === "object" && p !== null &&
    typeof (p as Record<string, unknown>)["packetB64"] === "string" &&
    typeof (p as Record<string, unknown>)["rssi"] === "number" &&
    typeof (p as Record<string, unknown>)["snr"] === "number"
  );
}

export function isIdentityPayload(p: unknown): p is IdentityPayload {
  return typeof p === "object" && p !== null && typeof (p as Record<string, unknown>)["firmware"] === "string";
}

export function isTransmittedPayload(p: unknown): p is TransmittedPayload {
  return typeof p === "object" && p !== null && typeof (p as Record<string, unknown>)["accepted"] === "boolean";
}

export function isStatusPayload(p: unknown): p is StatusPayload {
  return typeof p === "object" && p !== null && typeof (p as Record<string, unknown>)["state"] === "string";
}

export function isConfigurePayload(p: unknown): p is ConfigurePayload {
  return typeof p === "object" && p !== null && typeof (p as Record<string, unknown>)["config"] === "object";
}
