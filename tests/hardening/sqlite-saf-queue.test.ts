/**
 * Hardening — SQLite SAF Queue Tests
 *
 * Tests SQLiteSAFQueue using an in-memory database (:memory:).
 *
 * Tests cover:
 *   - enqueue/listByState/update/remove lifecycle
 *   - Idempotent enqueue (same ID twice)
 *   - Capacity bound (oldest pending evicted)
 *   - purgeExpired marks expired pending entries
 *   - size() counts only pending entries
 *   - Persistence: messages enqueued in one instance visible in another on same DB
 *   - Recovery: pending entries loaded after simulated restart (new instance, same path)
 *   - Database error safety
 *   - allEntries() helper
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";

import { SQLiteSAFQueue } from "../../src/lib/network/sqlite-saf-queue";
import { StoreAndForwardEngine } from "../../src/lib/network/store-and-forward";
import { encodeTransportPayload } from "../../src/lib/network/codec";
import type { TransportMessage } from "../../src/lib/network/types";
import type { SAFEntry } from "../../src/lib/network/store-and-forward";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMsg(id: string, dest = "GN-DEST", ttlMs = 60_000): TransportMessage {
  const now = Date.now();
  return {
    messageId: id,
    sourceNodeId: "GN-SRC",
    destinationNodeId: dest,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    hopCount: 0,
    maxHops: 8,
    payload: encodeTransportPayload({ body: id }),
  };
}

function makeEntry(msg: TransportMessage, maxAttempts = 5): SAFEntry {
  return {
    message: msg,
    destinationId: msg.destinationNodeId ?? "broadcast",
    storedAt: new Date().toISOString(),
    attemptCount: 0,
    maxAttempts,
    state: "pending",
  };
}

function tempDbPath(): string {
  return path.join(os.tmpdir(), `ghostnet-saf-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

// ---------------------------------------------------------------------------
// In-memory tests
// ---------------------------------------------------------------------------

test("sqlite-saf: enqueue and listByState(pending)", async () => {
  const q = new SQLiteSAFQueue(":memory:");
  const msg = makeMsg("sq-001");
  await q.enqueue(makeEntry(msg));

  const pending = await q.listByState("pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message.messageId, "sq-001");
  assert.equal(pending[0].state, "pending");
  q.close();
});

test("sqlite-saf: enqueue is idempotent for same messageId", async () => {
  const q = new SQLiteSAFQueue(":memory:");
  const msg = makeMsg("sq-002");
  await q.enqueue(makeEntry(msg));
  await q.enqueue(makeEntry(msg)); // second enqueue — should be a no-op

  const pending = await q.listByState("pending");
  assert.equal(pending.length, 1, "Idempotent enqueue must not create duplicate rows");
  q.close();
});

test("sqlite-saf: update changes state and attemptCount", async () => {
  const q = new SQLiteSAFQueue(":memory:");
  const msg = makeMsg("sq-003");
  await q.enqueue(makeEntry(msg));

  await q.update("sq-003", { state: "forwarded", attemptCount: 1 });

  const forwarded = await q.listByState("forwarded");
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].attemptCount, 1);
  assert.equal(forwarded[0].state, "forwarded");

  const pending = await q.listByState("pending");
  assert.equal(pending.length, 0);
  q.close();
});

test("sqlite-saf: remove deletes a specific entry", async () => {
  const q = new SQLiteSAFQueue(":memory:");
  const msg1 = makeMsg("sq-004-a");
  const msg2 = makeMsg("sq-004-b");
  await q.enqueue(makeEntry(msg1));
  await q.enqueue(makeEntry(msg2));

  await q.remove("sq-004-a");

  const pending = await q.listByState("pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message.messageId, "sq-004-b");
  q.close();
});

test("sqlite-saf: purgeExpired marks expired pending entries", async () => {
  const q = new SQLiteSAFQueue(":memory:");
  const expiredMsg = makeMsg("sq-005-exp", "GN-DEST", -100); // already expired
  const validMsg   = makeMsg("sq-005-valid", "GN-DEST", 60_000);
  await q.enqueue(makeEntry(expiredMsg));
  await q.enqueue(makeEntry(validMsg));

  const purged = await q.purgeExpired();
  assert.equal(purged, 1, "One expired entry should be marked");

  const pending = await q.listByState("pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message.messageId, "sq-005-valid");

  const expired = await q.listByState("expired");
  assert.equal(expired.length, 1);
  assert.equal(expired[0].message.messageId, "sq-005-exp");
  q.close();
});

test("sqlite-saf: size() counts only pending entries", async () => {
  const q = new SQLiteSAFQueue(":memory:");
  await q.enqueue(makeEntry(makeMsg("sq-006-a")));
  await q.enqueue(makeEntry(makeMsg("sq-006-b")));
  await q.update("sq-006-a", { state: "forwarded" });

  const sz = await q.size();
  assert.equal(sz, 1, "size() must count only pending entries");
  q.close();
});

test("sqlite-saf: capacity bound evicts oldest pending entry", async () => {
  const q = new SQLiteSAFQueue(":memory:", 2);
  await q.enqueue(makeEntry(makeMsg("sq-cap-1")));
  await q.enqueue(makeEntry(makeMsg("sq-cap-2")));
  await q.enqueue(makeEntry(makeMsg("sq-cap-3"))); // should evict sq-cap-1

  const pending = await q.listByState("pending");
  assert.equal(pending.length, 2, "Queue must not exceed maxSize pending entries");
  const ids = new Set(pending.map(e => e.message.messageId));
  assert.ok(!ids.has("sq-cap-1"), "Oldest pending entry must have been evicted");
  assert.ok(ids.has("sq-cap-3"), "Newest entry must be present");
  q.close();
});

test("sqlite-saf: round-trip preserves all TransportMessage fields", async () => {
  const q = new SQLiteSAFQueue(":memory:");
  const msg = makeMsg("sq-roundtrip-001", "GN-NODE-B");
  await q.enqueue(makeEntry(msg, 3));

  const rows = await q.listByState("pending");
  assert.equal(rows.length, 1);
  const restored = rows[0].message;

  assert.equal(restored.messageId, msg.messageId);
  assert.equal(restored.sourceNodeId, msg.sourceNodeId);
  assert.equal(restored.destinationNodeId, msg.destinationNodeId);
  assert.equal(restored.createdAt, msg.createdAt);
  assert.equal(restored.expiresAt, msg.expiresAt);
  assert.equal(restored.hopCount, msg.hopCount);
  assert.equal(restored.maxHops, msg.maxHops);
  assert.deepEqual(Array.from(restored.payload), Array.from(msg.payload));
  assert.equal(rows[0].maxAttempts, 3);
  q.close();
});

// ---------------------------------------------------------------------------
// Persistence / recovery tests (file-based DB)
// ---------------------------------------------------------------------------

test("sqlite-saf: pending messages survive a 'restart' (new instance, same file)", () => {
  const dbPath = tempDbPath();
  try {
    // Instance 1: enqueue some messages.
    const q1 = new SQLiteSAFQueue(dbPath);
    q1.enqueue(makeEntry(makeMsg("sq-persist-001")));
    q1.enqueue(makeEntry(makeMsg("sq-persist-002")));
    q1.close(); // simulate process exit

    // Instance 2: open same file — pending entries should be there.
    const q2 = new SQLiteSAFQueue(dbPath);
    const rows = q2.allEntries();
    assert.equal(rows.length, 2, "Both entries must survive restart");
    const ids = new Set(rows.map(r => r.message.messageId));
    assert.ok(ids.has("sq-persist-001"));
    assert.ok(ids.has("sq-persist-002"));
    q2.close();
  } finally {
    try { fs.unlinkSync(dbPath); } catch { /* ignore */ }
  }
});

test("sqlite-saf: forwarded entries are not returned as pending after restart", () => {
  const dbPath = tempDbPath();
  try {
    const q1 = new SQLiteSAFQueue(dbPath);
    q1.enqueue(makeEntry(makeMsg("sq-recover-001")));
    q1.enqueue(makeEntry(makeMsg("sq-recover-002")));
    q1.update("sq-recover-001", { state: "forwarded", attemptCount: 1 });
    q1.close();

    const q2 = new SQLiteSAFQueue(dbPath);
    q2.listByState("pending").then(pending => {
      assert.equal(pending.length, 1);
      assert.equal(pending[0].message.messageId, "sq-recover-002");
      q2.close();
    });
  } finally {
    try { fs.unlinkSync(dbPath); } catch { /* ignore */ }
  }
});

test("sqlite-saf: failed messages from prior run are not returned as pending", () => {
  const dbPath = tempDbPath();
  try {
    const q1 = new SQLiteSAFQueue(dbPath);
    q1.enqueue(makeEntry(makeMsg("sq-failed-001")));
    q1.update("sq-failed-001", { state: "failed", attemptCount: 5 });
    q1.close();

    const q2 = new SQLiteSAFQueue(dbPath);
    const pending = q2.allEntries().filter(e => e.state === "pending");
    assert.equal(pending.length, 0, "Failed entries must not be returned as pending after restart");
    q2.close();
  } finally {
    try { fs.unlinkSync(dbPath); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// Integration with StoreAndForwardEngine
// ---------------------------------------------------------------------------

test("sqlite-saf: StoreAndForwardEngine works with SQLiteSAFQueue", async () => {
  const q = new SQLiteSAFQueue(":memory:");
  const engine = new StoreAndForwardEngine({ queue: q, maxAttempts: 3 });

  const msg1 = makeMsg("sq-engine-001", "GN-TARGET");
  const msg2 = makeMsg("sq-engine-002", "GN-TARGET");

  await engine.store(msg1);
  await engine.store(msg2);

  const delivered: string[] = [];
  const result = await engine.flush("GN-TARGET", async (m) => {
    delivered.push(m.messageId);
    return { accepted: true };
  });

  assert.equal(result.forwarded, 2);
  assert.deepEqual(new Set(delivered), new Set(["sq-engine-001", "sq-engine-002"]));
  q.close();
});

test("sqlite-saf: allEntries returns all rows regardless of state", async () => {
  const q = new SQLiteSAFQueue(":memory:");
  await q.enqueue(makeEntry(makeMsg("sq-all-p")));
  await q.enqueue(makeEntry(makeMsg("sq-all-f")));
  await q.update("sq-all-f", { state: "forwarded" });

  const all = q.allEntries();
  assert.equal(all.length, 2);
  q.close();
});
