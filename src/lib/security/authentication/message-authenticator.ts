import { bytesToBase64, utf8 } from "../crypto/crypto-utils";
import { MessageSignatures } from "../crypto/signatures";
import type { NodeIdentity } from "../identity/identity-types";

export interface AuthenticatedMessage {
  messageId: string; sourceNodeId: string; destinationNodeId: string;
  sequence: number; createdAt: number; payload: string; signature: string;
}
export class MessageAuthenticator {
  constructor(private readonly signatures = new MessageSignatures()) {}
  async sign(input: Omit<AuthenticatedMessage, "signature">, privateKey: CryptoKey): Promise<AuthenticatedMessage> {
    const signature = await this.signatures.sign(privateKey, utf8(this.canonical(input)));
    return { ...input, signature: bytesToBase64(new Uint8Array(signature)) };
  }
  async verify(message: AuthenticatedMessage, identity: NodeIdentity): Promise<boolean> {
    if (message.sourceNodeId !== identity.nodeId || !Number.isSafeInteger(message.sequence) || message.sequence < 0) return false;
    const key = await this.signatures.importPublicKey(identity.signingPublicKey);
    return this.signatures.verify(key, utf8(this.canonical({
      messageId: message.messageId, sourceNodeId: message.sourceNodeId,
      destinationNodeId: message.destinationNodeId, sequence: message.sequence,
      createdAt: message.createdAt, payload: message.payload,
    })), Uint8Array.from(atob(message.signature), c => c.charCodeAt(0)));
  }
  private canonical(m: Omit<AuthenticatedMessage, "signature">): string {
    return JSON.stringify([m.messageId,m.sourceNodeId,m.destinationNodeId,m.sequence,m.createdAt,m.payload]);
  }
}
