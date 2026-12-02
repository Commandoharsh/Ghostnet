/**
 * Hardening — Exponential Backoff Tests
 *
 * Tests the RetryManager exponential backoff using a fake clock (no real timers).
 * All time-dependent behaviour is driven by injecting a controllable `now` function.
 *
 * Tests cover:
 *   - computeDelay grows exponentially with attempt count
 *   - computeDelay is capped at maxDelayMs
 *   - jitter is added within the configured range
 *   - retries fire only after the computed delay has elapsed
 *   - attempt 0 uses initialDelayMs
 *   - attempt N uses min(initialDelayMs * 2^N, maxDelayMs)
 *   - queue stops retrying after maxAttempts
 *   - expired messages are silently dropped before the first retry attempt
 *   - backward-compatible: retryIntervalMs feeds initialDelayMs
 */

import test from "node:test";
import assert from "node:assert/strict";

import { RetryManager } from "../../src/lib/network/retry-manager";
import { encodeTransportPayload } from "../../src/lib/network/codec";
import type { TransportMessage } from "../../src/lib/network/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let fakeNow = 0;
const now = () => fakeNow;

function advanceClock(ms: number): void {
  fakeNow += ms;
}

function resetClock(): void {
  fakeNow = Date.now(); // start near real time so expiresAt checks work
}

function makeMsg(id: string, ttlMs = 60_000): TransportMessage {
  const base = fakeNow;
  return {
    messageId: id,
    sourceNodeId: "GN-TEST",
    destinationNodeId: "GN-DEST",
    createdAt: new Date(base).toISOString(),
    expiresAt: new Date(base + ttlMs).toISOString(),
    hopCount: 0,
    maxHops: 8,
    payload: encodeTransportPayload({ body: id }),
  };
}

// ---------------------------------------------------------------------------
// computeDelay tests (pure, no queue state)
// ---------------------------------------------------------------------------

test("backoff: attempt 0 delay equals initialDelayMs (without jitter)", () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 1_000, maxDelayMs: 30_000, jitterMs: 0, now });
  assert.equal(mgr.computeDelay(0, false), 1_000);
});

test("backoff: attempt 1 delay doubles initialDelayMs (without jitter)", () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 1_000, maxDelayMs: 30_000, jitterMs: 0, now });
  assert.equal(mgr.computeDelay(1, false), 2_000);
});

test("backoff: attempt 2 delay is 4x initialDelayMs (without jitter)", () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 1_000, maxDelayMs: 30_000, jitterMs: 0, now });
  assert.equal(mgr.computeDelay(2, false), 4_000);
});

test("backoff: delay is capped at maxDelayMs", () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 1_000, maxDelayMs: 5_000, jitterMs: 0, now });
  // attempt 3 = 1000 * 8 = 8000 > 5000
  assert.equal(mgr.computeDelay(3, false), 5_000);
  assert.equal(mgr.computeDelay(10, false), 5_000);
});

test("backoff: jitter adds value within [0, jitterMs)", () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 1_000, maxDelayMs: 30_000, jitterMs: 500, now });
  for (let i = 0; i < 50; i++) {
    const d = mgr.computeDelay(0, true);
    assert.ok(d >= 1_000, `delay ${d} should be >= 1000`);
    assert.ok(d < 1_500, `delay ${d} should be < 1500`);
  }
});

test("backoff: retryIntervalMs is respected as initialDelayMs (backward compatibility)", () => {
  resetClock();
  const mgr = new RetryManager({ retryIntervalMs: 2_000, jitterMs: 0, now });
  assert.equal(mgr.computeDelay(0, false), 2_000);
  assert.equal(mgr.computeDelay(1, false), 4_000);
});

// ---------------------------------------------------------------------------
// Tick-driven backoff tests (fake clock, no real setInterval)
// ---------------------------------------------------------------------------

test("backoff: first retry fires after initialDelayMs", async () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 1_000, maxDelayMs: 30_000, jitterMs: 0, maxAttempts: 3, now });
  const msg = makeMsg("backoff-tick-001");
  mgr.enqueue(msg, "sim-adapter");

  const attempts: number[] = [];
  const attemptFn = async () => { attempts.push(fakeNow); return { accepted: false }; };
  const exhaustedFn = () => {};

  // Before delay: no retry.
  await mgr.tick(attemptFn, exhaustedFn);
  assert.equal(attempts.length, 0, "Should not retry before initialDelayMs");

  // Advance exactly to the delay.
  advanceClock(1_000);
  await mgr.tick(attemptFn, exhaustedFn);
  assert.equal(attempts.length, 1, "Should retry after initialDelayMs");
});

test("backoff: second retry fires after doubled delay", async () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 1_000, maxDelayMs: 30_000, jitterMs: 0, maxAttempts: 3, now });
  const msg = makeMsg("backoff-tick-002");
  mgr.enqueue(msg, "sim-adapter");

  const attempts: number[] = [];
  const attemptFn = async () => { attempts.push(fakeNow); return { accepted: false }; };
  const exhaustedFn = () => {};

  // First retry after 1s.
  advanceClock(1_000);
  await mgr.tick(attemptFn, exhaustedFn);
  assert.equal(attempts.length, 1);

  const afterFirst = fakeNow;

  // Second retry: delay = min(1000 * 2^1, 30000) = 2000.
  // Advance only 1999ms — should not fire.
  advanceClock(1_999);
  await mgr.tick(attemptFn, exhaustedFn);
  assert.equal(attempts.length, 1, "Should not retry before 2s delay");

  // Advance 1 more ms to reach 2000ms — should fire.
  advanceClock(1);
  await mgr.tick(attemptFn, exhaustedFn);
  assert.equal(attempts.length, 2, "Should retry after 2000ms delay");
  assert.ok(fakeNow - afterFirst >= 2_000, "Second retry fires at correct backoff interval");
});

test("backoff: third retry fires after 4x initialDelayMs", async () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 1_000, maxDelayMs: 30_000, jitterMs: 0, maxAttempts: 5, now });
  const msg = makeMsg("backoff-tick-003");
  mgr.enqueue(msg, "sim-adapter");

  const delays: number[] = [];
  let prevTime = fakeNow;
  const attemptFn = async () => { delays.push(fakeNow - prevTime); prevTime = fakeNow; return { accepted: false }; };
  const exhaustedFn = () => {};

  // Fire attempt 1 at t=1000.
  advanceClock(1_000); await mgr.tick(attemptFn, exhaustedFn);
  // Fire attempt 2 at t=3000 (1000+2000).
  advanceClock(2_000); await mgr.tick(attemptFn, exhaustedFn);
  // Fire attempt 3 at t=7000 (3000+4000).
  advanceClock(4_000); await mgr.tick(attemptFn, exhaustedFn);

  assert.equal(delays.length, 3);
  assert.equal(delays[0], 1_000);
  assert.equal(delays[1], 2_000);
  assert.equal(delays[2], 4_000);
});

test("backoff: delay is capped in the queue (maxDelayMs respected)", async () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 1_000, maxDelayMs: 3_000, jitterMs: 0, maxAttempts: 10, now });
  const msg = makeMsg("backoff-cap-001");
  mgr.enqueue(msg, "sim-adapter");

  const fired: number[] = [];
  let prev = fakeNow;
  const attemptFn = async () => { fired.push(fakeNow - prev); prev = fakeNow; return { accepted: false }; };
  const exhaustedFn = () => {};

  // attempt 1: 1000ms
  advanceClock(1_000); await mgr.tick(attemptFn, exhaustedFn);
  // attempt 2: 2000ms
  advanceClock(2_000); await mgr.tick(attemptFn, exhaustedFn);
  // attempt 3: should be min(4000, 3000) = 3000ms
  advanceClock(3_000); await mgr.tick(attemptFn, exhaustedFn);
  // attempt 4: also capped at 3000ms
  advanceClock(3_000); await mgr.tick(attemptFn, exhaustedFn);

  assert.equal(fired.length, 4);
  assert.equal(fired[2], 3_000, "Third retry capped at maxDelayMs");
  assert.equal(fired[3], 3_000, "Fourth retry also capped at maxDelayMs");
});

// ---------------------------------------------------------------------------
// Exhaustion
// ---------------------------------------------------------------------------

test("backoff: retries stop after maxAttempts", async () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 100, maxDelayMs: 10_000, jitterMs: 0, maxAttempts: 3, now });
  const msg = makeMsg("backoff-exhaust-001");
  mgr.enqueue(msg, "sim-adapter");

  let exhausted = false;
  const attemptFn = async () => ({ accepted: false });
  const exhaustedFn = () => { exhausted = true; };

  // Drive 4 ticks past delays — 3 attempts, then exhaustion.
  advanceClock(100); await mgr.tick(attemptFn, exhaustedFn); // attempt 1
  advanceClock(200); await mgr.tick(attemptFn, exhaustedFn); // attempt 2
  advanceClock(400); await mgr.tick(attemptFn, exhaustedFn); // attempt 3 → exhausted

  assert.equal(exhausted, true, "Exhausted callback must fire after maxAttempts");
  assert.equal(mgr.size(), 0, "Queue must be empty after exhaustion");
});

test("backoff: successful retry removes message from queue immediately", async () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 100, maxDelayMs: 10_000, jitterMs: 0, maxAttempts: 5, now });
  const msg = makeMsg("backoff-success-001");
  mgr.enqueue(msg, "sim-adapter");

  let callCount = 0;
  const attemptFn = async () => { callCount++; return { accepted: true }; };
  const exhaustedFn = () => {};

  advanceClock(100);
  await mgr.tick(attemptFn, exhaustedFn);

  assert.equal(callCount, 1);
  assert.equal(mgr.size(), 0, "Queue must be empty after successful delivery");
  assert.equal(mgr.has(msg.messageId), false);
});

test("backoff: expired message is dropped without calling attemptFn", async () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 100, maxDelayMs: 10_000, jitterMs: 0, maxAttempts: 3, now });
  // Message that expires in 50ms.
  const msg = makeMsg("backoff-expire-001", 50);
  mgr.enqueue(msg, "sim-adapter");

  let attemptCalled = false;
  const attemptFn = async () => { attemptCalled = true; return { accepted: true }; };
  const exhaustedFn = () => {};

  // Advance past expiry before tick.
  advanceClock(200);
  await mgr.tick(attemptFn, exhaustedFn);

  assert.equal(attemptCalled, false, "Expired message must not trigger attemptFn");
  assert.equal(mgr.size(), 0, "Queue must be empty after expiry drop");
});

test("backoff: adapter exception is retried instead of aborting queue processing", async () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 100, maxDelayMs: 1_000, jitterMs: 0, maxAttempts: 2, now });
  const first = makeMsg("backoff-throws-001");
  const second = makeMsg("backoff-throws-002");
  assert.equal(mgr.enqueue(first, "adapter"), true);
  assert.equal(mgr.enqueue(second, "adapter"), true);
  advanceClock(100);

  const seen: string[] = [];
  await mgr.tick(async record => {
    seen.push(record.messageId);
    if (record.messageId === first.messageId) throw new Error("adapter transient failure");
    return { accepted: true };
  }, () => {});

  assert.deepEqual(seen.sort(), [first.messageId, second.messageId].sort());
  assert.equal(mgr.has(first.messageId), true, "Thrown adapter call should remain queued for retry");
  assert.equal(mgr.has(second.messageId), false, "Other due entries should still be processed");
});

test("backoff: per-message retryIntervalMs is used as its exponential base", async () => {
  resetClock();
  const mgr = new RetryManager({ initialDelayMs: 100, maxDelayMs: 5_000, jitterMs: 0, maxAttempts: 3, now });
  const msg = makeMsg("backoff-custom-base");
  mgr.enqueue(msg, "adapter", 3, 250);
  advanceClock(249);
  let attempts = 0;
  await mgr.tick(async () => { attempts++; return { accepted: false }; }, () => {});
  assert.equal(attempts, 0);
  advanceClock(1);
  await mgr.tick(async () => { attempts++; return { accepted: false }; }, () => {});
  assert.equal(attempts, 1);
  advanceClock(499);
  await mgr.tick(async () => { attempts++; return { accepted: false }; }, () => {});
  assert.equal(attempts, 1);
  advanceClock(1);
  await mgr.tick(async () => { attempts++; return { accepted: false }; }, () => {});
  assert.equal(attempts, 2);
});
