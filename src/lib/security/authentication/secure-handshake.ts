import { bytesToBase64, randomId, utf8 } from "../crypto/crypto-utils";
import { KeyManager } from "../crypto/key-manager";
import { MessageSignatures } from "../crypto/signatures";
import type { GeneratedIdentity, NodeIdentity } from "../identity/identity-types";

export interface HandshakeOffer {
  protocol: "GHOSTNET-HANDSHAKE-1"; node: NodeIdentity; nonce: string; signature: string;
}
export class SecureHandshake {
  constructor(private readonly keys = new KeyManager(), private readonly signatures = new MessageSignatures()) {}
  async createOffer(identity: GeneratedIdentity): Promise<HandshakeOffer> {
    const nonce = randomId(24);
    const transcript = this.transcript(identity.publicIdentity, nonce);
    const signature = await this.signatures.sign(identity.privateMaterial.signingPrivateKey, utf8(transcript));
    return { protocol: "GHOSTNET-HANDSHAKE-1", node: identity.publicIdentity, nonce, signature: bytesToBase64(new Uint8Array(signature)) };
  }
  async verifyOffer(offer: HandshakeOffer): Promise<boolean> {
    if (offer.protocol !== "GHOSTNET-HANDSHAKE-1") return false;
    const key = await this.signatures.importPublicKey(offer.node.signingPublicKey);
    return this.signatures.verify(key, utf8(this.transcript(offer.node, offer.nonce)), Uint8Array.from(atob(offer.signature), c => c.charCodeAt(0)));
  }
  async deriveSessionKey(local: GeneratedIdentity, remote: HandshakeOffer): Promise<CryptoKey> {
    if (!(await this.verifyOffer(remote))) throw new Error("Peer handshake signature is invalid");
    if (local.publicIdentity.nodeId === remote.node.nodeId) throw new Error("Cannot establish a session with the same identity");
    const salt = utf8([local.publicIdentity.nodeId, remote.node.nodeId].sort().join(":"));
    const context = [local.publicIdentity.nodeId, remote.node.nodeId].sort().join(":");
    return this.keys.deriveSessionKey(local.privateMaterial.exchangePrivateKey, remote.node.exchangePublicKey, salt, context);
  }
  private transcript(node: NodeIdentity, nonce: string): string {
    return JSON.stringify([ "GHOSTNET-HANDSHAKE-1", node.nodeId, node.signingPublicKey, node.exchangePublicKey, nonce ]);
  }
}
