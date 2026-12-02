/**
 * Phase 9 — Delivery Metrics Tests
 *
 * Tests the DeliveryMetrics counter store:
 *   - Event recording
 *   - Success rate calculation
 *   - Queue depth updates
 *   - Rolling history bounds
 *   - Snapshot accuracy
 */

import test from "node:test";
import assert from "node:assert/strict";

import { DeliveryMetrics } from "../../src/lib/network/delivery-metrics";

test("metrics: records sent and acked events", () => {
  const m = new DeliveryMetrics();
  m.recordSent("msg-001");
  m.recordSent("msg-002");
  m.recordAcked("msg-001");

  const snap = m.snapshot();
  assert.equal(snap.sent, 2);
  assert.equal(snap.acked, 1);
  assert.equal(snap.deliverySuccessRate, 0.5);
});

test("metrics: records timeout and retry events", () => {
  const m = new DeliveryMetrics();
  m.recordSent("msg-003");
  m.recordTimedOut("msg-003");
  m.recordRetried("msg-003", 1);

  const snap = m.snapshot();
  assert.equal(snap.timedOut, 1);
  assert.equal(snap.retried, 1);
});

test("metrics: records failed and expired events", () => {
  const m = new DeliveryMetrics();
  m.recordFailed("msg-004", "no route");
  m.recordExpired("msg-005");

  const snap = m.snapshot();
  assert.equal(snap.failed, 1);
  assert.equal(snap.expired, 1);
});

test("metrics: records stored and forwarded events", () => {
  const m = new DeliveryMetrics();
  m.recordStored("msg-006");
  m.recordForwarded("msg-006");

  const snap = m.snapshot();
  assert.equal(snap.storedForForward, 1);
  assert.equal(snap.forwarded, 1);
});

test("metrics: setQueueDepths updates snapshot", () => {
  const m = new DeliveryMetrics();
  m.setQueueDepths(5, 12);

  const snap = m.snapshot();
  assert.equal(snap.retryQueueDepth, 5);
  assert.equal(snap.safQueueDepth, 12);
});

test("metrics: delivery success rate is 0 when nothing is sent", () => {
  const m = new DeliveryMetrics();
  const snap = m.snapshot();
  assert.equal(snap.deliverySuccessRate, 0);
  assert.equal(snap.lastEventAt, null);
});

test("metrics: lastEventAt is updated after recording", () => {
  const m = new DeliveryMetrics();
  m.recordSent("msg-007");
  const snap = m.snapshot();
  assert.ok(snap.lastEventAt !== null);
});

test("metrics: rolling history is bounded by maxHistorySize", () => {
  const m = new DeliveryMetrics(10);
  for (let i = 0; i < 20; i++) {
    m.recordSent(`msg-hist-${i}`);
  }
  assert.ok(m.recentEvents(100).length <= 10);
});

test("metrics: recentEvents returns last N events", () => {
  const m = new DeliveryMetrics();
  for (let i = 0; i < 15; i++) {
    m.recordSent(`msg-recent-${i}`);
  }
  const events = m.recentEvents(5);
  assert.equal(events.length, 5);
  assert.equal(events[4].messageId, "msg-recent-14");
});

test("metrics: reset clears all counters", () => {
  const m = new DeliveryMetrics();
  m.recordSent("msg-008");
  m.recordAcked("msg-008");
  m.reset();

  const snap = m.snapshot();
  assert.equal(snap.sent, 0);
  assert.equal(snap.acked, 0);
  assert.equal(snap.deliverySuccessRate, 0);
  assert.equal(snap.lastEventAt, null);
});
