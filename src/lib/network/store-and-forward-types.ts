/**
 * Phase 5 — Store-and-Forward Messaging Engine Types
 *
 * All types are pure TypeScript with no browser, Next.js, or React imports.
 * They define the core contracts, data schemas, validation rules, and lifecycle
 * states for persistent offline message storage, prioritized queuing, and
 * reliable forward-and-retry delivery.
 */

// ---------------------------------------------------------------------------
// Priority & Lifecycle Status
// ---------------------------------------------------------------------------

export type MessagePriority = "CRITICAL" | "HIGH" | "NORMAL" | "LOW";

export const MESSAGE_PRIORITIES: readonly MessagePriority[] = [
  "CRITICAL",
  "HIGH",
  "NORMAL",
  "LOW",
] as const;

export const PRIORITY_WEIGHTS: Readonly<Record<MessagePriority, number>> = {
  CRITICAL: 0,
  HIGH: 1,
  NORMAL: 2,
  LOW: 3,
};

export type DeliveryStatus =
  | "QUEUED"
  | "PENDING"
  | "FORWARDED"
  | "DELIVERED"
  | "EXPIRED"
  | "FAILED";

export const DELIVERY_STATUSES: readonly DeliveryStatus[] = [
  "QUEUED",
  "PENDING",
  "FORWARDED",
  "DELIVERED",
  "EXPIRED",
  "FAILED",
] as const;

export type StoreAndForwardRole = "originator" | "relay";

// ---------------------------------------------------------------------------
// Persisted Message Schema
// ---------------------------------------------------------------------------

export interface PersistedMessage {
  /** Unique message identifier (UUID or stable deterministic ID). */
  readonly messageId: string;
  /** Originating node identifier. */
  readonly sourceNodeId: string;
  /** Target destination node identifier. */
  readonly destinationNodeId: string;
  /** Raw message payload bytes. */
  readonly payload: Uint8Array;
  /** Delivery priority. CRITICAL takes precedence over HIGH, NORMAL, LOW. */
  readonly priority: MessagePriority;
  /** ISO 8601 UTC timestamp of message creation. */
  readonly createdAt: string;
  /** ISO 8601 UTC timestamp when the message expires. */
  readonly expiresAt: string;
  /** Hop count traversed so far. */
  readonly hopCount: number;
  /** Maximum allowable hops across the mesh. */
  readonly maxHops: number;
  /** Current delivery lifecycle status. */
  status: DeliveryStatus;
  /** Number of delivery attempts performed. */
  attemptCount: number;
  /** ISO 8601 UTC timestamp of the most recent delivery attempt. */
  lastAttemptAt?: string;
  /** ISO 8601 UTC timestamp when end-to-end delivery was confirmed. */
  deliveredAt?: string;
  /** Diagnostic failure reason if status is FAILED. */
  failedReason?: string;
  /** Whether this node originated the message or is relaying it for another node. */
  role: StoreAndForwardRole;
  /** CRC32 checksum of payload for integrity validation. */
  checksum?: number;
  /** Monotonic or UTC timestamp in ms when enqueued locally, used for FIFO ordering. */
  enqueuedAtMs: number;
}

// ---------------------------------------------------------------------------
// Delivery Tracking Schema
// ---------------------------------------------------------------------------

export interface DeliveryRecord {
  readonly messageId: string;
  readonly sourceNodeId: string;
  readonly destinationNodeId: string;
  status: DeliveryStatus;
  readonly priority: MessagePriority;
  readonly createdAt: string;
  lastAttemptAt?: string;
  deliveredAt?: string;
  attemptCount: number;
  failedReason?: string;
  isEndToEndDelivered: boolean;
  ackedBy?: string;
}

// ---------------------------------------------------------------------------
// Queue Statistics & Backpressure
// ---------------------------------------------------------------------------

export interface QueueStats {
  total: number;
  byPriority: Record<MessagePriority, number>;
  byStatus: Record<DeliveryStatus, number>;
  byDestination: Record<string, number>;
  isBackpressured: boolean;
  oldestCreatedAt?: string;
  newestCreatedAt?: string;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface StoreAndForwardConfig {
  /** Maximum number of messages allowed in the persistent queue (default 1000). */
  maxQueueSize?: number;
  /** Maximum allowed payload size in bytes (default 65536 = 64KB). */
  maxPayloadBytes?: number;
  /** Default TTL in milliseconds for new messages if unspecified (default 86400000 = 24h). */
  defaultTtlMs?: number;
  /** Maximum allowed TTL in milliseconds (default 7 days). */
  maxTtlMs?: number;
  /** Maximum delivery attempts before marking FAILED (default 5). */
  maxAttempts?: number;
  /** Initial retry delay in milliseconds (default 1000). */
  initialRetryDelayMs?: number;
  /** Maximum retry delay in milliseconds for exponential backoff (default 60000). */
  maxRetryDelayMs?: number;
  /** Exponential backoff multiplier (default 2.0). */
  backoffMultiplier?: number;
  /** Jitter factor between 0.0 and 1.0 to prevent thundering herd (default 0.1). */
  jitter?: number;
  /** Interval in ms between queue evaluation ticks (default 500). */
  tickIntervalMs?: number;
  /** Retention duration in ms for DELIVERED messages (default 3600000 = 1h; 0 = immediate purge). */
  deliveredRetentionMs?: number;
  /** Retention duration in ms for EXPIRED / FAILED messages (default 86400000 = 24h). */
  failedRetentionMs?: number;
  /** Custom injectable persistent storage implementation. */
  storage?: IPersistentMessageStore;
}

// ---------------------------------------------------------------------------
// Persistent Message Store Interface
// ---------------------------------------------------------------------------

export interface IPersistentMessageStore {
  /** Initialize connection to the persistent backing store (e.g. IndexedDB). */
  initialize(): Promise<void>;
  /** Close connection and release resources. */
  close(): Promise<void>;
  /** Insert a new message. Fails if a message with the same messageId already exists. */
  insert(message: PersistedMessage): Promise<void>;
  /** Update an existing message record. Fails if the message does not exist. */
  update(message: PersistedMessage): Promise<void>;
  /** Retrieve a message by ID, or undefined if not found. */
  get(messageId: string): Promise<PersistedMessage | undefined>;
  /** Delete a message by ID. Returns true if deleted, false if not found. */
  delete(messageId: string): Promise<boolean>;
  /** Retrieve all persisted messages. */
  getAll(): Promise<PersistedMessage[]>;
  /** Retrieve messages by one or more delivery statuses. */
  getByStatus(status: DeliveryStatus | DeliveryStatus[]): Promise<PersistedMessage[]>;
  /** Retrieve messages addressed to a specific destination node. */
  getByDestination(destinationId: string): Promise<PersistedMessage[]>;
  /** Retrieve all active pending messages (QUEUED, PENDING, or FORWARDED). */
  getPending(): Promise<PersistedMessage[]>;
  /** Total count of persisted messages. */
  count(): Promise<number>;
  /** Purge all terminal records (DELIVERED, EXPIRED, FAILED) updated prior to cutoff. */
  purgeTerminalBefore(timestampMs: number): Promise<number>;
  /** Clear all records from storage (used in test teardown). */
  clear(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Security & Integrity Helpers
// ---------------------------------------------------------------------------

/**
 * Standard CRC32 implementation for payload integrity verification.
 */
export function calculateCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ValidationError {
  field: string;
  message: string;
}

/**
 * Strictly validate message attributes prior to ingestion or persistence.
 */
export function validateStoreAndForwardMessage(
  msg: Partial<PersistedMessage>,
  maxPayloadBytes = 65536,
  maxTtlMs = 7 * 24 * 60 * 60 * 1000,
): { valid: boolean; errors: ValidationError[] } {
  const errors: ValidationError[] = [];

  if (!msg.messageId || typeof msg.messageId !== "string" || !msg.messageId.trim()) {
    errors.push({ field: "messageId", message: "messageId must be a non-empty string" });
  } else if (msg.messageId.length > 128) {
    errors.push({ field: "messageId", message: "messageId exceeds maximum length of 128 characters" });
  }

  if (!msg.sourceNodeId || typeof msg.sourceNodeId !== "string" || !msg.sourceNodeId.trim()) {
    errors.push({ field: "sourceNodeId", message: "sourceNodeId must be a non-empty string" });
  } else if (msg.sourceNodeId.length > 128) {
    errors.push({ field: "sourceNodeId", message: "sourceNodeId exceeds maximum length of 128 characters" });
  }

  if (!msg.destinationNodeId || typeof msg.destinationNodeId !== "string" || !msg.destinationNodeId.trim()) {
    errors.push({ field: "destinationNodeId", message: "destinationNodeId must be a non-empty string" });
  } else if (msg.destinationNodeId.length > 128) {
    errors.push({ field: "destinationNodeId", message: "destinationNodeId exceeds maximum length of 128 characters" });
  }

  if (
    msg.sourceNodeId &&
    msg.destinationNodeId &&
    msg.sourceNodeId.trim() === msg.destinationNodeId.trim()
  ) {
    errors.push({
      field: "destinationNodeId",
      message: "Self-addressed messages are not permitted in store-and-forward",
    });
  }

  if (!(msg.payload instanceof Uint8Array)) {
    errors.push({ field: "payload", message: "payload must be a Uint8Array" });
  } else if (msg.payload.byteLength > maxPayloadBytes) {
    errors.push({
      field: "payload",
      message: `payload size (${msg.payload.byteLength} bytes) exceeds limit of ${maxPayloadBytes} bytes`,
    });
  }

  const createdTime = msg.createdAt ? Date.parse(msg.createdAt) : NaN;
  if (Number.isNaN(createdTime)) {
    errors.push({ field: "createdAt", message: "createdAt must be a valid ISO 8601 timestamp" });
  }

  const expiresTime = msg.expiresAt ? Date.parse(msg.expiresAt) : NaN;
  if (Number.isNaN(expiresTime)) {
    errors.push({ field: "expiresAt", message: "expiresAt must be a valid ISO 8601 timestamp" });
  } else if (!Number.isNaN(createdTime) && expiresTime <= createdTime) {
    errors.push({ field: "expiresAt", message: "expiresAt must be after createdAt" });
  } else if (!Number.isNaN(createdTime) && expiresTime - createdTime > maxTtlMs) {
    errors.push({
      field: "expiresAt",
      message: `TTL (${expiresTime - createdTime} ms) exceeds maximum allowed TTL of ${maxTtlMs} ms`,
    });
  }

  if (!msg.priority || !MESSAGE_PRIORITIES.includes(msg.priority)) {
    errors.push({
      field: "priority",
      message: `priority must be one of: ${MESSAGE_PRIORITIES.join(", ")}`,
    });
  }

  if (typeof msg.hopCount === "number" && (msg.hopCount < 0 || !Number.isInteger(msg.hopCount))) {
    errors.push({ field: "hopCount", message: "hopCount must be a non-negative integer" });
  }

  if (typeof msg.maxHops === "number" && (msg.maxHops <= 0 || !Number.isInteger(msg.maxHops))) {
    errors.push({ field: "maxHops", message: "maxHops must be a positive integer" });
  }

  return { valid: errors.length === 0, errors };
}
