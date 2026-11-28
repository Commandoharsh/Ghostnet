import { webCrypto, toArrayBuffer, base64ToBytes } from "./crypto-utils";

export class MessageSignatures {
  sign(
    privateKey: CryptoKey,
    data: Uint8Array
  ): Promise<ArrayBuffer> {
    return webCrypto().subtle.sign(
      "Ed25519",
      privateKey,
      toArrayBuffer(data)
    );
  }

  verify(
    publicKey: CryptoKey,
    data: Uint8Array,
    signature: Uint8Array
  ): Promise<boolean> {
    return webCrypto().subtle.verify(
      "Ed25519",
      publicKey,
      toArrayBuffer(signature),
      toArrayBuffer(data)
    );
  }

  importPublicKey(rawBase64: string): Promise<CryptoKey> {
    const raw = base64ToBytes(rawBase64);

    return webCrypto().subtle.importKey(
      "raw",
      toArrayBuffer(raw),
      "Ed25519",
      false,
      ["verify"]
    );
  }
}
