import { toBufferSource, webCrypto } from "./crypto-utils";
export class MessageSignatures {
  sign(privateKey: CryptoKey, data: Uint8Array): Promise<ArrayBuffer> {
    return webCrypto().subtle.sign("Ed25519", privateKey, toBufferSource(data));
  }
  verify(publicKey: CryptoKey, data: Uint8Array, signature: BufferSource): Promise<boolean> {
    return webCrypto().subtle.verify("Ed25519", publicKey, signature, toBufferSource(data));
  }
  importPublicKey(rawBase64: string): Promise<CryptoKey> {
    const raw = Uint8Array.from(atob(rawBase64), c => c.charCodeAt(0));
    return webCrypto().subtle.importKey("raw", raw, "Ed25519", false, ["verify"]);
  }
}
