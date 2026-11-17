/**
 * Phase 4 — Routing Table Unit Tests
 *
 * Verifies insertion, update, retrieval, multi-path selection, invalid route rejection,
 * unavailable next hop handling, alternate route fallback, route removal, and stale route pruning.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { RoutingTable } from "../../src/lib/network/routing-table";

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test("routing-table: upsert, update and best route selection", () => {
  const rt = new RoutingTable();
  const ts = new Date().toISOString();

  const inserted = rt.upsert("GN-DEST", "GN-HOP1", "adapter-1", {
    hopCount: 2,
    signalQuality: 0.8,
    lastConfirmedAt: ts,
  });
  assert.equal(inserted, true);

  const best = rt.bestRoute("GN-DEST");
  assert.ok(best);
  assert.equal(best.destinationId, "GN-DEST");
  assert.equal(best.nextHopId, "GN-HOP1");
  assert.equal(best.adapterId, "adapter-1");
  assert.equal(best.metric.hopCount, 2);
  assert.equal(best.metric.signalQuality, 0.8);

  // Updating the route in-place
  rt.upsert("GN-DEST", "GN-HOP1", "adapter-1", {
    hopCount: 1,
    signalQuality: 0.95,
    lastConfirmedAt: new Date().toISOString(),
  });
  const updated = rt.bestRoute("GN-DEST");
  assert.ok(updated);
  assert.equal(updated.metric.hopCount, 1);
  assert.equal(updated.metric.signalQuality, 0.95);
  assert.equal(rt.size(), 1);
});

test("routing-table: multi-path selection chooses fewest hops, then highest signal quality", () => {
  const rt = new RoutingTable();
  const ts = new Date().toISOString();

  // 3 routes to GN-DEST:
  // Route 1: 3 hops, quality 0.9
  // Route 2: 2 hops, quality 0.5
  // Route 3: 2 hops, quality 0.85
  rt.upsert("GN-DEST", "GN-PATH-1", "adapter-1", { hopCount: 3, signalQuality: 0.9, lastConfirmedAt: ts });
  rt.upsert("GN-DEST", "GN-PATH-2", "adapter-2", { hopCount: 2, signalQuality: 0.5, lastConfirmedAt: ts });
  rt.upsert("GN-DEST", "GN-PATH-3", "adapter-3", { hopCount: 2, signalQuality: 0.85, lastConfirmedAt: ts });

  const best = rt.bestRoute("GN-DEST");
  assert.ok(best);
  // Must choose Route 3: lowest hop count (2) with higher quality (0.85 > 0.5)
  assert.equal(best.nextHopId, "GN-PATH-3");
  assert.equal(best.adapterId, "adapter-3");

  const active = rt.activeRoutes("GN-DEST");
  assert.equal(active.length, 3);
  assert.equal(active[0].nextHopId, "GN-PATH-3");
  assert.equal(active[1].nextHopId, "GN-PATH-2");
  assert.equal(active[2].nextHopId, "GN-PATH-1");
});

test("routing-table: invalid routes are rejected", () => {
  const rt = new RoutingTable();
  const ts = new Date().toISOString();

  // Negative hop count
  assert.equal(rt.upsert("GN-DEST", "GN-HOP", "adapter-1", { hopCount: -1, signalQuality: 0.8, lastConfirmedAt: ts }), false);
  // Zero hop count
  assert.equal(rt.upsert("GN-DEST", "GN-HOP", "adapter-1", { hopCount: 0, signalQuality: 0.8, lastConfirmedAt: ts }), false);
  // Non-integer hop count
  assert.equal(rt.upsert("GN-DEST", "GN-HOP", "adapter-1", { hopCount: 1.5, signalQuality: 0.8, lastConfirmedAt: ts }), false);
  // Invalid signal quality (> 1.0 or < 0.0 or NaN)
  assert.equal(rt.upsert("GN-DEST", "GN-HOP", "adapter-1", { hopCount: 1, signalQuality: 1.5, lastConfirmedAt: ts }), false);
  assert.equal(rt.upsert("GN-DEST", "GN-HOP", "adapter-1", { hopCount: 1, signalQuality: -0.2, lastConfirmedAt: ts }), false);
  assert.equal(rt.upsert("GN-DEST", "GN-HOP", "adapter-1", { hopCount: 1, signalQuality: NaN, lastConfirmedAt: ts }), false);
  // Blank or empty identifiers
  assert.equal(rt.upsert("", "GN-HOP", "adapter-1", { hopCount: 1, signalQuality: 0.5, lastConfirmedAt: ts }), false);
  assert.equal(rt.upsert("GN-DEST", "   ", "adapter-1", { hopCount: 1, signalQuality: 0.5, lastConfirmedAt: ts }), false);
  assert.equal(rt.upsert("GN-DEST", "GN-HOP", "", { hopCount: 1, signalQuality: 0.5, lastConfirmedAt: ts }), false);

  assert.equal(rt.size(), 0);
});

test("routing-table: unavailable next hops are excluded from selection", () => {
  const rt = new RoutingTable();
  const ts = new Date().toISOString();

  rt.upsert("GN-DEST", "GN-PRIMARY", "adapter-1", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: ts });
  rt.upsert("GN-DEST", "GN-BACKUP", "adapter-2", { hopCount: 2, signalQuality: 0.7, lastConfirmedAt: ts });

  assert.equal(rt.bestRoute("GN-DEST")?.nextHopId, "GN-PRIMARY");

  // Mark primary failed
  rt.markFailed("GN-DEST", "GN-PRIMARY");
  const fallback = rt.bestRoute("GN-DEST");
  assert.ok(fallback);
  assert.equal(fallback.nextHopId, "GN-BACKUP");

  // Mark backup failed
  rt.markFailed("GN-DEST", "GN-BACKUP");
  assert.equal(rt.bestRoute("GN-DEST"), undefined);

  // Mark primary recovered
  rt.markRecovered("GN-DEST", "GN-PRIMARY");
  assert.equal(rt.bestRoute("GN-DEST")?.nextHopId, "GN-PRIMARY");
});

test("routing-table: alternativeRoute selects best path excluding the failed next hop", () => {
  const rt = new RoutingTable();
  const ts = new Date().toISOString();

  rt.upsert("GN-DEST", "GN-HOP-A", "adapter-1", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });
  rt.upsert("GN-DEST", "GN-HOP-B", "adapter-2", { hopCount: 3, signalQuality: 0.8, lastConfirmedAt: ts });

  const alt = rt.alternativeRoute("GN-DEST", "GN-HOP-A");
  assert.ok(alt);
  assert.equal(alt.nextHopId, "GN-HOP-B");

  assert.equal(rt.alternativeRoute("GN-DEST", "GN-HOP-B")?.nextHopId, "GN-HOP-A");
  assert.equal(rt.alternativeRoute("NON-EXISTENT", "GN-HOP-A"), undefined);
});

test("routing-table: route removal by destination and specific next hop", () => {
  const rt = new RoutingTable();
  const ts = new Date().toISOString();

  rt.upsert("GN-DEST", "GN-HOP-1", "adapter-1", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: ts });
  rt.upsert("GN-DEST", "GN-HOP-2", "adapter-2", { hopCount: 2, signalQuality: 0.8, lastConfirmedAt: ts });

  assert.equal(rt.getRoutes("GN-DEST").length, 2);

  // Remove single next-hop route
  assert.equal(rt.removeRoute("GN-DEST", "GN-HOP-1"), true);
  assert.equal(rt.getRoutes("GN-DEST").length, 1);
  assert.equal(rt.bestRoute("GN-DEST")?.nextHopId, "GN-HOP-2");

  // Remove entire destination
  rt.remove("GN-DEST");
  assert.equal(rt.getRoutes("GN-DEST").length, 0);
  assert.equal(rt.hasRoute("GN-DEST"), false);
});

test("routing-table: stale route pruning by TTL", async () => {
  const rt = new RoutingTable();
  const oldTs = new Date(Date.now() - 200).toISOString();
  const freshTs = new Date().toISOString();

  rt.upsert("GN-OLD", "GN-HOP-1", "adapter-1", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: oldTs });
  rt.upsert("GN-FRESH", "GN-HOP-2", "adapter-2", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: freshTs });

  const removed = rt.pruneStaleRoutes(100);
  assert.equal(removed, 1);
  assert.equal(rt.hasRoute("GN-OLD"), false);
  assert.equal(rt.hasRoute("GN-FRESH"), true);
});
