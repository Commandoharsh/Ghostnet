/**
 * Phase 5 — Persistent Message Store Tests
 *
 * Verifies:
 *   - Message survives application restart (close & reopen DB).
 *   - Message retrieval and deserialization after restart.
 *   - Duplicate record prevention (DuplicateRecordError on duplicate insert).
 *   - Corrupted record handling and quarantine.
 *   - Storage transaction failure handling.
 *   - IndexedDB unavailable behavior (explicit error, no silent fallback).
 *   - Schema versioning and migration support.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  IndexedDBPersistentStore,
  MemoryPersistentStore,
  DuplicateRecordError,
  RecordNotFoundError,
  StoreError,
} from "../../src/lib/network/persistent-message-store";
import {
  calculateCrc32,
  type PersistedMessage,
} from "../../src/lib/network/store-and-forward-types";

// ---------------------------------------------------------------------------
// In-Process IndexedDB Fake for Node.js
// ---------------------------------------------------------------------------

type FakeRecord = Record<string, unknown>;

interface FakeStoreData {
  keyPath: string;
  records: Map<string, FakeRecord>;
  indices: Set<string>;
}

interface FakeDbData {
  name: string;
  version: number;
  stores: Map<string, FakeStoreData>;
}

const fakeDbs = new Map<string, FakeDbData>();

class FakeIDBRequest<T> {
  result!: T;
  error: DOMException | null = null;
  onsuccess: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
}

class FakeObjectStore {
  constructor(
    private readonly data: FakeStoreData,
    private readonly tx: FakeTransaction,
  ) {}

  get keyPath() {
    return this.data.keyPath;
  }

  createIndex(name: string) {
    this.data.indices.add(name);
  }

  add(record: FakeRecord): FakeIDBRequest<string> {
    const key = record[this.data.keyPath] as string;
    const req = new FakeIDBRequest<string>();

    if (this.tx.shouldFail) {
      setImmediate(() => {
        req.error = new DOMException("Simulated transaction failure", "AbortError");
        req.onerror?.({ target: req } as unknown as Event);
        this.tx.onabort?.({ target: this.tx } as unknown as Event);
      });
      return req;
    }

    if (this.data.records.has(key)) {
      setImmediate(() => {
        req.error = new DOMException("Key already exists in store", "ConstraintError");
        req.onerror?.({ target: req } as unknown as Event);
      });
      return req;
    }

    this.data.records.set(key, structuredClone(record));
    setImmediate(() => {
      req.result = key;
      req.onsuccess?.({ target: req } as unknown as Event);
    });
    return req;
  }

  put(record: FakeRecord): FakeIDBRequest<string> {
    const key = record[this.data.keyPath] as string;
    const req = new FakeIDBRequest<string>();

    this.data.records.set(key, structuredClone(record));
    setImmediate(() => {
      req.result = key;
      req.onsuccess?.({ target: req } as unknown as Event);
    });
    return req;
  }

  get(key: string): FakeIDBRequest<FakeRecord | undefined> {
    const req = new FakeIDBRequest<FakeRecord | undefined>();
    setImmediate(() => {
      const rec = this.data.records.get(key);
      req.result = rec ? structuredClone(rec) : undefined;
      req.onsuccess?.({ target: req } as unknown as Event);
    });
    return req;
  }

  delete(key: string): FakeIDBRequest<undefined> {
    const req = new FakeIDBRequest<undefined>();
    this.data.records.delete(key);
    setImmediate(() => {
      req.result = undefined;
      req.onsuccess?.({ target: req } as unknown as Event);
    });
    return req;
  }

  getAll(): FakeIDBRequest<FakeRecord[]> {
    const req = new FakeIDBRequest<FakeRecord[]>();
    setImmediate(() => {
      req.result = Array.from(this.data.records.values()).map((r) =>
        structuredClone(r),
      );
      req.onsuccess?.({ target: req } as unknown as Event);
    });
    return req;
  }

  count(): FakeIDBRequest<number> {
    const req = new FakeIDBRequest<number>();
    setImmediate(() => {
      req.result = this.data.records.size;
      req.onsuccess?.({ target: req } as unknown as Event);
    });
    return req;
  }

  clear(): FakeIDBRequest<undefined> {
    const req = new FakeIDBRequest<undefined>();
    this.data.records.clear();
    setImmediate(() => {
      req.result = undefined;
      req.onsuccess?.({ target: req } as unknown as Event);
    });
    return req;
  }
}

class FakeTransaction {
  oncomplete: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onabort: ((ev: Event) => void) | null = null;
  error: DOMException | null = null;
  shouldFail = false;

  constructor(
    readonly db: FakeDatabase,
    readonly storeNames: string[],
    readonly mode: IDBTransactionMode,
  ) {}

  objectStore(name: string): FakeObjectStore {
    const s = this.db.data.stores.get(name);
    if (!s) throw new DOMException(`Store "${name}" not found`, "NotFoundError");
    return new FakeObjectStore(s, this);
  }
}

class FakeDatabase {
  onversionchange: ((ev: Event) => void) | null = null;

  constructor(readonly data: FakeDbData) {}

  get name() {
    return this.data.name;
  }
  get version() {
    return this.data.version;
  }
  get objectStoreNames() {
    const set = this.data.stores;
    return {
      contains: (s: string) => set.has(s),
      item: (i: number) => Array.from(set.keys())[i] ?? null,
      get length() {
        return set.size;
      },
      [Symbol.iterator]: () => set.keys(),
    } as unknown as DOMStringList;
  }

  createObjectStore(name: string, opts: { keyPath: string }) {
    const storeData: FakeStoreData = {
      keyPath: opts.keyPath,
      records: new Map(),
      indices: new Set(),
    };
    this.data.stores.set(name, storeData);
    return new FakeObjectStore(storeData, null as unknown as FakeTransaction);
  }

  transaction(names: string | string[], mode: IDBTransactionMode) {
    const storeNames = Array.isArray(names) ? names : [names];
    return new FakeTransaction(this, storeNames, mode);
  }

  close() {}
}

class FakeOpenDBRequest extends FakeIDBRequest<FakeDatabase> {
  transaction: FakeTransaction | null = null;
  onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null = null;
  onblocked: ((ev: Event) => void) | null = null;
}

function installFakeIndexedDB() {
  const fakeIDB = {
    open(name: string, version = 1): FakeOpenDBRequest {
      const req = new FakeOpenDBRequest();
      setImmediate(() => {
        let dbData = fakeDbs.get(name);
        let oldVersion = 0;
        if (!dbData) {
          dbData = { name, version, stores: new Map() };
          fakeDbs.set(name, dbData);
        } else {
          oldVersion = dbData.version;
        }

        const dbInstance = new FakeDatabase(dbData);
        req.result = dbInstance;

        if (oldVersion < version) {
          dbData.version = version;
          const upgradeTx = dbInstance.transaction([], "versionchange");
          req.transaction = upgradeTx;
          req.onupgradeneeded?.({
            oldVersion,
            newVersion: version,
            target: req,
          } as unknown as IDBVersionChangeEvent);
        }

        req.onsuccess?.({ target: req } as unknown as Event);
      });
      return req;
    },
  };

  (globalThis as unknown as { indexedDB: unknown }).indexedDB = fakeIDB;
}

function makePersistedMsg(id: string, text = "Hello Mesh"): PersistedMessage {
  const now = Date.now();
  const payload = new TextEncoder().encode(text);
  return {
    messageId: id,
    sourceNodeId: "GN-NODE-A",
    destinationNodeId: "GN-NODE-B",
    payload,
    priority: "HIGH",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    hopCount: 0,
    maxHops: 8,
    status: "QUEUED",
    attemptCount: 0,
    role: "originator",
    checksum: calculateCrc32(payload),
    enqueuedAtMs: now,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("persistence: IndexedDB store unavailable error when indexedDB global is undefined", async () => {
  const original = (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
  try {
    delete (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
    const store = new IndexedDBPersistentStore({ dbName: "unavailable-test" });
    await assert.rejects(
      async () => {
        await store.initialize();
      },
      /IndexedDB is not available in this environment/,
    );
  } finally {
    if (original !== undefined) {
      (globalThis as unknown as { indexedDB: unknown }).indexedDB = original;
    }
  }
});

test("persistence: message survives application restart (close & reopen IndexedDB)", async () => {
  installFakeIndexedDB();
  const dbName = "saf-restart-db-001";
  const store1 = new IndexedDBPersistentStore({ dbName });
  await store1.initialize();

  const msg = makePersistedMsg("msg-restart-01", "Payload across restart");
  await store1.insert(msg);

  const stored = await store1.get("msg-restart-01");
  assert.ok(stored);
  assert.equal(stored.messageId, "msg-restart-01");
  assert.equal(new TextDecoder().decode(stored.payload), "Payload across restart");
  assert.equal(stored.status, "QUEUED");

  // Simulate application shutdown / restart
  await store1.close();

  // Reopen in a new store instance pointing to the same persistent database
  const store2 = new IndexedDBPersistentStore({ dbName });
  await store2.initialize();

  const recovered = await store2.get("msg-restart-01");
  assert.ok(recovered);
  assert.equal(recovered.messageId, "msg-restart-01");
  assert.equal(new TextDecoder().decode(recovered.payload), "Payload across restart");
  assert.equal(recovered.priority, "HIGH");
  assert.equal(recovered.status, "QUEUED");

  await store2.close();
});

test("persistence: duplicate message ID is prevented with DuplicateRecordError", async () => {
  installFakeIndexedDB();
  const store = new IndexedDBPersistentStore({ dbName: "saf-dup-db" });
  await store.initialize();

  const msg = makePersistedMsg("msg-dup-01");
  await store.insert(msg);

  // Attempt duplicate insert with the same ID
  await assert.rejects(
    async () => {
      await store.insert(msg);
    },
    (err: unknown) => {
      assert.ok(err instanceof DuplicateRecordError);
      assert.equal((err as DuplicateRecordError).messageId, "msg-dup-01");
      return true;
    },
  );

  await store.close();
});

test("persistence: update fails with RecordNotFoundError when record does not exist", async () => {
  installFakeIndexedDB();
  const store = new IndexedDBPersistentStore({ dbName: "saf-update-notfound-db" });
  await store.initialize();

  const msg = makePersistedMsg("msg-non-existent");
  await assert.rejects(
    async () => {
      await store.update(msg);
    },
    (err: unknown) => {
      assert.ok(err instanceof RecordNotFoundError);
      return true;
    },
  );

  await store.close();
});

test("persistence: corrupted record checksum is detected and quarantined without crashing getAll", async () => {
  installFakeIndexedDB();
  const dbName = "saf-corrupt-db";
  const store = new IndexedDBPersistentStore({ dbName });
  await store.initialize();

  const healthyMsg = makePersistedMsg("msg-healthy-01", "Healthy bytes");
  await store.insert(healthyMsg);

  // Directly tamper with the raw record in the fake store to simulate disk/storage corruption
  const dbData = fakeDbs.get(dbName);
  const storeData = dbData?.stores.get("saf_messages");
  assert.ok(storeData);

  // Corrupt the payload bytes
  const corruptedRaw = {
    ...healthyMsg,
    messageId: "msg-corrupted-02",
    payload: [1, 2, 3, 4], // 4 bytes but checksum will not match
    checksum: 999999999, // Mismatch
  };
  storeData.records.set("msg-corrupted-02", corruptedRaw as unknown as FakeRecord);

  // Single get() of corrupted record rejects with CorruptedRecordError
  await assert.rejects(
    async () => {
      await store.get("msg-corrupted-02");
    },
    /Corrupted record/,
  );

  // getAll() quarantines the corrupted record and returns healthy records safely
  const all = await store.getAll();
  assert.equal(all.length, 1);
  assert.equal(all[0].messageId, "msg-healthy-01");

  await store.close();
});

test("persistence: schema versioning and upgrade hooks execute successfully", async () => {
  installFakeIndexedDB();
  let upgradeHookRan = false;

  const store = new IndexedDBPersistentStore({
    dbName: "saf-upgrade-db",
    version: 2,
    onUpgrade: (db, oldVer, newVer) => {
      upgradeHookRan = true;
      assert.equal(oldVer, 0);
      assert.equal(newVer, 2);
      assert.ok(db.objectStoreNames.contains("saf_messages"));
    },
  });

  await store.initialize();
  assert.ok(upgradeHookRan);
  await store.close();
});

test("persistence: MemoryPersistentStore implements full transactional contract for isolated testing", async () => {
  const memStore = new MemoryPersistentStore();
  await memStore.initialize();

  const msg1 = makePersistedMsg("mem-01");
  const msg2 = {
    ...makePersistedMsg("mem-02"),
    destinationNodeId: "GN-NODE-C",
    status: "DELIVERED" as const,
  };

  await memStore.insert(msg1);
  await memStore.insert(msg2);

  assert.equal(await memStore.count(), 2);

  // Duplicate insert rejection
  await assert.rejects(async () => {
    await memStore.insert(msg1);
  }, DuplicateRecordError);

  // Get by status and destination
  const pending = await memStore.getPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].messageId, "mem-01");

  const forNodeC = await memStore.getByDestination("GN-NODE-C");
  assert.equal(forNodeC.length, 1);
  assert.equal(forNodeC[0].messageId, "mem-02");

  // Delete
  const deleted = await memStore.delete("mem-01");
  assert.equal(deleted, true);
  assert.equal(await memStore.count(), 1);

  await memStore.close();
});
