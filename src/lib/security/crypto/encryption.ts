import { toBufferSource, webCrypto } from "./crypto-utils";
export interface EncryptedPayload { algorithm: "AES-256-GCM"; nonce: string; ciphertext: string; }
export class MessageEncryption {
  async encrypt(key: CryptoKey, plaintext: Uint8Array, associatedData?: Uint8Array): Promise<EncryptedPayload> {
    const nonce = webCrypto().getRandomValues(new Uint8Array(12));
    const ciphertext = await webCrypto().subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: associatedData ? toBufferSource(associatedData) : undefined, tagLength: 128 },
      key,
      toBufferSource(plaintext),
    );
    const encode = (v: Uint8Array) => btoa(Array.from(v, b => String.fromCharCode(b)).join(""));
    return { algorithm: "AES-256-GCM", nonce: encode(nonce), ciphertext: encode(new Uint8Array(ciphertext)) };
  }
}
