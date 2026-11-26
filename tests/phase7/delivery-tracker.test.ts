import test from "node:test";
import assert from "node:assert/strict";
import { DeliveryTracker } from "../../src/lib/network/phase7/delivery-tracker";

test("delivery state follows valid transitions", () => {
  const tracker = new DeliveryTracker();
  tracker.create("m1", "node-b");
  tracker.transition("m1", "sending");
  tracker.transition("m1", "awaiting_ack");
  tracker.transition("m1", "delivered");
  assert.equal(tracker.get("m1")?.status, "delivered");
});

test("delivery tracker rejects invalid transitions", () => {
  const tracker = new DeliveryTracker();
  tracker.create("m2", "node-b");
  assert.throws(() => tracker.transition("m2", "delivered"), /Invalid delivery transition/);
});

