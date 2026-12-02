import { bytesToBase64, randomId } from "../crypto/crypto-utils";
import type { GeneratedIdentity, NodeIdentity } from "./identity-types";

export class IdentityManager {
  async create(label = "GhostNet node"): Promise<GeneratedIdentity> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error("Web Crypto is required to create a node identity.");
    const signing = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const exchange = await subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]) as CryptoKeyPair;
    const [signingPublic, exchangePublic] = await Promise.all([
      subtle.exportKey("raw", signing.publicKey),
      subtle.exportKey("raw", exchange.publicKey),
    ]);
    const publicIdentity: NodeIdentity = {
      nodeId: `GN-${randomId(6).toUpperCase()}`,
      signingPublicKey: bytesToBase64(new Uint8Array(signingPublic)),
      exchangePublicKey: bytesToBase64(new Uint8Array(exchangePublic)),
      createdAt: new Date().toISOString(),
    };
    void label; // Labels belong in the UI/profile layer, not in cryptographic identity.
    return {
      publicIdentity,
      privateMaterial: { signingPrivateKey: signing.privateKey, exchangePrivateKey: exchange.privateKey },
    };
  }

  async importPublicIdentity(value: unknown): Promise<NodeIdentity> {
    if (!value || typeof value !== "object") throw new TypeError("Invalid identity document");
    const candidate = value as Partial<NodeIdentity>;
    if (typeof candidate.nodeId !== "string" || !/^GN-[A-F0-9]{12}$/.test(candidate.nodeId) ||
        typeof candidate.signingPublicKey !== "string" || typeof candidate.exchangePublicKey !== "string" ||
        typeof candidate.createdAt !== "string") throw new TypeError("Identity document has an invalid shape");
    const subtle = globalThis.crypto.subtle;
    await subtle.importKey("raw", Uint8Array.from(atob(candidate.signingPublicKey), c => c.charCodeAt(0)), "Ed25519", false, ["verify"]);
    await subtle.importKey("raw", Uint8Array.from(atob(candidate.exchangePublicKey), c => c.charCodeAt(0)), "X25519", false, []);
    return candidate as NodeIdentity;
  }
}
