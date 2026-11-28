import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { IdentityManager } from "../../src/lib/security/identity/identity-manager";
import { SecureHandshake } from "../../src/lib/security/authentication/secure-handshake";
import { MessageEncryption } from "../../src/lib/security/crypto/encryption";
import { MessageDecryption } from "../../src/lib/security/crypto/decryption";
import { ReplayProtection } from "../../src/lib/security/replay/replay-protection";
import { NodeTrustManager } from "../../src/lib/security/trust/node-trust-manager";
import { SecureMessageService } from "../../src/lib/security/authentication/secure-message-service";

if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: webcrypto });

test("Phase 8: identities have distinct node IDs and public keys", async () => {
  const manager = new IdentityManager();
  const a = await manager.create();
  const b = await manager.create();
  assert.notEqual(a.publicIdentity.nodeId, b.publicIdentity.nodeId);
  assert.notEqual(a.publicIdentity.signingPublicKey, b.publicIdentity.signingPublicKey);
});

test("Phase 8: signed X25519 handshake derives matching AES session keys", async () => {
  const manager = new IdentityManager();
  const a = await manager.create();
  const b = await manager.create();
  const handshake = new SecureHandshake();
  const offerA = await handshake.createOffer(a);
  const offerB = await handshake.createOffer(b);
  assert.equal(await handshake.verifyOffer(offerA), true);
  const [keyA, keyB] = await Promise.all([
    handshake.deriveSessionKey(a, offerB),
    handshake.deriveSessionKey(b, offerA),
  ]);
  const cipher = new MessageEncryption();
  const decipher = new MessageDecryption();
  const encrypted = await cipher.encrypt(keyA, new TextEncoder().encode("ghostnet secure"));
  const plain = await decipher.decrypt(keyB, encrypted);
  assert.equal(new TextDecoder().decode(plain), "ghostnet secure");
  const tampered = { ...encrypted, ciphertext: encrypted.ciphertext.slice(0, -2) + "AA" };
  await assert.rejects(() => decipher.decrypt(keyB, tampered));
});

test("Phase 8: replay protection rejects duplicates and unreasonable jumps", () => {
  const replay = new ReplayProtection({ maxSequenceGap: 100 });
  assert.equal(replay.accept("GN-A", 10), true);
  assert.equal(replay.accept("GN-A", 10), false);
  assert.equal(replay.accept("GN-A", 11), true);
  assert.equal(replay.accept("GN-A", 500), false);
  assert.equal(replay.accept("GN-B", 10), true);
});

test("Phase 8: trust manager blocks untrusted traffic only when explicitly blocked", async () => {
  const identity = await new IdentityManager().create();
  const trust = new NodeTrustManager();
  trust.add(identity.publicIdentity);
  assert.equal(trust.canAccept(identity.publicIdentity.nodeId), true);
  trust.setLevel(identity.publicIdentity.nodeId, "blocked");
  assert.equal(trust.canAccept(identity.publicIdentity.nodeId), false);
});


test("Phase 8: secure message pipeline authenticates, encrypts and rejects replay", async () => {
  const manager = new IdentityManager();
  const alice = await manager.create();
  const bob = await manager.create();
  const handshake = new SecureHandshake();
  const [offerAlice, offerBob] = await Promise.all([
    handshake.createOffer(alice), handshake.createOffer(bob),
  ]);
  const [aliceKey, bobKey] = await Promise.all([
    handshake.deriveSessionKey(alice, offerBob),
    handshake.deriveSessionKey(bob, offerAlice),
  ]);
  const service = new SecureMessageService();
  service.trustPeer(alice.publicIdentity);
  const envelope = await service.seal(alice, {
    messageId: "msg-phase8-1", destinationNodeId: bob.publicIdentity.nodeId,
    sequence: 1, plaintext: new TextEncoder().encode("encrypted mesh payload"), sessionKey: aliceKey,
  });
  const opened = await service.open(envelope, alice.publicIdentity, bobKey);
  assert.equal(new TextDecoder().decode(opened), "encrypted mesh payload");
  await assert.rejects(() => service.open(envelope, alice.publicIdentity, bobKey), /Replay/);
});
