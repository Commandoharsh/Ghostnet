/**
 * Phase 6 — LoRa Transport Types
 *
 * Pure TypeScript type definitions for the LoRa transport layer.
 * No browser, Next.js, React, or hardware-driver imports.
 *
 * These types extend the Phase 3 transport contracts without modifying them.
 */

// ---------------------------------------------------------------------------
// Radio Configuration
// ---------------------------------------------------------------------------

/**
 * LoRa spreading factor: SF7 (fastest, shortest range) to SF12 (slowest, longest range).
 * Higher SF = longer range, lower data rate, more airtime.
 */
export type LoRaSpreadingFactor = 7 | 8 | 9 | 10 | 11 | 12;

/**
 * LoRa bandwidth in kHz.
 * 125 kHz is standard for most regions; 250 / 500 kHz for higher throughput.
 */
export type LoRaBandwidth = 7.8 | 10.4 | 15.6 | 20.8 | 31.25 | 41.7 | 62.5 | 125 | 250 | 500;

/**
 * LoRa coding rate: 4/5, 4/6, 4/7, or 4/8.
 * Higher = more redundancy, lower throughput.
 */
export type LoRaCodingRate = "4/5" | "4/6" | "4/7" | "4/8";

/**
 * Complete LoRa radio configuration.
 *
 * IMPORTANT: Frequency must comply with local radio regulations.
 * - India (IN865): 865–867 MHz (WPC/DoT rules apply; verify before transmitting)
 * - EU863-870: 863–870 MHz (ETSI EN 300 220)
 * - US915: 902–928 MHz (FCC Part 15)
 * - AU915: 915–928 MHz (ACMA)
 * This prototype defaults to 865.0625 MHz (IN865 channel 0, listen-only safe default).
 * DO NOT transmit without verifying applicable regional regulations and equipment certification.
 */
export interface LoRaRadioConfig {
  /** Centre frequency in MHz. Default: 865.0625 (IN865 Ch0). */
  frequencyMHz: number;
  /** Spreading factor (default SF9). */
  spreadingFactor: LoRaSpreadingFactor;
  /** Signal bandwidth in kHz (default 125). */
  bandwidthKHz: LoRaBandwidth;
  /** Coding rate (default "4/5"). */
  codingRate: LoRaCodingRate;
  /** TX power in dBm (default 14; regulatory max varies by region). */
  txPowerDbm: number;
  /** Preamble length in symbols (default 8). */
  preambleLength: number;
  /** Sync word: 0x12 = private network, 0x34 = public LoRaWAN. Default 0x12. */
  syncWord: number;
  /** Enable hardware CRC on the radio chip (default true). */
  enableCrc: boolean;
  /** Maximum payload bytes this radio link will accept (default 222 for SX1262 LoRa). */
  maxPayloadBytes: number;
}

/** Safe defaults for the IN865 band. Verify regulations before transmitting. */
export const DEFAULT_LORA_CONFIG: Readonly<LoRaRadioConfig> = {
  frequencyMHz: 865.0625,
  spreadingFactor: 9,
  bandwidthKHz: 125,
  codingRate: "4/5",
  txPowerDbm: 14,
  preambleLength: 8,
  syncWord: 0x12,
  enableCrc: true,
  maxPayloadBytes: 222,
} as const;

// ---------------------------------------------------------------------------
// LoRa Packet Format
// ---------------------------------------------------------------------------

/**
 * LoRa packet header — 16 bytes fixed.
 *
 * Offset  Size  Field
 * ──────  ────  ─────────────────────────────────────────────────────────
 *  0       1    Magic byte 1 (0x4C = 'L')
 *  1       1    Magic byte 2 (0x52 = 'R')
 *  2       1    Protocol version (0x01)
 *  3       1    Flags (bit 0: fragment, bit 1: last_fragment, bit 2: ack_request)
 *  4       1    Fragment index (0-based; 0 when not fragmented)
 *  5       1    Total fragment count (1 when not fragmented)
 *  6       2    Payload length in bytes (big-endian uint16)
 *  8       2    CRC-16/CCITT of the payload (big-endian uint16)
 * 10       1    Hop count
 * 11       1    Max hops
 * 12       4    Message sequence number (big-endian uint32; unique per message+fragment)
 * Total: 16 bytes header + N bytes payload
 */
export const LORA_MAGIC_1 = 0x4c; // 'L'
export const LORA_MAGIC_2 = 0x52; // 'R'
export const LORA_PROTOCOL_VERSION = 0x01;
export const LORA_HEADER_SIZE = 16;

export const LORA_FLAG_FRAGMENT = 0x01;
export const LORA_FLAG_LAST_FRAGMENT = 0x02;
export const LORA_FLAG_ACK_REQUEST = 0x04;

export interface LoRaPacket {
  /** Protocol version. */
  version: number;
  /** Packet flags (see LORA_FLAG_* constants). */
  flags: number;
  /** 0-based index of this fragment within the message. */
  fragmentIndex: number;
  /** Total number of fragments for the original message (1 = not fragmented). */
  totalFragments: number;
  /** Payload byte length (must equal payload.length). */
  payloadLength: number;
  /** CRC-16/CCITT of the payload bytes. */
  crc16: number;
  /** Hop count at the time of transmission. */
  hopCount: number;
  /** Maximum allowed hops. */
  maxHops: number;
  /**
   * 32-bit sequence number.
   * For fragmented messages this is: (messageSeq << 8) | fragmentIndex.
   * For unfragmented messages this is simply messageSeq.
   */
  sequenceNumber: number;
  /** Payload bytes for this packet. */
  payload: Uint8Array;
}

// ---------------------------------------------------------------------------
// Serial Protocol (GhostNet ↔ ESP32)
// ---------------------------------------------------------------------------

/**
 * Commands sent from the host computer to the ESP32 firmware over USB serial.
 *
 * Wire format: one JSON object per line, UTF-8, LF-terminated.
 * Maximum line length: 4096 characters.
 */
export type SerialCommandType =
  | "IDENTIFY"      // Request device identification
  | "CONFIGURE"     // Apply LoRa radio configuration
  | "TRANSMIT"      // Transmit a packet
  | "STATUS"        // Request radio status
  | "RESET"         // Software reset the radio
  | "LISTEN"        // Enable continuous receive mode
  | "STOP_LISTEN";  // Disable receive mode

/**
 * Events sent from the ESP32 to the host computer over USB serial.
 */
export type SerialEventType =
  | "IDENTITY"      // Response to IDENTIFY
  | "CONFIGURED"    // Configuration applied
  | "TRANSMITTED"   // Packet transmission result
  | "RECEIVED"      // Incoming packet received from radio
  | "STATUS"        // Radio status response
  | "ERROR"         // Firmware error
  | "READY";        // Firmware booted and ready

export interface SerialCommand {
  type: SerialCommandType;
  seq: number;             // Command sequence number for correlation
  payload?: unknown;       // Command-specific data
}

export interface SerialEvent {
  type: SerialEventType;
  seq?: number;            // Correlates to command seq (if applicable)
  payload?: unknown;       // Event-specific data
  timestamp?: string;      // ISO 8601 UTC
}

/** Payload for CONFIGURE command. */
export interface ConfigurePayload {
  config: LoRaRadioConfig;
}

/** Payload for TRANSMIT command. */
export interface TransmitPayload {
  /** Base64-encoded packet bytes. */
  packetB64: string;
}

/** Payload for IDENTITY event. */
export interface IdentityPayload {
  firmware: string;
  hardware: string;
  version: string;
  radioChip: "SX1262" | "SX1278" | "unknown";
}

/** Payload for TRANSMITTED event. */
export interface TransmittedPayload {
  accepted: boolean;
  reason?: string;
  airTimeMs?: number;
}

/** Payload for RECEIVED event. */
export interface ReceivedPayload {
  /** Base64-encoded raw LoRa packet bytes. */
  packetB64: string;
  rssi: number;
  snr: number;
  timestamp: string;
}

/** Payload for STATUS event. */
export interface StatusPayload {
  state: LoRaAdapterState;
  rssi?: number;
  temperature?: number;
}

// ---------------------------------------------------------------------------
// Adapter State
// ---------------------------------------------------------------------------

export type LoRaAdapterState =
  | "uninitialized"
  | "connecting"
  | "connected"
  | "configuring"
  | "ready"
  | "transmitting"
  | "receiving"
  | "error"
  | "disconnected";

// ---------------------------------------------------------------------------
// Simulator Types
// ---------------------------------------------------------------------------

export interface SimulatedNode {
  nodeId: string;
  /** Geographic position for range calculations. */
  x: number;
  y: number;
  /** Maximum transmission range in coordinate units. */
  rangeUnits: number;
  /** True if the node is online. */
  online: boolean;
}

export interface SimulatedLink {
  fromNodeId: string;
  toNodeId: string;
  /** Signal quality 0.0–1.0. */
  quality: number;
  /** True if packets on this link should be dropped. */
  forceDrop: boolean;
}

export interface SimulatorConfig {
  /** Maximum payload bytes per LoRa packet (default 222). */
  maxPayloadBytes?: number;
  /** Base latency per transmission in ms (default 50). */
  baseLatencyMs?: number;
  /** Additional latency per 100 bytes in ms (default 10). */
  bytesLatencyMs?: number;
  /** Global packet loss probability 0.0–1.0 (default 0). */
  packetLossRate?: number;
  /** Global packet corruption probability 0.0–1.0 (default 0). */
  corruptionRate?: number;
  /** Injectable random function for deterministic tests. Default: Math.random. */
  random?: () => number;
}

// ---------------------------------------------------------------------------
// Fragmentation types
// ---------------------------------------------------------------------------

export interface FragmentAssembly {
  messageId: string;
  totalFragments: number;
  receivedFragments: Map<number, Uint8Array>;
  firstReceivedAtMs: number;
  expiresAtMs: number;
}

export interface FragmentationConfig {
  /** Maximum bytes per fragment payload (default 200; leaves room for header). */
  maxFragmentPayloadBytes?: number;
  /** How long in ms to hold incomplete assemblies before discarding (default 30 000). */
  assemblyTtlMs?: number;
  /** Maximum concurrent incomplete assemblies (default 32). */
  maxConcurrentAssemblies?: number;
}
