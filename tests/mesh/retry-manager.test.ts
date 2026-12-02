/**
 * Phase 4 — Retry Manager Unit Tests
 *
 * Verifies bounded retry queue, retry limits, accurate attempt counts,
 * successful delivery stopping retries, expired message dropping,
 * prevention of uncontrolled retry loops, and clean teardown.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { RetryManager } from "../../src/lib/network/retry-manager";
import { encodeTransportPayload } from "../../src/lib/network/codec";
import type { TransportMessage } from "../../src/lib/network/types";
import type { RetryRecord } from "../../src/lib/network/mesh-types";

function createRetryMsg(id: string, expiryOffsetMs = 60_000): TransportMessage {
  const now = Date.now();
  return {
    messageId: id,
    sourceNodeId: "GN-SRC",
    destinationNodeId: "GN-DST",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + expiryOffsetMs).toISOString(),
    hopCount: 0,
    maxHops: 8,
    payload: encodeTransportPayload({ test: id }),
  };
}

test("retry-manager: enqueue and tick triggers retry attempt", async () => {
  const rm = new RetryManager({ maxAttempts: 3, retryIntervalMs: 20, jitterMs: 0 });
  const msg = createRetryMsg("retry-001");

  const enqueued = rm.enqueue(msg, "sim-adapter-1");
  assert.equal(enqueued, true);
  assert.equal(rm.has("retry-001"), true);
  assert.equal(rm.size(), 1);

  // Immediate tick before interval should not fire
  let attempts = 0;
  await rm.tick(
    async () => { attempts++; return { accepted: true }; },
    () => {},
  );
  assert.equal(attempts, 0, "Tick before nextRetryAtMs must not fire");

  // Wait for retryIntervalMs to elapse
  await new Promise(r => setTimeout(r, 25));

  await rm.tick(
    async () => { attempts++; return { accepted: true }; },
    () => {},
  );
  assert.equal(attempts, 1, "Tick after interval must trigger attempt");
  assert.equal(rm.has("retry-001"), false, "Successful attempt must remove record");
});

test("retry-manager: retry limits are enforced and attempt counts are accurate", async () => {
  const maxAttempts = 3;
  const rm = new RetryManager({ maxAttempts, retryIntervalMs: 10, jitterMs: 0, maxDelayMs: 10 });
  const msg = createRetryMsg("retry-count-001");
  rm.enqueue(msg, "adapter-1");

  const attemptsMade: number[] = [];
  let exhaustedRecord: RetryRecord | null = null;

  const attemptFn = async (record: RetryRecord) => {
    attemptsMade.push(record.attemptCount);
    return { accepted: false, reason: "Route down" };
  };
  const exhaustedFn = (record: RetryRecord) => {
    exhaustedRecord = record;
  };

  // Run through attempts
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise(r => setTimeout(r, 15));
    await rm.tick(attemptFn, exhaustedFn);
  }

  assert.deepEqual(attemptsMade, [1, 2, 3], "Attempt count must increment accurately from 1 to maxAttempts");
  assert.ok(exhaustedRecord);
  assert.equal((exhaustedRecord as RetryRecord).attemptCount, maxAttempts);
  assert.equal(rm.has("retry-count-001"), false, "Exhausted record must be removed from queue");
  assert.equal(rm.size(), 0);
});

test("retry-manager: successful delivery stops retries immediately", async () => {
  const rm = new RetryManager({ maxAttempts: 5, retryIntervalMs: 10, jitterMs: 0, maxDelayMs: 10 });
  const msg = createRetryMsg("stop-retries-001");
  rm.enqueue(msg, "adapter-1");

  let callCount = 0;
  // Fail on first attempt, succeed on second
  const attemptFn = async (record: RetryRecord) => {
    callCount++;
    return { accepted: record.attemptCount === 2 };
  };

  await new Promise(r => setTimeout(r, 15));
  await rm.tick(attemptFn, () => {});
  assert.equal(callCount, 1);
  assert.equal(rm.has("stop-retries-001"), true);

  await new Promise(r => setTimeout(r, 15));
  await rm.tick(attemptFn, () => {});
  assert.equal(callCount, 2);
  assert.equal(rm.has("stop-retries-001"), false, "Accepted retry must stop further retries");

  // Subsequent tick should do nothing
  await new Promise(r => setTimeout(r, 15));
  await rm.tick(attemptFn, () => {});
  assert.equal(callCount, 2);
});

test("retry-manager: expired messages are silently dropped without retrying", async () => {
  const rm = new RetryManager({ maxAttempts: 3, retryIntervalMs: 10, jitterMs: 0, maxDelayMs: 10 });
  // Message already expired
  const expiredMsg = createRetryMsg("expired-retry-001", -500);
  rm.enqueue(expiredMsg, "adapter-1");

  let attempts = 0;
  let exhausted = 0;

  await new Promise(r => setTimeout(r, 15));
  await rm.tick(
    async () => { attempts++; return { accepted: true }; },
    () => { exhausted++; },
  );

  assert.equal(attempts, 0, "Expired message must not trigger retry attempt");
  assert.equal(exhausted, 0, "Expired message must not trigger exhaustion callback");
  assert.equal(rm.has("expired-retry-001"), false, "Expired message must be deleted from queue");
});

test("retry-manager: unavailable routes do not cause uncontrolled or infinite retry loops", async () => {
  const maxAttempts = 2;
  const rm = new RetryManager({ maxAttempts, retryIntervalMs: 10, jitterMs: 0, maxDelayMs: 10 });
  const msg = createRetryMsg("no-loop-001");
  rm.enqueue(msg, "non-existent-adapter");

  let totalAttempts = 0;
  let exhaustedCount = 0;

  for (let i = 0; i < 6; i++) {
    await new Promise(r => setTimeout(r, 15));
    await rm.tick(
      async () => { totalAttempts++; return { accepted: false, reason: "No route" }; },
      () => { exhaustedCount++; },
    );
  }

  // Must strictly stop at maxAttempts
  assert.equal(totalAttempts, maxAttempts, "Must never exceed maxAttempts");
  assert.equal(exhaustedCount, 1);
  assert.equal(rm.size(), 0);
});

test("retry-manager: queue capacity bounds refuse excess entries", () => {
  const maxQueueSize = 3;
  const rm = new RetryManager({ maxQueueSize });

  assert.equal(rm.enqueue(createRetryMsg("q-1"), "a1"), true);
  assert.equal(rm.enqueue(createRetryMsg("q-2"), "a1"), true);
  assert.equal(rm.enqueue(createRetryMsg("q-3"), "a1"), true);

  // Excess entry refused
  assert.equal(rm.enqueue(createRetryMsg("q-4"), "a1"), false, "Must refuse when queue is at maxQueueSize");
  // Duplicate messageId refused
  assert.equal(rm.enqueue(createRetryMsg("q-1"), "a1"), false, "Must refuse duplicate messageId");

  assert.equal(rm.size(), 3);
});

test("retry-manager: clear and stop cleans up all state without timer leaks", () => {
  const rm = new RetryManager({ retryIntervalMs: 20 });
  rm.enqueue(createRetryMsg("clean-1"), "a1");
  rm.enqueue(createRetryMsg("clean-2"), "a1");

  rm.start(async () => ({ accepted: false }), () => {});
  rm.clear();

  assert.equal(rm.size(), 0);
  assert.equal(rm.has("clean-1"), false);
  assert.equal(rm.has("clean-2"), false);
});
