/**
 * Phase 5 — Message Queue Tests
 *
 * Verifies:
 *   - Priority ordering: CRITICAL > HIGH > NORMAL > LOW.
 *   - FIFO ordering within each priority tier.
 *   - Queue maximum capacity enforcement.
 *   - Backpressure signaling and lowest-priority eviction.
 *   - Duplicate message suppression.
 *   - TTL expiry and expired message pruning.
 *   - Queue removal by message ID.
 *   - Per-destination queue inspection and visibility.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { MessageQueue } from "../../src/lib/network/message-queue";
import {
  calculateCrc32,
  type MessagePriority,
  type PersistedMessage,
} from "../../src/lib/network/store-and-forward-types";

function createMsg(
  id: string,
  priority: MessagePriority,
  destinationId = "GN-DEST-01",
  ttlMs = 60_000,
): PersistedMessage {
  const now = Date.now();
  const payload = new Uint8Array([1, 2, 3]);
  return {
    messageId: id,
    sourceNodeId: "GN-SRC",
    destinationNodeId: destinationId,
    payload,
    priority,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    hopCount: 0,
    maxHops: 8,
    status: "QUEUED",
    attemptCount: 0,
    role: "originator",
    checksum: calculateCrc32(payload),
    enqueuedAtMs: now,
  };
}

test("message-queue: priority ordering ensures CRITICAL before HIGH before NORMAL before LOW", () => {
  const q = new MessageQueue();

  // Enqueue in reverse priority order
  q.enqueue(createMsg("low-01", "LOW"));
  q.enqueue(createMsg("norm-01", "NORMAL"));
  q.enqueue(createMsg("high-01", "HIGH"));
  q.enqueue(createMsg("crit-01", "CRITICAL"));

  assert.equal(q.size(), 4);

  // Dequeue must strictly follow priority order
  assert.equal(q.dequeue()?.messageId, "crit-01");
  assert.equal(q.dequeue()?.messageId, "high-01");
  assert.equal(q.dequeue()?.messageId, "norm-01");
  assert.equal(q.dequeue()?.messageId, "low-01");
  assert.equal(q.dequeue(), undefined);
});

test("message-queue: FIFO ordering is strictly preserved within the same priority level", () => {
  const q = new MessageQueue();

  q.enqueue(createMsg("crit-A", "CRITICAL"));
  q.enqueue(createMsg("crit-B", "CRITICAL"));
  q.enqueue(createMsg("crit-C", "CRITICAL"));

  assert.equal(q.dequeue()?.messageId, "crit-A");
  assert.equal(q.dequeue()?.messageId, "crit-B");
  assert.equal(q.dequeue()?.messageId, "crit-C");
  assert.equal(q.dequeue(), undefined);
});

test("message-queue: duplicate message IDs are suppressed and rejected", () => {
  const q = new MessageQueue();

  const m1 = createMsg("dup-01", "NORMAL");
  const res1 = q.enqueue(m1);
  assert.equal(res1.accepted, true);

  const res2 = q.enqueue(m1);
  assert.equal(res2.accepted, false);
  assert.match(res2.reason ?? "", /duplicate/i);
  assert.equal(q.size(), 1);
});

test("message-queue: expired messages are rejected at enqueue time", () => {
  const q = new MessageQueue();

  // Negative TTL -> already expired
  const expiredMsg = createMsg("exp-01", "HIGH", "GN-DEST-01", -10_000);
  const res = q.enqueue(expiredMsg);
  assert.equal(res.accepted, false);
  assert.match(res.reason ?? "", /expired/i);
  assert.equal(q.size(), 0);
});

test("message-queue: pruneExpired removes messages whose TTL has elapsed while in queue", async () => {
  const q = new MessageQueue();

  q.enqueue(createMsg("valid-01", "NORMAL", "GN-DEST-01", 60_000));
  q.enqueue(createMsg("short-01", "NORMAL", "GN-DEST-01", 30));

  assert.equal(q.size(), 2);

  // Wait for short TTL to expire
  await new Promise((r) => setTimeout(r, 60));

  const pruned = q.pruneExpired();
  assert.equal(pruned.length, 1);
  assert.equal(pruned[0].messageId, "short-01");
  assert.equal(q.size(), 1);
  assert.equal(q.has("valid-01"), true);
  assert.equal(q.has("short-01"), false);
});

test("message-queue: capacity limit triggers backpressure and rejects lower priority message when full", () => {
  const q = new MessageQueue({ maxCapacity: 2, highWatermark: 0.5 });

  const r1 = q.enqueue(createMsg("m1", "NORMAL"));
  assert.equal(r1.accepted, true);
  assert.equal(r1.backpressured, true); // size 1 >= 2 * 0.5

  const r2 = q.enqueue(createMsg("m2", "NORMAL"));
  assert.equal(r2.accepted, true);
  assert.equal(r2.backpressured, true);

  // Queue is at capacity (2). Enqueueing another NORMAL message is rejected
  const r3 = q.enqueue(createMsg("m3", "NORMAL"));
  assert.equal(r3.accepted, false);
  assert.equal(r3.backpressured, true);
  assert.match(r3.reason ?? "", /capacity/i);
  assert.equal(q.size(), 2);
});

test("message-queue: CRITICAL message under capacity overflow evicts oldest LOW message", () => {
  const q = new MessageQueue({ maxCapacity: 2 });

  q.enqueue(createMsg("low-01", "LOW"));
  q.enqueue(createMsg("norm-01", "NORMAL"));

  assert.equal(q.size(), 2);

  // Enqueue CRITICAL message when full
  const res = q.enqueue(createMsg("crit-01", "CRITICAL"));
  assert.equal(res.accepted, true);
  assert.equal(res.evictedMessageId, "low-01");
  assert.equal(q.size(), 2);

  assert.equal(q.has("low-01"), false);
  assert.equal(q.has("crit-01"), true);
  assert.equal(q.has("norm-01"), true);

  // CRITICAL pops first
  assert.equal(q.dequeue()?.messageId, "crit-01");
  assert.equal(q.dequeue()?.messageId, "norm-01");
});

test("message-queue: remove deletes a message from queue cleanly", () => {
  const q = new MessageQueue();

  q.enqueue(createMsg("m-del-01", "HIGH"));
  q.enqueue(createMsg("m-del-02", "HIGH"));

  assert.equal(q.remove("m-del-01"), true);
  assert.equal(q.size(), 1);
  assert.equal(q.has("m-del-01"), false);
  assert.equal(q.dequeue()?.messageId, "m-del-02");
});

test("message-queue: getByDestination provides per-destination visibility in priority order", () => {
  const q = new MessageQueue();

  q.enqueue(createMsg("destB-norm", "NORMAL", "GN-NODE-B"));
  q.enqueue(createMsg("destC-high", "HIGH", "GN-NODE-C"));
  q.enqueue(createMsg("destB-crit", "CRITICAL", "GN-NODE-B"));
  q.enqueue(createMsg("destB-low", "LOW", "GN-NODE-B"));

  const forNodeB = q.getByDestination("GN-NODE-B");
  assert.equal(forNodeB.length, 3);
  assert.equal(forNodeB[0].messageId, "destB-crit");
  assert.equal(forNodeB[1].messageId, "destB-norm");
  assert.equal(forNodeB[2].messageId, "destB-low");

  const forNodeC = q.getByDestination("GN-NODE-C");
  assert.equal(forNodeC.length, 1);
  assert.equal(forNodeC[0].messageId, "destC-high");
});

test("message-queue: getStats reports accurate counts, priorities, and status breakdown", () => {
  const q = new MessageQueue({ maxCapacity: 10, highWatermark: 0.8 });

  q.enqueue(createMsg("s-01", "CRITICAL", "GN-B"));
  q.enqueue(createMsg("s-02", "HIGH", "GN-B"));
  q.enqueue(createMsg("s-03", "NORMAL", "GN-C"));

  const stats = q.getStats();
  assert.equal(stats.total, 3);
  assert.equal(stats.byPriority.CRITICAL, 1);
  assert.equal(stats.byPriority.HIGH, 1);
  assert.equal(stats.byPriority.NORMAL, 1);
  assert.equal(stats.byPriority.LOW, 0);
  assert.equal(stats.byDestination["GN-B"], 2);
  assert.equal(stats.byDestination["GN-C"], 1);
  assert.equal(stats.isBackpressured, false);
});
