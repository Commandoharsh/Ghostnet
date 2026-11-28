import { utf8 } from "../crypto/crypto-utils";
import { MessageEncryption } from "../crypto/encryption";
import { MessageDecryption } from "../crypto/decryption";
import { MessageAuthenticator, type AuthenticatedMessage } from "./message-authenticator";
import { ReplayProtection } from "../replay/replay-protection";
import { NodeTrustManager } from "../trust/node-trust-manager";
import type { GeneratedIdentity, NodeIdentity } from "../identity/identity-types";

export interface SecureEnvelope extends AuthenticatedMessage {
  encryption: "AES-256-GCM";
  nonce: string;
}
export interface SealMessageInput {
  messageId: string;
  destinationNodeId: string;
  sequence: number;
  plaintext: Uint8Array;
  sessionKey: CryptoKey;
}
export class SecureMessageService {
  constructor(
    private readonly authenticator = new MessageAuthenticator(),
    private readonly encryption = new MessageEncryption(),
    private readonly decryption = new MessageDecryption(),
    private readonly replay = new ReplayProtection(),
    private readonly trust = new NodeTrustManager(),
  ) {}
  trustPeer(identity: NodeIdentity): void { this.trust.add(identity, "trusted"); }
  async seal(local: GeneratedIdentity, input: SealMessageInput): Promise<SecureEnvelope> {
    const createdAt = Date.now();
    const associated = utf8(JSON.stringify([input.messageId, local.publicIdentity.nodeId, input.destinationNodeId, input.sequence, createdAt]));
    const encrypted = await this.encryption.encrypt(input.sessionKey, input.plaintext, associated);
    const payload = JSON.stringify(encrypted);
    const signed = await this.authenticator.sign({
      messageId: input.messageId, sourceNodeId: local.publicIdentity.nodeId,
      destinationNodeId: input.destinationNodeId, sequence: input.sequence,
      createdAt, payload,
    }, local.privateMaterial.signingPrivateKey);
    return { ...signed, encryption: "AES-256-GCM", nonce: encrypted.nonce };
  }
  async open(envelope: SecureEnvelope, sender: NodeIdentity, sessionKey: CryptoKey): Promise<Uint8Array> {
    if (!this.trust.canAccept(sender.nodeId)) throw new Error("Sender is blocked or not trusted");
    if (!(await this.authenticator.verify(envelope, sender))) throw new Error("Message signature is invalid");
    if (!this.replay.accept(sender.nodeId, envelope.sequence)) throw new Error("Replay or invalid sequence detected");
    if (envelope.encryption !== "AES-256-GCM") throw new Error("Unsupported message encryption");
    const encrypted = JSON.parse(envelope.payload) as { algorithm: "AES-256-GCM"; nonce: string; ciphertext: string };
    if (encrypted.nonce !== envelope.nonce) throw new Error("Envelope nonce mismatch");
    const associated = utf8(JSON.stringify([envelope.messageId, envelope.sourceNodeId, envelope.destinationNodeId, envelope.sequence, envelope.createdAt]));
    return this.decryption.decrypt(sessionKey, encrypted, associated);
  }
}
