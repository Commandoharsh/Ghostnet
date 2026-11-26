import test from "node:test";
import assert from "node:assert/strict";
import { AckManager } from "../../src/lib/network/phase7/ack-manager";

test("ACK resolves pending waiter and clears it", async () => {
  const manager = new AckManager();
  const pending = manager.waitForAck("msg-1", 1000);
  assert.equal(manager.acknowledge("msg-1"), true);
  assert.equal(await pending, true);
  assert.equal(manager.pendingCount, 0);
  manager.close();
});

test("ACK timeout resolves false", async () => {
  const manager = new AckManager();
  assert.equal(await manager.waitForAck("msg-2", 5), false);
  assert.equal(manager.pendingCount, 0);
  manager.close();
});

