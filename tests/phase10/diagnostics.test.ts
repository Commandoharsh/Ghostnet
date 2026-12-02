/**
 * Phase 10 — Diagnostics Tests
 *
 * Tests the DiagnosticsCollector:
 *   - Snapshot collection from registry
 *   - Signal provider registration
 *   - Healthy/unhealthy adapter detection
 *   - Simulation disclaimer
 *   - Hardware disclaimer suppression when physical adapters present
 */

import test from "node:test";
import assert from "node:assert/strict";

import { DiagnosticsCollector } from "../../src/lib/network/diagnostics";
import { TransportRegistry } from "../../src/lib/network/registry";
import { SimulatorAdapter } from "../../src/lib/network/adapters/simulator-adapter";
import { TransportManager } from "../../src/lib/network/manager";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function buildReadyRegistry(ids: string[]): Promise<TransportRegistry> {
  const reg = new TransportRegistry();
  for (const id of ids) {
    const sim = new SimulatorAdapter(id);
    reg.register(sim);
  }
  const mgr = new TransportManager(reg);
  await mgr.startAll();
  return reg;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("diagnostics: snapshot includes all registered adapters", async () => {
  const reg = await buildReadyRegistry(["sim-diag-1", "sim-diag-2"]);
  const collector = new DiagnosticsCollector(reg, "GN-TEST");

  const snap = collector.collect();
  assert.equal(snap.nodeId, "GN-TEST");
  assert.equal(snap.adapters.length, 2);
  assert.ok(snap.adapters.some(a => a.adapterId === "sim-diag-1"));
  assert.ok(snap.adapters.some(a => a.adapterId === "sim-diag-2"));
});

test("diagnostics: snapshot reflects adapter state correctly", async () => {
  const reg = await buildReadyRegistry(["sim-diag-state"]);
  const collector = new DiagnosticsCollector(reg, "GN-TEST");

  const snap = collector.collect();
  const adap = snap.adapters.find(a => a.adapterId === "sim-diag-state");
  assert.ok(adap);
  assert.equal(adap!.state, "ready");
});

test("diagnostics: simulator adapters set isFullySimulated = true", async () => {
  const reg = await buildReadyRegistry(["sim-only"]);
  const collector = new DiagnosticsCollector(reg, "GN-TEST");

  const snap = collector.collect();
  assert.equal(snap.isFullySimulated, true);
  assert.ok(typeof snap.hardwareDisclaimer === "string");
});

test("diagnostics: signal provider supplies RSSI and SNR when registered", async () => {
  const reg = await buildReadyRegistry(["sim-signal"]);
  const collector = new DiagnosticsCollector(reg, "GN-TEST");

  collector.registerSignalProvider("sim-signal", () => ({
    rssiDbm: -68,
    snrDb: 9.1,
  }));

  const snap = collector.collect();
  const adap = snap.adapters.find(a => a.adapterId === "sim-signal");
  assert.ok(adap);
  assert.equal(adap!.signalInfo?.rssiDbm, -68);
  assert.equal(adap!.signalInfo?.snrDb, 9.1);
});

test("diagnostics: unregistered signal providers leave signalInfo absent", async () => {
  const reg = await buildReadyRegistry(["sim-no-signal"]);
  const collector = new DiagnosticsCollector(reg, "GN-TEST");

  const snap = collector.collect();
  const adap = snap.adapters.find(a => a.adapterId === "sim-no-signal");
  assert.ok(adap);
  assert.equal(adap!.signalInfo, undefined);
});

test("diagnostics: allAdaptersReady returns true when all are ready", async () => {
  const reg = await buildReadyRegistry(["sim-all-ready-1", "sim-all-ready-2"]);
  const collector = new DiagnosticsCollector(reg, "GN-TEST");
  assert.equal(collector.allAdaptersReady(), true);
});

test("diagnostics: allAdaptersReady returns false when any is not ready", () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-not-started");
  reg.register(sim);
  // Not started — state is "stopped"
  const collector = new DiagnosticsCollector(reg, "GN-TEST");
  assert.equal(collector.allAdaptersReady(), false);
});

test("diagnostics: unhealthyAdapters identifies error-state adapters", async () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-error");
  reg.register(sim);
  reg.updateState("sim-error", "error", "hardware fault");

  const collector = new DiagnosticsCollector(reg, "GN-TEST");
  const unhealthy = collector.unhealthyAdapters();
  assert.ok(unhealthy.some(a => a.adapterId === "sim-error"));
  assert.equal(unhealthy[0].state, "error");
});

test("diagnostics: snapshot includes tx/rx counts", async () => {
  const reg = await buildReadyRegistry(["sim-txrx"]);
  reg.recordTx("sim-txrx", true);
  reg.recordTx("sim-txrx", true);
  reg.recordRx("sim-txrx");

  const collector = new DiagnosticsCollector(reg, "GN-TEST");
  const snap = collector.collect();
  const adap = snap.adapters.find(a => a.adapterId === "sim-txrx");
  assert.ok(adap);
  assert.equal(adap!.txCount, 2);
  assert.equal(adap!.rxCount, 1);
});

test("diagnostics: signal provider unregister removes it", async () => {
  const reg = await buildReadyRegistry(["sim-unsub"]);
  const collector = new DiagnosticsCollector(reg, "GN-TEST");

  const unsubscribe = collector.registerSignalProvider("sim-unsub", () => ({ rssiDbm: -50 }));

  let snap = collector.collect();
  assert.ok(snap.adapters.find(a => a.adapterId === "sim-unsub")?.signalInfo?.rssiDbm === -50);

  unsubscribe();

  snap = collector.collect();
  assert.equal(snap.adapters.find(a => a.adapterId === "sim-unsub")?.signalInfo, undefined);
});
