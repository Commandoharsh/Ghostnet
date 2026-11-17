/**
 * Phase 5 — Persistent Message Store
 *
 * Provides a resilient, transactional persistence layer for Store-and-Forward
 * messaging backed by IndexedDB for production browser environments, and an
 * in-memory injectable implementation for isolated testing and simulation.
 *
 * Features:
 *   - Strict schema versioning and migration support.
 *   - Duplicate record prevention (ConstraintError / DuplicateRecordError).
 *   - Safe serialization & integrity validation (CRC32 checksum checking).
 *   - Safe handling of corrupted persisted records without crashing recovery.
 *   - Transactional isolation across concurrent read/write operations.
 *   - Explicit rejection if IndexedDB is unavailable (no silent fallback).
 */

import {
  calculateCrc32,
  type DeliveryStatus,
  type IPersistentMessageStore,
  type PersistedMessage,
} from "./store-and-forward-types";

// ---------------------------------------------------------------------------
// Custom Errors
// ---------------------------------------------------------------------------

export class StoreError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "StoreError";
  }
}

export class DuplicateRecordError extends StoreError {
  constructor(public readonly messageId: string) {
    super(`Duplicate record: message with ID "${messageId}" already exists in store`);
    this.name = "DuplicateRecordError";
  }
}

export class RecordNotFoundError extends StoreError {
  constructor(public readonly messageId: string) {
    super(`Record not found: message with ID "${messageId}" does not exist in store`);
    this.name = "RecordNotFoundError";
  }
}

export class CorruptedRecordError extends StoreError {
  constructor(public readonly messageId: string, reason: string) {
    super(`Corrupted record "${messageId}": ${reason}`);
    this.name = "CorruptedRecordError";
  }
}

// ---------------------------------------------------------------------------
// Record Serialization & Validation
// ---------------------------------------------------------------------------

interface RawStoredRecord {
  messageId: string;
  sourceNodeId: string;
  destinationNodeId: string;
  payload: Uint8Array | ArrayBuffer | number[];
  priority: string;
  createdAt: string;
  expiresAt: string;
  hopCount: number;
  maxHops: number;
  status: string;
  attemptCount: number;
  lastAttemptAt?: string;
  deliveredAt?: string;
  failedReason?: string;
  role: string;
  checksum?: number;
  enqueuedAtMs: number;
}

function serializeRecord(message: PersistedMessage): RawStoredRecord {
  const checksum = message.checksum ?? calculateCrc32(message.payload);
  return {
    ...message,
    payload: new Uint8Array(message.payload),
    checksum,
  };
}

function deserializeRecord(raw: unknown): PersistedMessage {
  if (typeof raw !== "object" || raw === null) {
    throw new CorruptedRecordError("unknown", "Record is not an object");
  }

  const r = raw as Partial<RawStoredRecord>;

  if (!r.messageId || typeof r.messageId !== "string") {
    throw new CorruptedRecordError("unknown", "Missing or invalid messageId");
  }
  if (!r.sourceNodeId || typeof r.sourceNodeId !== "string") {
    throw new CorruptedRecordError(r.messageId, "Missing or invalid sourceNodeId");
  }
  if (!r.destinationNodeId || typeof r.destinationNodeId !== "string") {
    throw new CorruptedRecordError(r.messageId, "Missing or invalid destinationNodeId");
  }
  if (!r.createdAt || typeof r.createdAt !== "string" || Number.isNaN(Date.parse(r.createdAt))) {
    throw new CorruptedRecordError(r.messageId, "Missing or invalid createdAt");
  }
  if (!r.expiresAt || typeof r.expiresAt !== "string" || Number.isNaN(Date.parse(r.expiresAt))) {
    throw new CorruptedRecordError(r.messageId, "Missing or invalid expiresAt");
  }

  let payloadBytes: Uint8Array;
  if (r.payload instanceof Uint8Array) {
    payloadBytes = new Uint8Array(r.payload);
  } else if (r.payload instanceof ArrayBuffer) {
    payloadBytes = new Uint8Array(r.payload);
  } else if (Array.isArray(r.payload)) {
    payloadBytes = new Uint8Array(r.payload);
  } else if (typeof r.payload === "object" && r.payload !== null) {
    const rawObj = r.payload as Record<string, unknown>;
    if (Array.isArray(rawObj.data)) {
      payloadBytes = new Uint8Array(rawObj.data as number[]);
    } else {
      payloadBytes = new Uint8Array(Object.values(rawObj) as number[]);
    }
  } else {
    throw new CorruptedRecordError(r.messageId, "Payload is not a valid byte buffer or array");
  }

  if (typeof r.checksum === "number") {
    const computed = calculateCrc32(payloadBytes);
    if (computed !== r.checksum) {
      throw new CorruptedRecordError(
        r.messageId,
        `Payload checksum mismatch: expected ${r.checksum}, computed ${computed}`,
      );
    }
  }

  const validStatuses = new Set([
    "QUEUED",
    "PENDING",
    "FORWARDED",
    "DELIVERED",
    "EXPIRED",
    "FAILED",
  ]);
  const status = (r.status && validStatuses.has(r.status) ? r.status : "QUEUED") as DeliveryStatus;

  const validPriorities = new Set(["CRITICAL", "HIGH", "NORMAL", "LOW"]);
  const priority = (r.priority && validPriorities.has(r.priority)
    ? r.priority
    : "NORMAL") as PersistedMessage["priority"];

  return {
    messageId: r.messageId,
    sourceNodeId: r.sourceNodeId,
    destinationNodeId: r.destinationNodeId,
    payload: payloadBytes,
    priority,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    hopCount: typeof r.hopCount === "number" ? r.hopCount : 0,
    maxHops: typeof r.maxHops === "number" ? r.maxHops : 8,
    status,
    attemptCount: typeof r.attemptCount === "number" ? r.attemptCount : 0,
    lastAttemptAt: r.lastAttemptAt,
    deliveredAt: r.deliveredAt,
    failedReason: r.failedReason,
    role: r.role === "relay" ? "relay" : "originator",
    checksum: r.checksum,
    enqueuedAtMs: typeof r.enqueuedAtMs === "number" ? r.enqueuedAtMs : Date.parse(r.createdAt),
  };
}

// ---------------------------------------------------------------------------
// IndexedDB Persistent Store (Production)
// ---------------------------------------------------------------------------

export interface IndexedDBStoreOptions {
  dbName?: string;
  storeName?: string;
  version?: number;
  onUpgrade?: (
    db: IDBDatabase,
    oldVersion: number,
    newVersion: number | null,
    tx: IDBTransaction,
  ) => void;
}

export class IndexedDBPersistentStore implements IPersistentMessageStore {
  readonly dbName: string;
  readonly storeName: string;
  readonly version: number;
  private readonly onUpgradeHook?: IndexedDBStoreOptions["onUpgrade"];
  private db: IDBDatabase | null = null;
  private isInitializing = false;

  constructor(options: IndexedDBStoreOptions = {}) {
    this.dbName = options.dbName ?? "ghostnet-store-and-forward";
    this.storeName = options.storeName ?? "saf_messages";
    this.version = options.version ?? 1;
    this.onUpgradeHook = options.onUpgrade;
  }

  async initialize(): Promise<void> {
    if (this.db) return;
    if (this.isInitializing) {
      throw new StoreError("Database initialization already in progress");
    }

    if (typeof indexedDB === "undefined") {
      throw new StoreError(
        "IndexedDB is not available in this environment. Provide an injectable storage implementation.",
      );
    }

    this.isInitializing = true;
    try {
      this.db = await new Promise<IDBDatabase>((resolve, reject) => {
        let request: IDBOpenDBRequest;
        try {
          request = indexedDB.open(this.dbName, this.version);
        } catch (err) {
          reject(new StoreError("Failed to open IndexedDB", err));
          return;
        }

        request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
          const db = request.result;
          const oldVer = event.oldVersion;
          const tx = request.transaction;

          if (!db.objectStoreNames.contains(this.storeName)) {
            const store = db.createObjectStore(this.storeName, { keyPath: "messageId" });
            store.createIndex("status", "status", { unique: false });
            store.createIndex("destinationNodeId", "destinationNodeId", { unique: false });
            store.createIndex("priority", "priority", { unique: false });
            store.createIndex("createdAt", "createdAt", { unique: false });
            store.createIndex("expiresAt", "expiresAt", { unique: false });
          }

          if (this.onUpgradeHook && tx) {
            this.onUpgradeHook(db, oldVer, event.newVersion, tx);
          }
        };

        request.onsuccess = () => {
          resolve(request.result);
        };

        request.onerror = () => {
          reject(
            new StoreError(
              `IndexedDB open failed: ${request.error?.message ?? "unknown error"}`,
              request.error,
            ),
          );
        };

        request.onblocked = () => {
          reject(new StoreError(`IndexedDB open blocked by another active connection for "${this.dbName}"`));
        };
      });

      this.db.onversionchange = () => {
        this.db?.close();
        this.db = null;
      };
    } finally {
      this.isInitializing = false;
    }
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  private getStore(mode: IDBTransactionMode): { store: IDBObjectStore; tx: IDBTransaction } {
    if (!this.db) {
      throw new StoreError("Database is not initialized. Call initialize() first.");
    }
    const tx = this.db.transaction(this.storeName, mode);
    const store = tx.objectStore(this.storeName);
    return { store, tx };
  }

  async insert(message: PersistedMessage): Promise<void> {
    const raw = serializeRecord(message);
    const { store, tx } = this.getStore("readwrite");

    return new Promise<void>((resolve, reject) => {
      tx.onabort = () => {
        reject(new StoreError("Transaction aborted during insert", tx.error));
      };

      let req: IDBRequest;
      try {
        req = store.add(raw);
      } catch (err) {
        reject(new StoreError("store.add failed", err));
        return;
      }

      req.onsuccess = () => resolve();
      req.onerror = () => {
        if (req.error?.name === "ConstraintError") {
          reject(new DuplicateRecordError(message.messageId));
        } else {
          reject(
            new StoreError(
              `Failed to insert record "${message.messageId}": ${req.error?.message ?? "unknown error"}`,
              req.error,
            ),
          );
        }
      };
    });
  }

  async update(message: PersistedMessage): Promise<void> {
    const raw = serializeRecord(message);
    const { store, tx } = this.getStore("readwrite");

    return new Promise<void>((resolve, reject) => {
      tx.onabort = () => {
        reject(new StoreError("Transaction aborted during update", tx.error));
      };

      // Check existence first
      const checkReq = store.get(message.messageId);
      checkReq.onsuccess = () => {
        if (!checkReq.result) {
          reject(new RecordNotFoundError(message.messageId));
          return;
        }

        const putReq = store.put(raw);
        putReq.onsuccess = () => resolve();
        putReq.onerror = () => {
          reject(
            new StoreError(
              `Failed to update record "${message.messageId}": ${putReq.error?.message ?? "unknown error"}`,
              putReq.error,
            ),
          );
        };
      };

      checkReq.onerror = () => {
        reject(
          new StoreError(
            `Failed to verify existence of "${message.messageId}": ${checkReq.error?.message ?? "unknown error"}`,
            checkReq.error,
          ),
        );
      };
    });
  }

  async get(messageId: string): Promise<PersistedMessage | undefined> {
    const { store } = this.getStore("readonly");

    return new Promise<PersistedMessage | undefined>((resolve, reject) => {
      const req = store.get(messageId);
      req.onsuccess = () => {
        if (!req.result) {
          resolve(undefined);
          return;
        }
        try {
          const parsed = deserializeRecord(req.result);
          resolve(parsed);
        } catch (err) {
          reject(err);
        }
      };
      req.onerror = () => {
        reject(
          new StoreError(
            `Failed to retrieve record "${messageId}": ${req.error?.message ?? "unknown error"}`,
            req.error,
          ),
        );
      };
    });
  }

  async delete(messageId: string): Promise<boolean> {
    const { store, tx } = this.getStore("readwrite");

    return new Promise<boolean>((resolve, reject) => {
      tx.onabort = () => {
        reject(new StoreError("Transaction aborted during delete", tx.error));
      };

      const checkReq = store.get(messageId);
      checkReq.onsuccess = () => {
        if (!checkReq.result) {
          resolve(false);
          return;
        }

        const delReq = store.delete(messageId);
        delReq.onsuccess = () => resolve(true);
        delReq.onerror = () => {
          reject(
            new StoreError(
              `Failed to delete record "${messageId}": ${delReq.error?.message ?? "unknown error"}`,
              delReq.error,
            ),
          );
        };
      };

      checkReq.onerror = () => {
        reject(
          new StoreError(
            `Failed to check existence for delete "${messageId}": ${checkReq.error?.message ?? "unknown error"}`,
            checkReq.error,
          ),
        );
      };
    });
  }

  async getAll(): Promise<PersistedMessage[]> {
    const { store } = this.getStore("readonly");

    return new Promise<PersistedMessage[]>((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => {
        const rawList = (req.result ?? []) as unknown[];
        const results: PersistedMessage[] = [];
        for (const raw of rawList) {
          try {
            results.push(deserializeRecord(raw));
          } catch (err) {
            // Quarantine corrupted records to avoid preventing the retrieval of healthy records
            console.warn("Skipping corrupted record during getAll:", err);
          }
        }
        resolve(results);
      };
      req.onerror = () => {
        reject(
          new StoreError(
            `Failed to getAll records: ${req.error?.message ?? "unknown error"}`,
            req.error,
          ),
        );
      };
    });
  }

  async getByStatus(status: DeliveryStatus | DeliveryStatus[]): Promise<PersistedMessage[]> {
    const targetStatuses = new Set(Array.isArray(status) ? status : [status]);
    const all = await this.getAll();
    return all.filter((m) => targetStatuses.has(m.status));
  }

  async getByDestination(destinationId: string): Promise<PersistedMessage[]> {
    const all = await this.getAll();
    return all.filter((m) => m.destinationNodeId === destinationId);
  }

  async getPending(): Promise<PersistedMessage[]> {
    const pendingStatuses = new Set<DeliveryStatus>(["QUEUED", "PENDING", "FORWARDED"]);
    const all = await this.getAll();
    return all.filter((m) => pendingStatuses.has(m.status));
  }

  async count(): Promise<number> {
    const { store } = this.getStore("readonly");

    return new Promise<number>((resolve, reject) => {
      const req = store.count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        reject(
          new StoreError(
            `Failed to count records: ${req.error?.message ?? "unknown error"}`,
            req.error,
          ),
        );
      };
    });
  }

  async purgeTerminalBefore(timestampMs: number): Promise<number> {
    const terminalStatuses = new Set<DeliveryStatus>(["DELIVERED", "EXPIRED", "FAILED"]);
    const all = await this.getAll();
    let purged = 0;

    for (const msg of all) {
      if (!terminalStatuses.has(msg.status)) continue;
      const refTime = Date.parse(msg.deliveredAt ?? msg.lastAttemptAt ?? msg.createdAt);
      if (refTime < timestampMs) {
        const deleted = await this.delete(msg.messageId);
        if (deleted) purged++;
      }
    }

    return purged;
  }

  async clear(): Promise<void> {
    const { store, tx } = this.getStore("readwrite");

    return new Promise<void>((resolve, reject) => {
      tx.onabort = () => {
        reject(new StoreError("Transaction aborted during clear", tx.error));
      };

      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = () => {
        reject(
          new StoreError(
            `Failed to clear store: ${req.error?.message ?? "unknown error"}`,
            req.error,
          ),
        );
      };
    });
  }
}

// ---------------------------------------------------------------------------
// Memory Persistent Store (Isolated Testing / In-Memory Injection)
// ---------------------------------------------------------------------------

export class MemoryPersistentStore implements IPersistentMessageStore {
  private readonly records = new Map<string, RawStoredRecord>();
  private initialized = false;

  async initialize(): Promise<void> {
    this.initialized = true;
  }

  async close(): Promise<void> {
    this.initialized = false;
  }

  private assertReady(): void {
    if (!this.initialized) {
      throw new StoreError("MemoryPersistentStore is not initialized. Call initialize() first.");
    }
  }

  async insert(message: PersistedMessage): Promise<void> {
    this.assertReady();
    if (this.records.has(message.messageId)) {
      throw new DuplicateRecordError(message.messageId);
    }
    this.records.set(message.messageId, serializeRecord(message));
  }

  async update(message: PersistedMessage): Promise<void> {
    this.assertReady();
    if (!this.records.has(message.messageId)) {
      throw new RecordNotFoundError(message.messageId);
    }
    this.records.set(message.messageId, serializeRecord(message));
  }

  async get(messageId: string): Promise<PersistedMessage | undefined> {
    this.assertReady();
    const raw = this.records.get(messageId);
    if (!raw) return undefined;
    return deserializeRecord(raw);
  }

  async delete(messageId: string): Promise<boolean> {
    this.assertReady();
    return this.records.delete(messageId);
  }

  async getAll(): Promise<PersistedMessage[]> {
    this.assertReady();
    const results: PersistedMessage[] = [];
    for (const raw of this.records.values()) {
      try {
        results.push(deserializeRecord(raw));
      } catch (err) {
        console.warn("Skipping corrupted memory record:", err);
      }
    }
    return results;
  }

  async getByStatus(status: DeliveryStatus | DeliveryStatus[]): Promise<PersistedMessage[]> {
    this.assertReady();
    const targetStatuses = new Set(Array.isArray(status) ? status : [status]);
    const all = await this.getAll();
    return all.filter((m) => targetStatuses.has(m.status));
  }

  async getByDestination(destinationId: string): Promise<PersistedMessage[]> {
    this.assertReady();
    const all = await this.getAll();
    return all.filter((m) => m.destinationNodeId === destinationId);
  }

  async getPending(): Promise<PersistedMessage[]> {
    this.assertReady();
    const pendingStatuses = new Set<DeliveryStatus>(["QUEUED", "PENDING", "FORWARDED"]);
    const all = await this.getAll();
    return all.filter((m) => pendingStatuses.has(m.status));
  }

  async count(): Promise<number> {
    this.assertReady();
    return this.records.size;
  }

  async purgeTerminalBefore(timestampMs: number): Promise<number> {
    this.assertReady();
    const terminalStatuses = new Set<DeliveryStatus>(["DELIVERED", "EXPIRED", "FAILED"]);
    let purged = 0;

    for (const [id, raw] of Array.from(this.records.entries())) {
      try {
        const msg = deserializeRecord(raw);
        if (!terminalStatuses.has(msg.status)) continue;
        const refTime = Date.parse(msg.deliveredAt ?? msg.lastAttemptAt ?? msg.createdAt);
        if (refTime < timestampMs) {
          this.records.delete(id);
          purged++;
        }
      } catch {
        this.records.delete(id);
        purged++;
      }
    }

    return purged;
  }

  async clear(): Promise<void> {
    this.records.clear();
  }
}
