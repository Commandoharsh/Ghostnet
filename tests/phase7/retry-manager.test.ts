import test from "node:test";
import assert from "node:assert/strict";
import { RetryManager } from "../../src/lib/network/phase7/retry-manager";

test("retry delay grows exponentially and is capped", () => {
  const retry = new RetryManager({
    maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 250, multiplier: 2, jitterRatio: 0,
  });
  assert.equal(retry.decide(0, "x").delayMs, 100);
  assert.equal(retry.decide(1, "x").delayMs, 200);
  assert.equal(retry.decide(2, "x").delayMs, 250);
});

test("retry manager stops at the configured attempt limit", () => {
  const retry = new RetryManager({ maxAttempts: 2, jitterRatio: 0 });
  assert.equal(retry.decide(2, "offline").retry, false);
});

test("jitter is deterministic with an injected random source", () => {
  const retry = new RetryManager({ baseDelayMs: 100, maxDelayMs: 100, jitterRatio: 0.2 }, () => 1);
  assert.equal(retry.decide(0, "x").delayMs, 120);
});

