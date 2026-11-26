export type MessageId = string;
export type NodeId = string;
export type DeliveryStatus =
  | "queued"
  | "sending"
  | "awaiting_ack"
  | "retry_scheduled"
  | "delivered"
  | "failed";

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  multiplier: number;
  jitterRatio: number;
}

export interface RetryDecision {
  retry: boolean;
  attempt: number;
  delayMs: number;
  reason: string;
}

export interface DeliveryRecord {
  messageId: MessageId;
  destination: NodeId;
  status: DeliveryStatus;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
}

export type NeighborHealth = "healthy" | "suspect" | "unreachable";

export interface NeighborHealthRecord {
  nodeId: NodeId;
  lastSeenAt: number;
  missedHeartbeats: number;
  health: NeighborHealth;
}

export interface RouteRecoveryResult {
  recovered: boolean;
  nextHop?: NodeId;
  reason: string;
}

/** Adapter to the existing Phase 5 queue. Do not implement a second queue here. */
export interface ReliabilityQueue {
  getMessage(messageId: MessageId): Promise<{
    id: MessageId;
    destination: NodeId;
    payload: Uint8Array;
    attempts?: number;
  } | undefined>;
  scheduleRetry(messageId: MessageId, delayMs: number, reason: string): Promise<void>;
  markDelivered(messageId: MessageId): Promise<void>;
  markFailed(messageId: MessageId, reason: string): Promise<void>;
}

/** Adapter to the existing Phase 4 mesh engine / Phase 6 transport integration. */
export interface ReliabilityMesh {
  findAlternateRoute(destination: NodeId, failedNextHop?: NodeId): Promise<NodeId | undefined>;
  resend(messageId: MessageId, payload: Uint8Array, nextHop?: NodeId): Promise<void>;
}

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
};
