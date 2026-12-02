import { base64ToBytes, toBufferSource, webCrypto } from "./crypto-utils";
import type { EncryptedPayload } from "./encryption";
export class MessageDecryption {
  async decrypt(key: CryptoKey, payload: EncryptedPayload, associatedData?: Uint8Array): Promise<Uint8Array> {
    if (payload.algorithm !== "AES-256-GCM") throw new Error("Unsupported encryption algorithm");
    try {
      const plaintext = await webCrypto().subtle.decrypt(
        {
          name: "AES-GCM",
          iv: base64ToBytes(payload.nonce),
          additionalData: associatedData ? toBufferSource(associatedData) : undefined,
          tagLength: 128,
        },
        key, base64ToBytes(payload.ciphertext),
      );
      return new Uint8Array(plaintext);
    } catch { throw new Error("Message authentication failed or decryption key is incorrect"); }
  }
}
