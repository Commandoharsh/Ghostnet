export function webCrypto(): Crypto {
  const api = globalThis.crypto;
  if (!api?.subtle || !api.getRandomValues) {
    throw new Error("Web Crypto is unavailable. Use HTTPS or a supported secure runtime.");
  }
  return api;
}
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}
export function utf8(value: string): Uint8Array { return new TextEncoder().encode(value); }
export function fromUtf8(value: BufferSource): string { return new TextDecoder().decode(value); }
export function randomId(bytes = 16): string {
  const data = new Uint8Array(bytes);
  webCrypto().getRandomValues(data);
  return Array.from(data, b => b.toString(16).padStart(2, "0")).join("");
}
export async function sha256(data: BufferSource): Promise<Uint8Array> {
  return new Uint8Array(await webCrypto().subtle.digest("SHA-256", data));
}

/**
 * Creates a standalone ArrayBuffer copy.
 * Prevents SharedArrayBuffer / ArrayBufferLike typing conflicts
 * when passing Uint8Array values to Web Crypto.
 */
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}
