import { base64ToBytes, bytesToBase64, toBufferSource, webCrypto } from "./crypto-utils";
import type { NodeIdentity, PrivateIdentityMaterial } from "../identity/identity-types";

export class KeyManager {
  async deriveSessionKey(
    privateKey: CryptoKey, remotePublicKeyBase64: string, salt: Uint8Array, context: string,
  ): Promise<CryptoKey> {
    const subtle = webCrypto().subtle;
    const remote = await subtle.importKey("raw", base64ToBytes(remotePublicKeyBase64), "X25519", false, []);
    const shared = await subtle.deriveBits({ name: "X25519", public: remote }, privateKey, 256);
    const material = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    return subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: toBufferSource(salt), info: new TextEncoder().encode(`GhostNet:${context}`) },
      material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
    );
  }

  async exportPrivateKeys(material: PrivateIdentityMaterial): Promise<{ signingPkcs8: string; exchangePkcs8: string }> {
    const subtle = webCrypto().subtle;
    const [signing, exchange] = await Promise.all([
      subtle.exportKey("pkcs8", material.signingPrivateKey),
      subtle.exportKey("pkcs8", material.exchangePrivateKey),
    ]);
    return { signingPkcs8: bytesToBase64(new Uint8Array(signing)), exchangePkcs8: bytesToBase64(new Uint8Array(exchange)) };
  }

  async importPrivateKeys(identity: NodeIdentity, encoded: { signingPkcs8: string; exchangePkcs8: string }): Promise<PrivateIdentityMaterial> {
    const subtle = webCrypto().subtle;
    const [signingPrivateKey, exchangePrivateKey] = await Promise.all([
      subtle.importKey("pkcs8", base64ToBytes(encoded.signingPkcs8), "Ed25519", false, ["sign"]),
      subtle.importKey("pkcs8", base64ToBytes(encoded.exchangePkcs8), "X25519", false, ["deriveBits"]),
    ]);
    void identity;
    return { signingPrivateKey, exchangePrivateKey };
  }
}
