/**
 * Phase 5 — Store-and-Forward Security & Validation Tests
 *
 * Verifies:
 *   - Payload integrity validation via CRC32 checksum.
 *   - Message identity validation (rejects empty, whitespace, or oversized IDs).
 *   - Self-addressed message rejection (sourceNodeId === destinationNodeId).
 *   - Replay and duplicate submission protection.
 *   - TTL enforcement (rejecting expired or non-positive durations).
 *   - Maximum payload size enforcement (rejecting payloads exceeding maxPayloadBytes).
 *   - Safe handling of corrupted persisted records without crashing recovery.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  calculateCrc32,
  validateStoreAndForwardMessage,
  type PersistedMessage,
} from "../../src/lib/network/store-and-forward-types";
import {
  MemoryPersistentStore,
  CorruptedRecordError,
} from "../../src/lib/network/persistent-message-store";
import { DeliveryTracker } from "../../src/lib/network/delivery-tracker";
import { QueueManager } from "../../src/lib/network/queue-manager";

function validMessage(overrides: Partial<PersistedMessage> = {}): PersistedMessage {
  const now = Date.now();
  const payload = new Uint8Array([10, 20, 30, 40]);
  return {
    messageId: "sec-valid-001",
    sourceNodeId: "GN-NODE-A",
    destinationNodeId: "GN-NODE-B",
    payload,
    priority: "NORMAL",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    hopCount: 0,
    maxHops: 8,
    status: "QUEUED",
    attemptCount: 0,
    role: "originator",
    checksum: calculateCrc32(payload),
    enqueuedAtMs: now,
    ...overrides,
  };
}

test("security: validateStoreAndForwardMessage passes valid message", () => {
  const msg = validMessage();
  const result = validateStoreAndForwardMessage(msg);
  assert.equal(result.valid, true);
  assert.equal(result.errors.length, 0);
});

test("security: reject blank, whitespace, or missing messageId", () => {
  const r1 = validateStoreAndForwardMessage(validMessage({ messageId: "" }));
  assert.equal(r1.valid, false);
  assert.ok(r1.errors.some((e) => e.field === "messageId"));

  const r2 = validateStoreAndForwardMessage(validMessage({ messageId: "   " }));
  assert.equal(r2.valid, false);
  assert.ok(r2.errors.some((e) => e.field === "messageId"));
});

test("security: reject overly long message or node identifiers (>128 chars)", () => {
  const longId = "A".repeat(129);
  const r1 = validateStoreAndForwardMessage(validMessage({ messageId: longId }));
  assert.equal(r1.valid, false);
  assert.ok(r1.errors.some((e) => e.field === "messageId" && /exceeds maximum length/.test(e.message)));

  const r2 = validateStoreAndForwardMessage(validMessage({ sourceNodeId: longId }));
  assert.equal(r2.valid, false);
  assert.ok(r2.errors.some((e) => e.field === "sourceNodeId"));

  const r3 = validateStoreAndForwardMessage(validMessage({ destinationNodeId: longId }));
  assert.equal(r3.valid, false);
  assert.ok(r3.errors.some((e) => e.field === "destinationNodeId"));
});

test("security: reject self-addressed messages (sourceNodeId === destinationNodeId)", () => {
  const result = validateStoreAndForwardMessage(
    validMessage({ sourceNodeId: "GN-SAME", destinationNodeId: "GN-SAME" }),
  );
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => /self-addressed/i.test(e.message)));
});

test("security: reject payload exceeding maximum payload byte limit", () => {
  const bigPayload = new Uint8Array(1024);
  // Restrict limit to 512 bytes
  const result = validateStoreAndForwardMessage(
    validMessage({ payload: bigPayload }),
    512,
  );
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.field === "payload" && /exceeds limit/.test(e.message)));
});

test("security: reject message with expiresAt prior to or equal to createdAt", () => {
  const now = Date.now();
  const result = validateStoreAndForwardMessage(
    validMessage({
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now - 1000).toISOString(),
    }),
  );
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.field === "expiresAt"));
});

test("security: reject message with TTL exceeding maximum allowable limit", () => {
  const now = Date.now();
  const maxTtlMs = 24 * 60 * 60 * 1000; // 1 day limit
  const result = validateStoreAndForwardMessage(
    validMessage({
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 2 * maxTtlMs).toISOString(),
    }),
    65536,
    maxTtlMs,
  );
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.field === "expiresAt" && /exceeds maximum allowed TTL/.test(e.message)));
});

test("security: reject invalid priority value", () => {
  const result = validateStoreAndForwardMessage(
    validMessage({ priority: "INVALID_PRIO" as unknown as PersistedMessage["priority"] }),
  );
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.field === "priority"));
});

test("security: CRC32 checksum accurately verifies payload integrity", () => {
  const data1 = new TextEncoder().encode("Hello GhostNet Security");
  const data2 = new TextEncoder().encode("Hello GhostNet Security");
  const dataModified = new TextEncoder().encode("Hello GhostNet Security!");

  const crc1 = calculateCrc32(data1);
  const crc2 = calculateCrc32(data2);
  const crc3 = calculateCrc32(dataModified);

  assert.equal(crc1, crc2);
  assert.notEqual(crc1, crc3);
});

test("security: queue manager rejects duplicate enqueues for same messageId", async () => {
  const storage = new MemoryPersistentStore();
  await storage.initialize();

  const tracker = new DeliveryTracker();
  const qm = new QueueManager({ storage, deliveryTracker: tracker });

  const msg = validMessage({ messageId: "sec-dup-01" });
  const res1 = await qm.enqueue(msg);
  assert.equal(res1.accepted, true);

  // Second enqueue with identical ID
  const res2 = await qm.enqueue(msg);
  assert.equal(res2.accepted, false);
  assert.match(res2.reason ?? "", /already/i);
});

test("security: corrupt record in storage is quarantined without crashing recovery", async () => {
  const storage = new MemoryPersistentStore();
  await storage.initialize();

  const tracker = new DeliveryTracker();
  const qm = new QueueManager({ storage, deliveryTracker: tracker });

  // Store a healthy message
  await qm.enqueue(validMessage({ messageId: "healthy-sec-01" }));

  // Directly tamper with storage to create a record with mismatched checksum
  const tamperedRaw: Record<string, unknown> = {
    ...validMessage({ messageId: "tampered-sec-02" }),
    checksum: 123456789, // invalid checksum
  };
  (storage as unknown as { records: Map<string, unknown> }).records.set(
    "tampered-sec-02",
    tamperedRaw,
  );

  // Recovery must not throw, must quarantine tampered record, and recover healthy record
  const recovery = await qm.recoverFromStorage();
  assert.equal(recovery.recoveredCount, 1);
  assert.equal(qm.has("healthy-sec-01"), true);
  assert.equal(qm.has("tampered-sec-02"), false);
});
