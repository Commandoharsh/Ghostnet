/**
 * Phase 9 — Message Synchronization Tests
 *
 * Tests the MessageSyncEngine three-way handshake:
 *   - SyncRequest generation
 *   - SyncOffer generation on receipt of SyncRequest
 *   - SyncAck generation and missing ID extraction
 *   - Duplicate sync session prevention
 *   - Bounded manifest size
 */

import test from "node:test";
import assert from "node:assert/strict";

import { MessageSyncEngine } from "../../src/lib/network/message-sync";
import { InMemoryMessageStore } from "../../src/lib/network/message-store";
import { decodeTransportPayload } from "../../src/lib/network/codec";

function makeStore(): InMemoryMessageStore {
  return new InMemoryMessageStore();
}

async function populateStore(store: InMemoryMessageStore, ids: string[]): Promise<void> {
  for (const id of ids) {
    await store.put(id, new Uint8Array([1, 2, 3]), new Date().toISOString());
  }
}

// ---------------------------------------------------------------------------
// buildSyncRequest
// ---------------------------------------------------------------------------

test("sync: buildSyncRequest produces a valid TransportMessage", async () => {
  const store = makeStore();
  const engine = new MessageSyncEngine({ nodeId: "GN-A", store });

  const msg = await engine.buildSyncRequest("GN-B");
  assert.ok(msg, "Should produce a sync request message");
  assert.equal(msg!.sourceNodeId, "GN-A");
  assert.equal(msg!.destinationNodeId, "GN-B");

  const payload = decodeTransportPayload(msg!.payload) as { type: string };
  assert.equal(payload.type, "GN_SYNC_REQUEST_V1");
});

test("sync: buildSyncRequest returns null for self", async () => {
  const store = makeStore();
  const engine = new MessageSyncEngine({ nodeId: "GN-A", store });
  const msg = await engine.buildSyncRequest("GN-A");
  assert.equal(msg, null);
});

test("sync: buildSyncRequest returns null if already syncing with peer", async () => {
  const store = makeStore();
  const engine = new MessageSyncEngine({ nodeId: "GN-A", store });
  await engine.buildSyncRequest("GN-B");
  const second = await engine.buildSyncRequest("GN-B");
  assert.equal(second, null, "Should not start a second sync while one is in flight");
});

// ---------------------------------------------------------------------------
// handleInbound — SyncRequest
// ---------------------------------------------------------------------------

test("sync: handleInbound(SyncRequest) produces a SyncOffer reply", async () => {
  const storeA = makeStore();
  const storeB = makeStore();

  // B has messages A doesn't know about.
  await populateStore(storeB, ["msg-1", "msg-2", "msg-3"]);

  const engineA = new MessageSyncEngine({ nodeId: "GN-A", store: storeA });
  const engineB = new MessageSyncEngine({
    nodeId: "GN-B",
    store: storeB,
    listStoredIds: () => storeB.listIds(),
  });

  // A builds a sync request.
  const request = await engineA.buildSyncRequest("GN-B");
  assert.ok(request);

  // B receives the request.
  const result = await engineB.handleInbound(request!);
  assert.equal(result.type, "offer");
  if (result.type !== "offer") throw new Error("Expected offer");

  const offerPayload = decodeTransportPayload(result.reply.payload) as {
    type: string;
    missingIds: string[];
  };
  assert.equal(offerPayload.type, "GN_SYNC_OFFER_V1");
  assert.deepEqual(new Set(offerPayload.missingIds), new Set(["msg-1", "msg-2", "msg-3"]));
});

// ---------------------------------------------------------------------------
// handleInbound — SyncOffer
// ---------------------------------------------------------------------------

test("sync: handleInbound(SyncOffer) produces SyncAck with IDs to fetch", async () => {
  const storeA = makeStore();
  const storeB = makeStore();

  // A already has msg-1; B offers msg-1 and msg-2.
  await populateStore(storeA, ["msg-1"]);
  await populateStore(storeB, ["msg-1", "msg-2"]);

  const engineA = new MessageSyncEngine({
    nodeId: "GN-A",
    store: storeA,
    listStoredIds: () => storeA.listIds(),
  });
  const engineB = new MessageSyncEngine({
    nodeId: "GN-B",
    store: storeB,
    listStoredIds: () => storeB.listIds(),
  });

  const request = await engineA.buildSyncRequest("GN-B");
  const offerResult = await engineB.handleInbound(request!);
  assert.equal(offerResult.type, "offer");

  // A receives the offer.
  if (offerResult.type !== "offer") throw new Error("Expected offer");
  const ackResult = await engineA.handleInbound(offerResult.reply);
  assert.equal(ackResult.type, "ack");
  if (ackResult.type !== "ack") throw new Error("Expected ack");

  // A should only request msg-2 (not msg-1 which it already has in storeA).
  assert.deepEqual(ackResult.requestedIds, ["msg-2"]);
});

// ---------------------------------------------------------------------------
// recordSeen and manifest tracking
// ---------------------------------------------------------------------------

test("sync: recordSeen populates local manifest, offer reflects them", async () => {
  const storeA = makeStore();
  const storeB = makeStore();

  const engineA = new MessageSyncEngine({ nodeId: "GN-A", store: storeA });
  const engineB = new MessageSyncEngine({ nodeId: "GN-B", store: storeB });

  // A has seen some messages.
  engineA.recordSeen("known-1");
  engineA.recordSeen("known-2");

  const request = await engineA.buildSyncRequest("GN-B");
  const payload = decodeTransportPayload(request!.payload) as { knownIds: string[] };
  assert.ok(payload.knownIds.includes("known-1"));
  assert.ok(payload.knownIds.includes("known-2"));
});

test("sync: manifest is bounded by maxManifestSize", async () => {
  const store = makeStore();
  const engine = new MessageSyncEngine({ nodeId: "GN-A", store, maxManifestSize: 5 });

  for (let i = 0; i < 10; i++) {
    engine.recordSeen(`msg-manifest-${i}`);
  }

  const request = await engine.buildSyncRequest("GN-B");
  const payload = decodeTransportPayload(request!.payload) as { knownIds: string[] };
  assert.ok(payload.knownIds.length <= 5, "Manifest must not exceed maxManifestSize");
});

// ---------------------------------------------------------------------------
// Non-sync messages
// ---------------------------------------------------------------------------

test("sync: handleInbound returns {type:'none'} for non-sync messages", async () => {
  const store = makeStore();
  const engine = new MessageSyncEngine({ nodeId: "GN-A", store });

  const nonSyncMsg = {
    messageId: "plain-001",
    sourceNodeId: "GN-B",
    destinationNodeId: "GN-A",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    hopCount: 0,
    maxHops: 8,
    payload: new Uint8Array([1, 2, 3]),
  };

  const result = await engine.handleInbound(nonSyncMsg);
  assert.equal(result.type, "none");
});

// ---------------------------------------------------------------------------
// cancelSync
// ---------------------------------------------------------------------------

test("sync: cancelSync allows a new sync session with the same peer", async () => {
  const store = makeStore();
  const engine = new MessageSyncEngine({ nodeId: "GN-A", store });

  await engine.buildSyncRequest("GN-B");
  assert.equal(engine.isSyncingWith("GN-B"), true);

  engine.cancelSync("GN-B");
  assert.equal(engine.isSyncingWith("GN-B"), false);

  const msg = await engine.buildSyncRequest("GN-B");
  assert.ok(msg, "Should be able to initiate a new sync after cancellation");
});
