import test from "node:test";
import assert from "node:assert/strict";
import { NodeHealthMonitor } from "../../src/lib/network/phase7/node-health-monitor";
import type { Clock } from "../../src/lib/network/phase7/types";

test("neighbor transitions healthy, suspect, unreachable and recovers", () => {
  let now = 0;
  const clock: Clock = {
    now: () => now,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  };
  const monitor = new NodeHealthMonitor({
    heartbeatIntervalMs: 100, suspectAfterMisses: 2, unreachableAfterMisses: 4,
  }, clock);
  monitor.register("peer");
  now = 250;
  assert.equal(monitor.evaluate()[0].health, "suspect");
  now = 450;
  assert.equal(monitor.evaluate()[0].health, "unreachable");
  monitor.heartbeat("peer");
  assert.equal(monitor.get("peer")?.health, "healthy");
});

