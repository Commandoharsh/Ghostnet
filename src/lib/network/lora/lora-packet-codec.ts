/**
 * Phase 6 â€” LoRa Packet Codec
 *
 * Binary packet format:
 * 16-byte header followed by payload.
 */

import { crc16, verifyCrc16 } from "./lora-crc";

import {
  LORA_FLAG_FRAGMENT,
  LORA_FLAG_LAST_FRAGMENT,
  LORA_FLAG_ACK_REQUEST,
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

const ALLOWED_FLAGS =
  LORA_FLAG_FRAGMENT |
  LORA_FLAG_LAST_FRAGMENT |
  LORA_FLAG_ACK_REQUEST;

function validateInteger(
  value: number,
  name: string,
  min: number,
  max: number,
): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new LoRaPacketCodecError(
      `${name} must be an integer between ${min} and ${max}`,
    );
  }
}

function validateMaximumPacketSize(size: number): void {
  if (
    !Number.isInteger(size) ||
    size < LORA_HEADER_SIZE ||
    size > LORA_HEADER_SIZE + 65535
  ) {
    throw new LoRaPacketCodecError(
      `Invalid maximum packet size: ${size}`,
    );
  }
}

function validateFragmentFlags(
  flags: number,
  fragmentIndex: number,
  totalFragments: number,
): void {
  const fragmented = (flags & LORA_FLAG_FRAGMENT) !== 0;
  const lastFragment = (flags & LORA_FLAG_LAST_FRAGMENT) !== 0;

  if (totalFragments > 1 && !fragmented) {
    throw new LoRaPacketCodecError(
      "Fragment flag required when total fragments is greater than 1",
    );
  }

  if (totalFragments === 1 && fragmented) {
    throw new LoRaPacketCodecError(
      "Fragment flag cannot be set for an unfragmented packet",
    );
  }

  if (lastFragment && !fragmented) {
    throw new LoRaPacketCodecError(
      "Last fragment flag requires fragment flag",
    );
  }

  if (lastFragment && fragmentIndex !== totalFragments - 1) {
    throw new LoRaPacketCodecError(
      "Last fragment flag requires the final fragment index",
    );
  }

  if (
    fragmented &&
    fragmentIndex === totalFragments - 1 &&
    !lastFragment
  ) {
    throw new LoRaPacketCodecError(
      "Final fragment must have the last fragment flag",
    );
  }
}

export function encodeLoRaPacket(
  packet: LoRaPacket,
  maxPacketSize = 238,
): Uint8Array {
  validateMaximumPacketSize(maxPacketSize);

  if (packet.version !== LORA_PROTOCOL_VERSION) {
    throw new LoRaPacketCodecError(
      `Unsupported protocol version: ${packet.version}`,
    );
  }

  if (!(packet.payload instanceof Uint8Array)) {
    throw new LoRaPacketCodecError(
      "Payload must be a Uint8Array",
    );
  }

  const payloadLength = packet.payload.length;
  const totalSize = LORA_HEADER_SIZE + payloadLength;

  if (totalSize > maxPacketSize) {
    throw new LoRaPacketCodecError(
      `Encoded packet size (${totalSize}) exceeds maximum packet size (${maxPacketSize})`,
    );
  }

  validateInteger(packet.flags, "Flags", 0, 255);

  if ((packet.flags & ~ALLOWED_FLAGS) !== 0) {
    throw new LoRaPacketCodecError(
      `Unknown flag bits: 0x${packet.flags.toString(16)}`,
    );
  }

  validateInteger(packet.fragmentIndex, "Fragment index", 0, 255);
  validateInteger(packet.totalFragments, "Total fragments", 1, 255);

  if (packet.fragmentIndex >= packet.totalFragments) {
    throw new LoRaPacketCodecError(
      `Fragment index (${packet.fragmentIndex}) must be less than total fragments (${packet.totalFragments})`,
    );
  }

  validateFragmentFlags(
    packet.flags,
    packet.fragmentIndex,
    packet.totalFragments,
  );

  if (packet.payloadLength !== payloadLength) {
    throw new LoRaPacketCodecError(
      `Payload length metadata (${packet.payloadLength}) does not match actual payload length (${payloadLength})`,
    );
  }

  validateInteger(payloadLength, "Payload length", 0, 65535);

  validateInteger(packet.hopCount, "Hop count", 0, 255);
  validateInteger(packet.maxHops, "Max hops", 1, 255);

  if (packet.hopCount >= packet.maxHops) {
    throw new LoRaPacketCodecError(
      `Hop limit reached: hopCount (${packet.hopCount}) >= maxHops (${packet.maxHops})`,
    );
  }

  validateInteger(
    packet.sequenceNumber,
    "Sequence number",
    0,
    0xffffffff,
  );

  const buffer = new Uint8Array(totalSize);
  const view = new DataView(buffer.buffer);

  buffer[0] = LORA_MAGIC_1;
  buffer[1] = LORA_MAGIC_2;
  buffer[2] = LORA_PROTOCOL_VERSION;
  buffer[3] = packet.flags;
  buffer[4] = packet.fragmentIndex;
  buffer[5] = packet.totalFragments;

  view.setUint16(6, payloadLength, false);
  view.setUint16(8, crc16(packet.payload), false);

  buffer[10] = packet.hopCount;
  buffer[11] = packet.maxHops;

  view.setUint32(12, packet.sequenceNumber, false);

  buffer.set(packet.payload, LORA_HEADER_SIZE);

  return buffer;
}

export function decodeLoRaPacket(
  data: Uint8Array,
  maxPacketSize = 238,
): LoRaPacket {
  validateMaximumPacketSize(maxPacketSize);

  if (!(data instanceof Uint8Array)) {
    throw new LoRaPacketCodecError(
      "Packet data must be a Uint8Array",
    );
  }

  if (data.length < LORA_HEADER_SIZE) {
    throw new LoRaPacketCodecError(
      `Packet too short: ${data.length} bytes`,
    );
  }

  if (data.length > maxPacketSize) {
    throw new LoRaPacketCodecError(
      `Packet size (${data.length}) exceeds maximum packet size (${maxPacketSize})`,
    );
  }

  if (data[0] !== LORA_MAGIC_1 || data[1] !== LORA_MAGIC_2) {
    throw new LoRaPacketCodecError("Invalid LoRa magic bytes");
  }

  const version = data[2];

  if (version !== LORA_PROTOCOL_VERSION) {
    throw new LoRaPacketCodecError(
      `Unsupported protocol version: ${version}`,
    );
  }

  const view = new DataView(
    data.buffer,
    data.byteOffset,
    data.byteLength,
  );

  const flags = data[3];
  const fragmentIndex = data[4];
  const totalFragments = data[5];

  const payloadLength = view.getUint16(6, false);
  const declaredCrc = view.getUint16(8, false);

  const hopCount = data[10];
  const maxHops = data[11];

  const sequenceNumber = view.getUint32(12, false);

  if ((flags & ~ALLOWED_FLAGS) !== 0) {
    throw new LoRaPacketCodecError(
      `Unknown flag bits: 0x${flags.toString(16)}`,
    );
  }

  if (totalFragments < 1) {
    throw new LoRaPacketCodecError(
      "Total fragment count must be at least 1",
    );
  }

  if (fragmentIndex >= totalFragments) {
    throw new LoRaPacketCodecError(
      "Fragment index must be less than total fragments",
    );
  }

  validateFragmentFlags(flags, fragmentIndex, totalFragments);

  const availablePayloadLength = data.length - LORA_HEADER_SIZE;

  if (payloadLength !== availablePayloadLength) {
    throw new LoRaPacketCodecError(
      `payload length mismatch: declared ${payloadLength} bytes, actual ${availablePayloadLength} bytes`,
    );
  }

  if (hopCount >= maxHops || maxHops < 1) {
    throw new LoRaPacketCodecError(
      `Invalid hop limit: hopCount=${hopCount}, maxHops=${maxHops}`,
    );
  }

  const payload = data.slice(
    LORA_HEADER_SIZE,
    LORA_HEADER_SIZE + payloadLength,
  );

  if (!verifyCrc16(payload, declaredCrc)) {
    throw new LoRaPacketCodecError(
      `Payload CRC-16 mismatch: declared ${declaredCrc}, computed ${crc16(payload)}`,
    );
  }

  return {
    version,
    flags,
    fragmentIndex,
    totalFragments,
    payloadLength,
    crc16: declaredCrc,
    hopCount,
    maxHops,
    sequenceNumber,
    payload,
  };
}

export function isFragmented(packet: LoRaPacket): boolean {
  return (packet.flags & LORA_FLAG_FRAGMENT) !== 0;
}

export function isLastFragment(packet: LoRaPacket): boolean {
  return (packet.flags & LORA_FLAG_LAST_FRAGMENT) !== 0;
}
