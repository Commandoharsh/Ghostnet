/**
 * Phase 6 — CRC-16/CCITT
 *
 * Standard CRC-16 with the CCITT polynomial (0x1021), initial value 0xFFFF.
 * This is the variant used by most LoRa implementations for payload integrity.
 *
 * Pure TypeScript; no imports.
 */

const CRC16_POLY = 0x1021;
const CRC16_INIT = 0xffff;

/**
 * Compute CRC-16/CCITT (also known as CRC-16-IBM-SDLC, X.25) over a byte array.
 * Returns a value in [0, 65535].
 */
export function crc16(data: Uint8Array): number {
  let crc = CRC16_INIT;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 8;
    for (let j = 0; j < 8; j++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ CRC16_POLY) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

/**
 * Verify that the CRC-16 of data matches expectedCrc.
 */
export function verifyCrc16(data: Uint8Array, expectedCrc: number): boolean {
  return crc16(data) === (expectedCrc & 0xffff);
}
