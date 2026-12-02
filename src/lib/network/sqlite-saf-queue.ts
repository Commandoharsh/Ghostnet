/**
 * Phase 9/10 Hardening — SQLite-backed Persistent Message Queue
 *
 * Implements PersistentMessageQueue using better-sqlite3 so that pending
 * store-and-forward messages survive application restarts.
 *
 * Schema (single table: saf_queue)
 * ─────────────────────────────────
 *   message_id    TEXT  PRIMARY KEY
 *   destination   TEXT  NOT NULL
 *   stored_at     TEXT  NOT NULL   (ISO 8601)
 *   expires_at    TEXT  NOT NULL   (ISO 8601 — from message TTL)
 *   attempt_count INTEGER NOT NULL DEFAULT 0
 *   max_attempts  INTEGER NOT NULL
 *   state         TEXT  NOT NULL   (pending|forwarded|expired|failed)
 *   payload       BLOB  NOT NULL   (full serialized TransportMessage JSON)
 *
 * Design constraints:
 *   - Synchronous SQLite operations (better-sqlite3 is synchronous by design)
 *     wrapped in async interfaces to satisfy PersistentMessageQueue.
 *   - Bounded pending entries: when at capacity, the oldest pending row is
 *     evicted before inserting a new one.
 *   - Database errors are caught and rethrown with context.
 *   - Caller supplies the database path; ":memory:" is supported for testing.
 *   - No browser or Next.js dependencies; works in any Node.js environment.
 *
 * IMPORTANT: better-sqlite3 is a native module.  It must be installed with
 * `npm install better-sqlite3` and requires a matching Node.js build toolchain.
 * When running tests, use the ":memory:" path to avoid file-system side-effects.
 */

import type { PersistentMessageQueue, SAFEntry, SAFEntryState } from "./store-and-forward";
import type { TransportMessage } from "./types";

// ---------------------------------------------------------------------------
// Deferred require — avoids hard import-time crash when better-sqlite3 is
// absent (e.g. in browser builds where only InMemorySAFQueue is used).
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type BetterSqlite3Database = any;

function wrapNodeSqlite(db: BetterSqlite3Database): BetterSqlite3Database {
  return {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => db.prepare(sql),
    close: () => db.close(),
    transaction: <T extends (...args: never[]) => unknown>(fn: T): T => {
      return ((...args: Parameters<T>) => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = fn(...args);
          db.exec("COMMIT");
          return result;
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Best-effort rollback.
          }
          throw err;
        }
      }) as T;
    },
  };
}

function requireDatabase(path: string): BetterSqlite3Database {
  // Dynamic require keeps Next.js bundler from tree-shaking the module out.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Database = require("better-sqlite3") as (path: string, opts?: object) => BetterSqlite3Database;
    return new (Database as unknown as new (path: string, opts?: object) => BetterSqlite3Database)(path, {});
  } catch (betterSqliteErr) {
    // Fall back to Node.js built-in node:sqlite (Node 22.5+) when better-sqlite3 native bindings are unavailable.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { DatabaseSync } = require("node:sqlite") as {
        DatabaseSync: new (path: string) => BetterSqlite3Database;
      };
      return wrapNodeSqlite(new DatabaseSync(path));
    } catch {
      throw betterSqliteErr;
    }
  }
}

// ---------------------------------------------------------------------------
// Row type returned by better-sqlite3 queries
// ---------------------------------------------------------------------------

interface SAFRow {
  message_id: string;
  destination: string;
  stored_at: string;
  expires_at: string;
  attempt_count: number;
  max_attempts: number;
  state: string;
  payload: Buffer | Uint8Array;
}

// ---------------------------------------------------------------------------
// SQLiteSAFQueue
// ---------------------------------------------------------------------------

export class SQLiteSAFQueue implements PersistentMessageQueue {
  private readonly db: BetterSqlite3Database;
  private readonly maxSize: number;

  // Prepared statement cache.
  private readonly stmtInsert: BetterSqlite3Database;
  private readonly stmtListByState: BetterSqlite3Database;
  private readonly stmtUpdate: BetterSqlite3Database;
  private readonly stmtUpdateStateOnly: BetterSqlite3Database;
  private readonly stmtUpdateCountOnly: BetterSqlite3Database;
  private readonly stmtRemove: BetterSqlite3Database;
  private readonly stmtCountPending: BetterSqlite3Database;
  private readonly stmtOldestPending: BetterSqlite3Database;
  private readonly stmtDeleteOldest: BetterSqlite3Database;
  private readonly stmtPurgeExpired: BetterSqlite3Database;
  private readonly stmtCountAll: BetterSqlite3Database;
  private readonly stmtCountPendingOnly: BetterSqlite3Database;
  private readonly stmtHas: BetterSqlite3Database;

  constructor(dbPath: string, maxSize = 500) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new Error("SQLiteSAFQueue maxSize must be a positive integer");
    }
    this.maxSize = maxSize;

    try {
      this.db = requireDatabase(dbPath);
    } catch (err) {
      throw new Error(
        `SQLiteSAFQueue: failed to open database at "${dbPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.initSchema();

    // Prepare statements once for performance.
    this.stmtInsert = this.db.prepare(`
      INSERT OR IGNORE INTO saf_queue
        (message_id, destination, stored_at, expires_at, attempt_count, max_attempts, state, payload)
      VALUES
        (@message_id, @destination, @stored_at, @expires_at, @attempt_count, @max_attempts, @state, @payload)
    `);

    this.stmtListByState = this.db.prepare(`
      SELECT * FROM saf_queue WHERE state = ? ORDER BY stored_at ASC
    `);

    this.stmtUpdate = this.db.prepare(`
      UPDATE saf_queue SET attempt_count = @attempt_count, state = @state
      WHERE message_id = @message_id
    `);

    this.stmtUpdateStateOnly = this.db.prepare(`
      UPDATE saf_queue SET state = @state WHERE message_id = @message_id
    `);

    this.stmtUpdateCountOnly = this.db.prepare(`
      UPDATE saf_queue SET attempt_count = @attempt_count WHERE message_id = @message_id
    `);

    this.stmtRemove = this.db.prepare(`
      DELETE FROM saf_queue WHERE message_id = ?
    `);

    this.stmtCountPending = this.db.prepare(`
      SELECT COUNT(*) as cnt FROM saf_queue WHERE state = 'pending'
    `);

    this.stmtOldestPending = this.db.prepare(`
      SELECT message_id FROM saf_queue WHERE state = 'pending' ORDER BY stored_at ASC LIMIT 1
    `);

    this.stmtDeleteOldest = this.db.prepare(`
      DELETE FROM saf_queue WHERE message_id = ?
    `);

    this.stmtPurgeExpired = this.db.prepare(`
      UPDATE saf_queue SET state = 'expired'
      WHERE state = 'pending' AND expires_at <= ?
    `);

    this.stmtCountAll = this.db.prepare(`
      SELECT COUNT(*) as cnt FROM saf_queue
    `);

    this.stmtCountPendingOnly = this.db.prepare(`
      SELECT COUNT(*) as cnt FROM saf_queue WHERE state = 'pending'
    `);

    this.stmtHas = this.db.prepare(`
      SELECT message_id FROM saf_queue WHERE message_id = ? LIMIT 1
    `);
  }

  // ---------------------------------------------------------------------------
  // Schema
  // ---------------------------------------------------------------------------

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS saf_queue (
        message_id    TEXT    NOT NULL PRIMARY KEY,
        destination   TEXT    NOT NULL,
        stored_at     TEXT    NOT NULL,
        expires_at    TEXT    NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts  INTEGER NOT NULL DEFAULT 5,
        state         TEXT    NOT NULL DEFAULT 'pending',
        payload       BLOB    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_saf_state ON saf_queue (state);
      CREATE INDEX IF NOT EXISTS idx_saf_expires ON saf_queue (expires_at);
    `);
  }

  // ---------------------------------------------------------------------------
  // PersistentMessageQueue implementation
  // ---------------------------------------------------------------------------

  async enqueue(entry: SAFEntry): Promise<void> {
    if (!entry.message?.messageId || !entry.destinationId) {
      throw new Error("SQLiteSAFQueue.enqueue: messageId and destinationId are required");
    }
    if (!Number.isInteger(entry.attemptCount) || entry.attemptCount < 0 ||
        !Number.isInteger(entry.maxAttempts) || entry.maxAttempts < 1) {
      throw new Error("SQLiteSAFQueue.enqueue: invalid retry counters");
    }
    if (!Number.isFinite(Date.parse(entry.message.expiresAt)) ||
        !Number.isFinite(Date.parse(entry.storedAt))) {
      throw new Error("SQLiteSAFQueue.enqueue: storedAt and expiresAt must be valid timestamps");
    }

    // Purge expired rows only under capacity pressure. This keeps the
    // explicit purgeExpired() operation observable to callers while ensuring
    // stale entries cannot permanently consume a full queue. Cleanup,
    // eviction, and insertion remain atomic.
    try {
      const insertTransaction = this.db.transaction(() => {
        if (this.stmtHas.get(entry.message.messageId)) return;
        let { cnt } = this.stmtCountPending.get() as { cnt: number };
        if (cnt >= this.maxSize) {
          this.stmtPurgeExpired.run(new Date().toISOString());
          ({ cnt } = this.stmtCountPending.get() as { cnt: number });
        }
        if (cnt >= this.maxSize) {
          const oldest = this.stmtOldestPending.get() as { message_id: string } | undefined;
          if (oldest) this.stmtDeleteOldest.run(oldest.message_id);
        }
        this.stmtInsert.run({
          message_id: entry.message.messageId,
          destination: entry.destinationId,
          stored_at: entry.storedAt,
          expires_at: entry.message.expiresAt,
          attempt_count: entry.attemptCount,
          max_attempts: entry.maxAttempts,
          state: entry.state,
          payload: this.serializeMessage(entry.message),
        });
      });
      insertTransaction();
    } catch (err) {
      throw new Error(
        `SQLiteSAFQueue.enqueue: failed to persist ${entry.message.messageId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async listByState(state: SAFEntryState): Promise<SAFEntry[]> {
    try {
      const rows = this.stmtListByState.all(state) as SAFRow[];
      return rows.map(row => this.rowToEntry(row));
    } catch (err) {
      throw new Error(
        `SQLiteSAFQueue.listByState(${state}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async update(
    messageId: string,
    patch: Partial<Pick<SAFEntry, "state" | "attemptCount">>,
  ): Promise<void> {
    try {
      if (patch.state !== undefined && patch.attemptCount !== undefined) {
        this.stmtUpdate.run({
          message_id: messageId,
          attempt_count: patch.attemptCount,
          state: patch.state,
        });
      } else if (patch.state !== undefined) {
        this.stmtUpdateStateOnly.run({ message_id: messageId, state: patch.state });
      } else if (patch.attemptCount !== undefined) {
        this.stmtUpdateCountOnly.run({ message_id: messageId, attempt_count: patch.attemptCount });
      }
    } catch (err) {
      throw new Error(
        `SQLiteSAFQueue.update(${messageId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async remove(messageId: string): Promise<void> {
    try {
      this.stmtRemove.run(messageId);
    } catch (err) {
      throw new Error(
        `SQLiteSAFQueue.remove(${messageId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async purgeExpired(): Promise<number> {
    try {
      const now = new Date().toISOString();
      const info = this.stmtPurgeExpired.run(now) as { changes: number | bigint };
      return Number(info.changes);
    } catch (err) {
      throw new Error(
        `SQLiteSAFQueue.purgeExpired: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async size(): Promise<number> {
    try {
      const { cnt } = this.stmtCountPendingOnly.get() as { cnt: number };
      return cnt;
    } catch (err) {
      throw new Error(
        `SQLiteSAFQueue.size: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Extra helpers
  // ---------------------------------------------------------------------------

  /** Close the underlying database connection. */
  close(): void {
    try {
      this.db.close();
    } catch {
      // Best-effort close.
    }
  }

  /** Return all entries regardless of state (for diagnostics and testing). */
  allEntries(): SAFEntry[] {
    const rows = this.db.prepare("SELECT * FROM saf_queue ORDER BY stored_at ASC").all() as SAFRow[];
    return rows.map(row => this.rowToEntry(row));
  }

  // ---------------------------------------------------------------------------
  // Serialization helpers
  // ---------------------------------------------------------------------------

  private serializeMessage(message: TransportMessage): Buffer {
    // Serialize the full TransportMessage to JSON.
    // Payload (Uint8Array) is base64-encoded for portability.
    const obj = {
      messageId: message.messageId,
      sourceNodeId: message.sourceNodeId,
      destinationNodeId: message.destinationNodeId,
      createdAt: message.createdAt,
      expiresAt: message.expiresAt,
      hopCount: message.hopCount,
      maxHops: message.maxHops,
      payload: Buffer.from(message.payload).toString("base64"),
    };
    return Buffer.from(JSON.stringify(obj), "utf8");
  }

  private deserializeMessage(buf: Buffer | Uint8Array): TransportMessage {
    const obj = JSON.parse(Buffer.from(buf).toString("utf8")) as {
      messageId: string;
      sourceNodeId: string;
      destinationNodeId?: string;
      createdAt: string;
      expiresAt: string;
      hopCount: number;
      maxHops: number;
      payload: string;
    };
    return {
      messageId: obj.messageId,
      sourceNodeId: obj.sourceNodeId,
      destinationNodeId: obj.destinationNodeId,
      createdAt: obj.createdAt,
      expiresAt: obj.expiresAt,
      hopCount: obj.hopCount,
      maxHops: obj.maxHops,
      payload: new Uint8Array(Buffer.from(obj.payload, "base64")),
    };
  }

  private rowToEntry(row: SAFRow): SAFEntry {
    const message = this.deserializeMessage(row.payload as Buffer);
    return {
      message,
      destinationId: row.destination,
      storedAt: row.stored_at,
      attemptCount: row.attempt_count,
      maxAttempts: row.max_attempts,
      state: row.state as SAFEntryState,
    };
  }
}
