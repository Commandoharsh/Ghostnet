import {
  base64ToBytes,
  webCrypto,
  toArrayBuffer,
} from "./crypto-utils";

import type { EncryptedPayload } from "./encryption";
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

export class MessageDecryption {
  async decrypt(
    key: CryptoKey,
    payload: EncryptedPayload,
    associatedData?: Uint8Array
  ): Promise<Uint8Array> {
    if (payload.algorithm !== "AES-256-GCM") {
      throw new Error("Unsupported encryption algorithm");
    }

    try {
      const crypto = webCrypto();

      const nonce = base64ToBytes(payload.nonce);
      const ciphertext = base64ToBytes(payload.ciphertext);

      const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(base64ToBytes(payload.nonce)),
        additionalData: associatedData
          ? toArrayBuffer(associatedData)
          : undefined,
        tagLength: 128
      },
        key,
        toArrayBuffer(ciphertext)
      );

      return new Uint8Array(plaintext);
    } catch {
      throw new Error(
        "Message authentication failed or decryption key is incorrect"
      );
    }
  }
}
