import type { RetryDecision, RetryPolicy } from "./types";

const DEFAULT_POLICY: RetryPolicy = {
  maxAttempts: 5,
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  multiplier: 2,
  jitterRatio: 0.2,
};

export class RetryManager {
  private readonly policy: RetryPolicy;
  private readonly random: () => number;

  constructor(
    policy: Partial<RetryPolicy> = {},
    random: () => number = Math.random,
  ) {
    this.policy = { ...DEFAULT_POLICY, ...policy };
    this.random = random;
    this.validatePolicy();
  }

  decide(currentAttempts: number, reason: string): RetryDecision {
    if (!Number.isInteger(currentAttempts) || currentAttempts < 0) {
      throw new RangeError("currentAttempts must be a non-negative integer");
    }

    if (currentAttempts >= this.policy.maxAttempts) {
      return {
        retry: false,
        attempt: currentAttempts,
        delayMs: 0,
        reason: `Retry limit reached: ${reason}`,
      };
    }

    const attempt = currentAttempts + 1;

    const rawDelay =
      this.policy.baseDelayMs *
      this.policy.multiplier ** (attempt - 1);

    const cappedDelay = Math.min(
      rawDelay,
      this.policy.maxDelayMs,
    );

    const randomValue = this.random();

    if (
      !Number.isFinite(randomValue) ||
      randomValue < 0 ||
      randomValue > 1
    ) {
      throw new RangeError(
        "random source must return a value between 0 and 1",
      );
    }

    const jitter =
      cappedDelay *
      this.policy.jitterRatio *
      (randomValue * 2 - 1);

    const delayMs = Math.max(
      0,
      Math.round(cappedDelay + jitter),
    );

    return {
      retry: true,
      attempt,
      delayMs,
      reason,
    };
  }

  getPolicy(): Readonly<RetryPolicy> {
    return { ...this.policy };
  }

  private validatePolicy(): void {
    const p = this.policy;

    if (!Number.isInteger(p.maxAttempts) || p.maxAttempts < 1) {
      throw new RangeError("maxAttempts must be >= 1");
    }

    if (!Number.isFinite(p.baseDelayMs) || p.baseDelayMs < 0) {
      throw new RangeError("baseDelayMs must be >= 0");
    }

    if (!Number.isFinite(p.maxDelayMs) || p.maxDelayMs < p.baseDelayMs) {
      throw new RangeError("maxDelayMs must be >= baseDelayMs");
    }

    if (!Number.isFinite(p.multiplier) || p.multiplier < 1) {
      throw new RangeError("multiplier must be >= 1");
    }

    if (!Number.isFinite(p.jitterRatio) || p.jitterRatio < 0 || p.jitterRatio > 1) {
      throw new RangeError("jitterRatio must be in [0, 1]");
    }
  }
}