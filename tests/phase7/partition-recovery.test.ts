import test from "node:test";
import assert from "node:assert/strict";
import { PartitionRecoveryCoordinator } from "../../src/lib/network/phase7/partition-recovery";

test("partition coordinator emits only on state changes", () => {
  const coordinator = new PartitionRecoveryCoordinator(() => 123);
  const events: string[] = [];
  coordinator.subscribe((event) => events.push(`${event.previous}->${event.current}`));
  assert.equal(coordinator.markPartitioned(), true);
  assert.equal(coordinator.markPartitioned(), false);
  assert.equal(coordinator.markOnline(), true);
  assert.deepEqual(events, ["online->partitioned", "partitioned->online"]);
});

