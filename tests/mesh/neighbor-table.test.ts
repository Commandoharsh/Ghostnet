/**
 * Phase 4 — Neighbor Table Unit Tests
 *
 * Verifies neighbor registration, duplicate updates, metadata maintenance,
 * availability tracking, stale neighbor detection, TTL pruning, and input validation.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { NeighborTable } from "../../src/lib/network/neighbor-table";

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test("neighbor-table: register and retrieve neighbor with metadata", () => {
  const table = new NeighborTable(60_000);
  const ok = table.update("GN-NODE-1", "sim-adapter-1", "simulator", 0.95);
  assert.equal(ok, true);

  const entry = table.get("GN-NODE-1");
  assert.ok(entry);
  assert.equal(entry.nodeId, "GN-NODE-1");
  assert.equal(entry.adapterId, "sim-adapter-1");
  assert.equal(entry.transportKind, "simulator");
  assert.equal(entry.signalQuality, 0.95);
  assert.equal(entry.active, true);
  assert.ok(entry.lastSeenAt);
});

test("neighbor-table: duplicate updates refresh metadata and last-seen without creating duplicates", async () => {
  const table = new NeighborTable(60_000);
  table.update("GN-NODE-1", "sim-adapter-1", "simulator", 0.5);
  const firstSeen = table.get("GN-NODE-1")?.lastSeenAt;

  await wait(10);
  table.update("GN-NODE-1", "sim-adapter-2", "wifi", 0.85);

  assert.equal(table.size(), 1, "Duplicate neighbor ID must not create a second entry");
  const updated = table.get("GN-NODE-1");
  assert.ok(updated);
  assert.equal(updated.adapterId, "sim-adapter-2");
  assert.equal(updated.transportKind, "wifi");
  assert.equal(updated.signalQuality, 0.85);
  assert.notEqual(updated.lastSeenAt, firstSeen);
});

test("neighbor-table: availability tracking can mark neighbor inactive and active", () => {
  const table = new NeighborTable(60_000);
  table.update("GN-NODE-2", "sim-adapter-1", "simulator", 0.8);

  const marked = table.markInactive("GN-NODE-2");
  assert.equal(marked, true);
  assert.equal(table.get("GN-NODE-2")?.active, false);

  const reactivated = table.markActive("GN-NODE-2");
  assert.equal(reactivated, true);
  assert.equal(table.get("GN-NODE-2")?.active, true);

  // Non-existent neighbor
  assert.equal(table.markInactive("NON-EXISTENT"), false);
  assert.equal(table.markActive("NON-EXISTENT"), false);
});

test("neighbor-table: stale neighbor identification and TTL expiry", async () => {
  const shortTtlMs = 60;
  const table = new NeighborTable(shortTtlMs);
  table.update("GN-STALE-1", "sim-1", "simulator", 0.7);

  assert.equal(table.isStale("GN-STALE-1"), false);
  assert.equal(table.getStaleNeighbors().length, 0);

  await wait(80);

  // Neighbor should now be identified as stale
  assert.equal(table.isStale("GN-STALE-1"), true);
  const staleList = table.getStaleNeighbors();
  assert.equal(staleList.length, 1);
  assert.equal(staleList[0].nodeId, "GN-STALE-1");

  // get() should prune expired entry and return undefined
  assert.equal(table.get("GN-STALE-1"), undefined);
  assert.equal(table.has("GN-STALE-1"), false);
});

test("neighbor-table: manual removal and prune count", async () => {
  const table = new NeighborTable(50);
  table.update("GN-A", "sim-1", "simulator");
  table.update("GN-B", "sim-1", "simulator");
  table.update("GN-C", "sim-1", "simulator");

  // Remove GN-A manually
  assert.equal(table.remove("GN-A"), true);
  assert.equal(table.remove("GN-A"), false);
  assert.equal(table.has("GN-A"), false);

  await wait(70);
  // Both remaining entries should now be expired
  const pruned = table.prune();
  assert.equal(pruned, 2);
  assert.equal(table.size(), 0);
});

test("neighbor-table: rejects invalid node IDs or blank adapter IDs", () => {
  const table = new NeighborTable(60_000);

  assert.equal(table.update("", "sim-1", "simulator"), false);
  assert.equal(table.update("   ", "sim-1", "simulator"), false);
  assert.equal(table.update("GN-VALID", "", "simulator"), false);
  assert.equal(table.update("GN-VALID", "   ", "simulator"), false);
  assert.equal(table.size(), 0);
});

test("neighbor-table: clamps signal quality within [0, 1]", () => {
  const table = new NeighborTable(60_000);
  table.update("GN-HIGH", "sim-1", "simulator", 1.8);
  table.update("GN-LOW", "sim-1", "simulator", -0.5);

  assert.equal(table.get("GN-HIGH")?.signalQuality, 1.0);
  assert.equal(table.get("GN-LOW")?.signalQuality, 0.0);
});
