/**
 * Phase 6 — LoRa Packet Codec
 *
 * Encodes and decodes the compact LoRa binary packet format.
 *
 * Header layout (16 bytes):
 *   [0]     Magic 1   (0x4C)
 *   [1]     Magic 2   (0x52)
 *   [2]     Version   (0x01)
 *   [3]     Flags
 *   [4]     Fragment index
 *   [5]     Total fragments
 *   [6-7]   Payload length (uint16 BE)
 *   [8-9]   CRC-16 of payload (uint16 BE)
 *   [10]    Hop count
 *   [11]    Max hops
 *   [12-15] Sequence number (uint32 BE)
 *
 * Pure TypeScript; no browser, Node.js, or framework imports.
 */

import { crc16, verifyCrc16 } from "./lora-crc";
import {
  LORA_FLAG_FRAGMENT,
  LORA_FLAG_LAST_FRAGMENT,
  LORA_HEADER_SIZE,
  LORA_MAGIC_1,
  LORA_MAGIC_2,
  LORA_PROTOCOL_VERSION,
  type LoRaPacket,
} from "./lora-types";

export class LoRaPacketCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoRaPacketCodecError";
  }
}

/**
 * Encode a LoRaPacket into raw bytes.
 *
 * @param packet        The packet to encode.
 * @param maxPacketSize Maximum allowed total packet size (header + payload).
 *                      Defaults to 238 bytes (222 payload + 16 header).
 */
export function encodeLoRaPacket(
  packet: LoRaPacket,
  maxPacketSize = 238,
): Uint8Array {
  const totalSize = LORA_HEADER_SIZE + packet.payload.length;

  if (totalSize > maxPacketSize) {
    throw new LoRaPacketCodecError(
      `Encoded packet size (${totalSize}) exceeds maximum allowed (${maxPacketSize})`,
    );
  }
  if (packet.payload.length > 65535) {
    throw new LoRaPacketCodecError("Payload length exceeds uint16 maximum (65535)");
  }
  if (packet.fragmentIndex > 255) {
    throw new LoRaPacketCodecError("Fragment index exceeds uint8 maximum (255)");
  }
  if (packet.totalFragments < 1 || packet.totalFragments > 255) {
    throw new LoRaPacketCodecError(
      "Total fragment count must be between 1 and 255",
    );
  }
  if (packet.fragmentIndex >= packet.totalFragments) {
    throw new LoRaPacketCodecError(
      `Fragment index (${packet.fragmentIndex}) must be less than total fragments (${packet.totalFragments})`,
    );
  }
  if (packet.hopCount < 0 || packet.hopCount > 255) {
    throw new LoRaPacketCodecError("Hop count must be in [0, 255]");
  }
  if (packet.maxHops < 1 || packet.maxHops > 255) {
    throw new LoRaPacketCodecError("Max hops must be in [1, 255]");
  }
  if (packet.hopCount >= packet.maxHops) {
    throw new LoRaPacketCodecError(
      `Hop limit reached: hopCount (${packet.hopCount}) >= maxHops (${packet.maxHops})`,
    );
  }

  const buffer = new Uint8Array(totalSize);
  const view = new DataView(buffer.buffer);

  buffer[0] = LORA_MAGIC_1;
  buffer[1] = LORA_MAGIC_2;
  buffer[2] = LORA_PROTOCOL_VERSION;
  buffer[3] = packet.flags & 0xff;
  buffer[4] = packet.fragmentIndex & 0xff;
  buffer[5] = packet.totalFragments & 0xff;
  view.setUint16(6, packet.payload.length, false);   // BE
  const payloadCrc = crc16(packet.payload);
  view.setUint16(8, payloadCrc, false);              // BE
  buffer[10] = packet.hopCount & 0xff;
  buffer[11] = packet.maxHops & 0xff;
  view.setUint32(12, packet.sequenceNumber >>> 0, false); // BE

  buffer.set(packet.payload, LORA_HEADER_SIZE);

  return buffer;
}

/**
 * Decode raw bytes into a LoRaPacket.
 *
 * Validates:
 *   - Minimum length (header must be present)
 *   - Magic bytes
 *   - Protocol version
 *   - Payload length field vs actual remaining bytes
 *   - CRC-16 of payload
 *   - Hop count constraints
 *   - Fragment index vs total fragments
 *
 * @param data          Raw bytes to decode.
 * @param maxPacketSize Maximum allowed total packet size for the MTU guard.
 */
export function decodeLoRaPacket(
  data: Uint8Array,
  maxPacketSize = 238,
): LoRaPacket {
  if (data.length < LORA_HEADER_SIZE) {
    throw new LoRaPacketCodecError(
      `Packet too short: ${data.length} bytes (minimum ${LORA_HEADER_SIZE})`,
    );
  }
  if (data.length > maxPacketSize) {
    throw new LoRaPacketCodecError(
      `Packet size (${data.length}) exceeds maximum allowed (${maxPacketSize})`,
    );
  }

  if (data[0] !== LORA_MAGIC_1 || data[1] !== LORA_MAGIC_2) {
    throw new LoRaPacketCodecError(
      `Invalid LoRa magic bytes: 0x${data[0].toString(16)} 0x${data[1].toString(16)}`,
    );
  }

  const version = data[2];
  if (version !== LORA_PROTOCOL_VERSION) {
    throw new LoRaPacketCodecError(
      `Unsupported LoRa protocol version: 0x${version.toString(16)}`,
    );
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const flags = data[3];
  const fragmentIndex = data[4];
  const totalFragments = data[5];
  const payloadLength = view.getUint16(6, false);
  const crc16Declared = view.getUint16(8, false);
  const hopCount = data[10];
  const maxHops = data[11];
  const sequenceNumber = view.getUint32(12, false);

  if (totalFragments < 1) {
    throw new LoRaPacketCodecError("Total fragment count must be at least 1");
  }
  if (fragmentIndex >= totalFragments) {
    throw new LoRaPacketCodecError(
      `Fragment index (${fragmentIndex}) >= total fragments (${totalFragments})`,
    );
  }

  const available = data.length - LORA_HEADER_SIZE;
  if (payloadLength > available) {
    throw new LoRaPacketCodecError(
      `Declared payload length (${payloadLength}) exceeds available bytes (${available})`,
    );
  }

  const payload = data.slice(LORA_HEADER_SIZE, LORA_HEADER_SIZE + payloadLength);

  if (!verifyCrc16(payload, crc16Declared)) {
    const actual = crc16(payload);
    throw new LoRaPacketCodecError(
      `Payload CRC-16 mismatch: declared 0x${crc16Declared.toString(16).padStart(4, "0")}, ` +
      `computed 0x${actual.toString(16).padStart(4, "0")}`,
    );
  }

  if (hopCount < 0 || hopCount > 255 || maxHops < 1 || maxHops > 255) {
    throw new LoRaPacketCodecError(
      `Invalid hop values: hopCount=${hopCount}, maxHops=${maxHops}`,
    );
  }
  if (hopCount >= maxHops) {
    throw new LoRaPacketCodecError(
      `Hop limit exceeded: hopCount (${hopCount}) >= maxHops (${maxHops})`,
    );
  }

  return {
    version,
    flags,
    fragmentIndex,
    totalFragments,
    payloadLength,
    crc16: crc16Declared,
    hopCount,
    maxHops,
    sequenceNumber,
    payload,
  };
}

/**
 * Returns true if the packet has the FRAGMENT flag set.
 */
export function isFragmented(packet: LoRaPacket): boolean {
  return (packet.flags & LORA_FLAG_FRAGMENT) !== 0;
}

/**
 * Returns true if this is the last fragment of a multi-part message.
 */
export function isLastFragment(packet: LoRaPacket): boolean {
  return (packet.flags & LORA_FLAG_LAST_FRAGMENT) !== 0;
}
