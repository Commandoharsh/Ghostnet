/**
 * Phase 9 — Store-and-Forward Tests
 *
 * Tests the StoreAndForwardEngine and InMemorySAFQueue:
 *   - Offline message storage
 *   - TTL/expiry enforcement
 *   - Flush on peer availability
 *   - Duplicate forwarding prevention
 *   - Queue capacity bounds
 *   - Multi-destination flush
 */

import test from "node:test";
import assert from "node:assert/strict";

import { StoreAndForwardEngine, InMemorySAFQueue } from "../../src/lib/network/store-and-forward";
import type { TransportMessage } from "../../src/lib/network/types";
import { encodeTransportPayload } from "../../src/lib/network/codec";

function makeMsg(id: string, dest: string, ttlMs = 60_000): TransportMessage {
  const now = Date.now();
  return {
    messageId: id,
    sourceNodeId: "GN-TEST-SRC",
    destinationNodeId: dest,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    hopCount: 0,
    maxHops: 8,
    payload: encodeTransportPayload({ body: id }),
  };
}

const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

test("saf: store accepts a valid message for an unreachable destination", async () => {
  const engine = new StoreAndForwardEngine();
  const msg = makeMsg("saf-001", "GN-DEST-1");
  const stored = await engine.store(msg);
  assert.equal(stored, true);
  assert.equal(await engine.hasPending(msg.messageId), true);
  assert.equal(await engine.queueSize(), 1);
});

test("saf: store rejects an already-expired message", async () => {
  const engine = new StoreAndForwardEngine();
  const msg = makeMsg("saf-002", "GN-DEST-1", -100); // already expired
  const stored = await engine.store(msg);
  assert.equal(stored, false);
  assert.equal(await engine.queueSize(), 0);
});

test("saf: store is idempotent — same messageId stored twice counts once", async () => {
  const engine = new StoreAndForwardEngine();
  const msg = makeMsg("saf-003", "GN-DEST-1");
  await engine.store(msg);
  await engine.store(msg);
  assert.equal(await engine.queueSize(), 1);
});

// ---------------------------------------------------------------------------
// Flush
// ---------------------------------------------------------------------------

test("saf: flush delivers pending messages when destination becomes reachable", async () => {
  const engine = new StoreAndForwardEngine();
  const msg1 = makeMsg("saf-004-a", "GN-DEST-2");
  const msg2 = makeMsg("saf-004-b", "GN-DEST-2");
  await engine.store(msg1);
  await engine.store(msg2);

  const delivered: string[] = [];
  const result = await engine.flush("GN-DEST-2", async (msg) => {
    delivered.push(msg.messageId);
    return { accepted: true };
  });

  assert.equal(result.forwarded, 2);
  assert.equal(result.expired, 0);
  assert.equal(result.failed, 0);
  assert.deepEqual(new Set(delivered), new Set(["saf-004-a", "saf-004-b"]));
});

test("saf: flush skips messages destined for a different node", async () => {
  const engine = new StoreAndForwardEngine();
  await engine.store(makeMsg("saf-005-a", "GN-DEST-A"));
  await engine.store(makeMsg("saf-005-b", "GN-DEST-B"));

  const delivered: string[] = [];
  await engine.flush("GN-DEST-A", async (msg) => {
    delivered.push(msg.messageId);
    return { accepted: true };
  });

  assert.equal(delivered.length, 1);
  assert.equal(delivered[0], "saf-005-a");
  assert.equal(await engine.hasPending("saf-005-b"), true);
});

test("saf: flush respects message TTL at dispatch time", async () => {
  const engine = new StoreAndForwardEngine();
  const shortTtlMsg = makeMsg("saf-006", "GN-DEST-1", 50); // expires in 50ms
  await engine.store(shortTtlMsg);

  await wait(100); // Let it expire

  const result = await engine.flush("GN-DEST-1", async () => ({ accepted: true }));
  assert.equal(result.forwarded, 0);
  assert.equal(result.expired, 1);
});

test("saf: flush tracks attempt count and respects maxAttempts", async () => {
  const engine = new StoreAndForwardEngine({ maxAttempts: 2 });
  const msg = makeMsg("saf-007", "GN-DEST-1");
  await engine.store(msg);

  // Always fail.
  const failFn = async () => ({ accepted: false, reason: "unreachable" });

  const r1 = await engine.flush("GN-DEST-1", failFn);
  assert.equal(r1.forwarded, 0);
  assert.equal(r1.failed, 0); // 1 attempt used

  const r2 = await engine.flush("GN-DEST-1", failFn);
  assert.equal(r2.failed, 1); // 2 attempts = maxAttempts
});

// ---------------------------------------------------------------------------
// Duplicate Prevention
// ---------------------------------------------------------------------------

test("saf: successfully forwarded messages are not re-queued", async () => {
  const engine = new StoreAndForwardEngine();
  const msg = makeMsg("saf-008", "GN-DEST-1");
  await engine.store(msg);

  await engine.flush("GN-DEST-1", async () => ({ accepted: true }));

  // Try to store the same message again after forwarding.
  const requeued = await engine.store(msg);
  assert.equal(requeued, false, "Forwarded message must not be re-queued");
});

// ---------------------------------------------------------------------------
// Purge
// ---------------------------------------------------------------------------

test("saf: purgeExpired removes expired entries", async () => {
  const engine = new StoreAndForwardEngine();
  const expiredMsg = makeMsg("saf-009-exp", "GN-DEST-1", 50);
  const validMsg = makeMsg("saf-009-valid", "GN-DEST-1", 60_000);

  await engine.store(expiredMsg);
  await engine.store(validMsg);
  assert.equal(await engine.queueSize(), 2);

  await wait(100);
  const purged = await engine.purgeExpired();
  assert.equal(purged, 1);
  assert.equal(await engine.hasPending(validMsg.messageId), true);
});

// ---------------------------------------------------------------------------
// Queue Capacity
// ---------------------------------------------------------------------------

test("saf: queue capacity bound prevents unbounded memory growth", async () => {
  const queue = new InMemorySAFQueue(5);
  const engine = new StoreAndForwardEngine({ queue, maxQueueSize: 5 });

  for (let i = 0; i < 10; i++) {
    await engine.store(makeMsg(`saf-cap-${i}`, "GN-DEST-1"));
  }

  assert.ok(await engine.queueSize() <= 5, "Queue must never exceed configured maximum");
});

// ---------------------------------------------------------------------------
// FlushAll
// ---------------------------------------------------------------------------

test("saf: flushAll forwards messages to all reachable destinations", async () => {
  const engine = new StoreAndForwardEngine();
  await engine.store(makeMsg("saf-all-1", "GN-A"));
  await engine.store(makeMsg("saf-all-2", "GN-B"));
  await engine.store(makeMsg("saf-all-3", "GN-C"));

  const forwarded: string[] = [];
  const result = await engine.flushAll(async (msg) => {
    forwarded.push(msg.messageId);
    return { accepted: true };
  });

  assert.equal(result.forwarded, 3);
  assert.equal(forwarded.length, 3);
});
