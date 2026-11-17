/**
 * Phase 5 — Delivery Tracker Tests
 *
 * Verifies:
 *   - Comprehensive lifecycle state tracking: QUEUED, PENDING, FORWARDED, DELIVERED, EXPIRED, FAILED.
 *   - Creation timestamp, attempt count, and last attempt timestamp tracking.
 *   - Hop-level transmission vs end-to-end delivery distinction:
 *       * Adapter packet acceptance does NOT imply delivery.
 *       * Originator status remains PENDING on hop-level transmission.
 *       * Intermediate relay status transitions to FORWARDED.
 *       * ONLY a valid end-to-end ACK can establish DELIVERED status.
 *   - Preserving and restoring delivery states across restarts.
 *   - Listener notification on status change.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { DeliveryTracker } from "../../src/lib/network/delivery-tracker";
import {
  calculateCrc32,
  type PersistedMessage,
} from "../../src/lib/network/store-and-forward-types";

function createPersistedMsg(
  id: string,
  role: "originator" | "relay" = "originator",
): PersistedMessage {
  const now = Date.now();
  const payload = new Uint8Array([4, 5, 6]);
  return {
    messageId: id,
    sourceNodeId: "GN-NODE-A",
    destinationNodeId: "GN-NODE-C",
    payload,
    priority: "HIGH",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    hopCount: 0,
    maxHops: 8,
    status: "QUEUED",
    attemptCount: 0,
    role,
    checksum: calculateCrc32(payload),
    enqueuedAtMs: now,
  };
}

test("delivery-tracker: track initializes record in QUEUED state", () => {
  const tracker = new DeliveryTracker();
  const msg = createPersistedMsg("track-01");

  const record = tracker.track(msg);
  assert.equal(record.messageId, "track-01");
  assert.equal(record.status, "QUEUED");
  assert.equal(record.attemptCount, 0);
  assert.equal(record.isEndToEndDelivered, false);
  assert.equal(tracker.isDelivered("track-01"), false);
  assert.equal(tracker.isPending("track-01"), true);
});

test("delivery-tracker: markAttempt transitions state to PENDING and increments attempt count", () => {
  const tracker = new DeliveryTracker();
  tracker.track(createPersistedMsg("attempt-01"));

  const attemptTime = new Date().toISOString();
  const updated = tracker.markAttempt("attempt-01", attemptTime);

  assert.ok(updated);
  assert.equal(updated.status, "PENDING");
  assert.equal(updated.attemptCount, 1);
  assert.equal(updated.lastAttemptAt, attemptTime);
  assert.equal(tracker.isDelivered("attempt-01"), false);

  // Subsequent attempt increments count
  tracker.markAttempt("attempt-01");
  assert.equal(tracker.getRecord("attempt-01")?.attemptCount, 2);
});

test("delivery-tracker: hop-level transmission does NOT mark message DELIVERED on originator", () => {
  const tracker = new DeliveryTracker();
  tracker.track(createPersistedMsg("hop-test-01", "originator"));

  tracker.markAttempt("hop-test-01");
  assert.equal(tracker.getStatus("hop-test-01"), "PENDING");

  // Hop-level transmission succeeds
  const afterHop = tracker.markHopTransmitted("hop-test-01", "originator");
  assert.ok(afterHop);

  // Invariant check: status MUST remain PENDING awaiting end-to-end ACK
  assert.equal(afterHop.status, "PENDING");
  assert.equal(afterHop.isEndToEndDelivered, false);
  assert.equal(tracker.isDelivered("hop-test-01"), false);
});

test("delivery-tracker: hop-level transmission transitions intermediate relay message to FORWARDED", () => {
  const tracker = new DeliveryTracker();
  tracker.track(createPersistedMsg("relay-hop-01", "relay"));

  tracker.markAttempt("relay-hop-01");
  const forwarded = tracker.markHopTransmitted("relay-hop-01", "relay");

  assert.ok(forwarded);
  assert.equal(forwarded.status, "FORWARDED");
  assert.equal(forwarded.isEndToEndDelivered, false);
});

test("delivery-tracker: only markDelivered with end-to-end ACK establishes DELIVERED status", () => {
  const tracker = new DeliveryTracker();
  tracker.track(createPersistedMsg("e2e-01", "originator"));
  tracker.markAttempt("e2e-01");
  tracker.markHopTransmitted("e2e-01", "originator");

  assert.equal(tracker.isDelivered("e2e-01"), false);

  // Deliver verified end-to-end ACK
  const deliveryTime = new Date().toISOString();
  const delivered = tracker.markDelivered("e2e-01", "GN-NODE-C", deliveryTime);

  assert.ok(delivered);
  assert.equal(delivered.status, "DELIVERED");
  assert.equal(delivered.isEndToEndDelivered, true);
  assert.equal(delivered.ackedBy, "GN-NODE-C");
  assert.equal(delivered.deliveredAt, deliveryTime);
  assert.equal(tracker.isDelivered("e2e-01"), true);
});

test("delivery-tracker: markExpired transitions message to EXPIRED", () => {
  const tracker = new DeliveryTracker();
  tracker.track(createPersistedMsg("exp-01"));

  const expired = tracker.markExpired("exp-01", "TTL exceeded");
  assert.ok(expired);
  assert.equal(expired.status, "EXPIRED");
  assert.equal(expired.failedReason, "TTL exceeded");
  assert.equal(tracker.isDelivered("exp-01"), false);
});

test("delivery-tracker: markFailed transitions message to FAILED with reason", () => {
  const tracker = new DeliveryTracker();
  tracker.track(createPersistedMsg("fail-01"));

  const failed = tracker.markFailed("fail-01", "Retry limit reached");
  assert.ok(failed);
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.failedReason, "Retry limit reached");
});

test("delivery-tracker: loadRecords preserves delivery states across restarts", () => {
  const tracker = new DeliveryTracker();

  const m1 = createPersistedMsg("surv-01");
  m1.status = "DELIVERED";
  m1.attemptCount = 2;
  m1.deliveredAt = new Date().toISOString();

  const m2 = createPersistedMsg("surv-02");
  m2.status = "PENDING";
  m2.attemptCount = 1;

  tracker.loadRecords([m1, m2]);

  assert.equal(tracker.getStatus("surv-01"), "DELIVERED");
  assert.equal(tracker.isDelivered("surv-01"), true);
  assert.equal(tracker.getRecord("surv-01")?.attemptCount, 2);

  assert.equal(tracker.getStatus("surv-02"), "PENDING");
  assert.equal(tracker.isDelivered("surv-02"), false);
});

test("delivery-tracker: onStatusChange notifies listeners on state transitions", () => {
  const tracker = new DeliveryTracker();
  const events: string[] = [];

  const unsubscribe = tracker.onStatusChange((rec) => {
    events.push(`${rec.messageId}:${rec.status}`);
  });

  tracker.track(createPersistedMsg("evt-01"));
  tracker.markAttempt("evt-01");
  tracker.markDelivered("evt-01", "GN-NODE-C");

  assert.deepEqual(events, [
    "evt-01:QUEUED",
    "evt-01:PENDING",
    "evt-01:DELIVERED",
  ]);

  unsubscribe();
  tracker.markAttempt("evt-01");
  assert.equal(events.length, 3); // No new events after unsubscribe
});
