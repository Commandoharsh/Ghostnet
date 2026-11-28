import { webCrypto, toArrayBuffer } from "./crypto-utils";

export interface EncryptedPayload {
  algorithm: "AES-256-GCM";
  nonce: string;
  ciphertext: string;
}

export class MessageEncryption {
  async encrypt(
    key: CryptoKey,
    plaintext: Uint8Array,
    associatedData?: Uint8Array
  ): Promise<EncryptedPayload> {
    const crypto = webCrypto();

    const nonce = crypto.getRandomValues(new Uint8Array(12));

    const algorithm: AesGcmParams = {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: associatedData
        ? toArrayBuffer(associatedData)
        : undefined,
      tagLength: 128,
    };

    const ciphertext = await crypto.subtle.encrypt(
      algorithm,
      key,
      toArrayBuffer(plaintext)
    );

    const encode = (value: Uint8Array): string =>
      btoa(Array.from(value, byte => String.fromCharCode(byte)).join(""));

    return {
      algorithm: "AES-256-GCM",
      nonce: encode(nonce),
      ciphertext: encode(new Uint8Array(ciphertext)),
    };
  }
}
