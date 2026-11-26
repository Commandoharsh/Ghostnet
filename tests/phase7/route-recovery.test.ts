import test from "node:test";
import assert from "node:assert/strict";
import { RouteRecoveryCoordinator } from "../../src/lib/network/phase7/route-recovery";

test("route recovery resends using alternate next hop", async () => {
  let sentVia = "";
  const coordinator = new RouteRecoveryCoordinator({
    findAlternateRoute: async () => "relay-2",
    resend: async (_id, _payload, nextHop) => { sentVia = nextHop ?? ""; },
  });
  const result = await coordinator.recover("m1", "destination", new Uint8Array([1]));
  assert.equal(result.recovered, true);
  assert.equal(sentVia, "relay-2");
});

