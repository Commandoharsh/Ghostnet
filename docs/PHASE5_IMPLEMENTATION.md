# GhostNet — Phase 5 Implementation Report: Store-and-Forward Messaging Engine

**Date:** 2026-11-18  
**Milestone:** Phase 5 — Store-and-Forward Engine  
**Preceding Milestone:** Phase 4 — Mesh Networking Engine  
**Base Branch:** `phase4-mesh-engine` (`39cc320`) / `main`  
**Status:** Complete & Accepted  

---

## 1. Executive Summary

Phase 5 introduces a robust, persistent **Store-and-Forward Messaging Engine** for GhostNet. Built directly on top of the Phase 4 mesh networking engine, this subsystem transforms GhostNet from a mesh network capable of forwarding messages only while direct link connectivity exists into a resilient, offline-first delay-tolerant network (DTN).

Key achievements:
- **Zero Loss during Disconnections**: Outbound and relay messages for unreachable nodes are persisted to durable storage before any transmission is attempted.
- **Strict Priority & FIFO Queuing**: Four priority levels (`CRITICAL`, `HIGH`, `NORMAL`, `LOW`) enforce deterministic processing order with strict FIFO semantics within each level.
- **Durability First**: Persistence is committed prior to in-memory queuing or network dispatch.
- **End-to-End Delivery Verification**: Acknowledges the fundamental architectural invariant that an adapter accepting a packet does not imply receipt. Only a verified end-to-end acknowledgement (`GN_ACK_V1`) establishes `DELIVERED` status.
- **Automatic Recovery**: Survives application restarts and browser crashes, restoring pending queues, pruning expired messages, and immediately retrying delivery upon peer reconnection.
- **Backward Compatibility**: Fully preserves all Phase 1–4 contracts. All 152 pre-existing tests pass with zero regressions.
- **Total Test Suite**: 199 tests passing across 21 test files in ~3.3 seconds. TypeScript typecheck (`tsc --noEmit`) and production Next.js build succeed cleanly.

---

## 2. Architecture & Design Principles

```
                              ┌─────────────────────────────────────────────────────────┐
                              │                 StoreAndForwardEngine                   │
                              └──────────────────────────┬──────────────────────────────┘
                                                         │
                        ┌────────────────────────────────┴───────────────────────────────┐
                        │                                                                │
                        ▼                                                                ▼
             ┌─────────────────────┐                                          ┌─────────────────────┐
             │    QueueManager     │                                          │   DeliveryTracker   │
             └──────────┬──────────┘                                          └──────────┬──────────┘
                        │                                                                │
        ┌───────────────┴───────────────┐                                                │
        ▼                               ▼                                                │
┌───────────────┐             ┌─────────────────────┐                                    │
│ MessageQueue  │             │   IPersistentStore  │ ◄──────────────────────────────────┘
│ (In-Memory    │             │   IndexedDB (Prod)  │ (Synchronized state & recovery)
│  CRITICAL ->  │             │   Memory (Isolated) │
│  FIFO queues) │             └─────────────────────┘
└───────┬───────┘
        │
        ▼
┌───────────────┐
│  MeshEngine   │ ───► TransportManager ───► Transport Adapters (SimulatorAdapter / Future LoRa)
└───────────────┘
```

### Architectural Principles
1. **Durability First**: Messages are written to persistent storage (`IPersistentMessageStore`) *before* being enqueued in memory or handed to transport adapters. An immediate process crash cannot cause message loss.
2. **Hop Transmission ≠ Delivery**: Hop-level transmission across an adapter only marks an originator message `PENDING` (or a relay message `FORWARDED`). Only an end-to-end ACK from the final destination establishes `DELIVERED`.
3. **No Silent In-Memory Fallback**: Production code strictly targets IndexedDB (`IndexedDBPersistentStore`). If IndexedDB is unavailable, it fails explicitly with actionable errors. Isolated in-memory storage (`MemoryPersistentStore`) is injected exclusively in tests.
4. **Transport Independence**: Pure TypeScript logic independent of physical radio hardware, operating seamlessly with `SimulatorAdapter` and ready for Phase 6 hardware adapters.

---

## 3. Module Responsibilities

The Phase 5 subsystem introduces 6 modular components under `src/lib/network/`:

| Module | File | Responsibilities |
|---|---|---|
| **Types & Contracts** | `store-and-forward-types.ts` | Priority schemas (`CRITICAL`, `HIGH`, `NORMAL`, `LOW`), lifecycle statuses, `PersistedMessage`, `DeliveryRecord`, `IPersistentMessageStore` interface, CRC32 checksum, message validation. |
| **Persistent Message Store** | `persistent-message-store.ts` | Production IndexedDB driver (`IndexedDBPersistentStore`) with schema versioning, transaction isolation, duplicate prevention, and corrupted record quarantine. Test driver (`MemoryPersistentStore`). |
| **Prioritized Queue** | `message-queue.ts` | In-memory priority queues with FIFO tie-breaking, bounded capacity, backpressure detection, priority eviction (CRITICAL/HIGH evicts oldest LOW/NORMAL), and per-destination views. |
| **Delivery Tracker** | `delivery-tracker.ts` | Tracks message lifecycle (`QUEUED` -> `PENDING` -> `FORWARDED` -> `DELIVERED` / `EXPIRED` / `FAILED`). Enforces hop-level vs end-to-end ACK distinction. Subscribable status events. |
| **Queue Manager** | `queue-manager.ts` | Coordinates durability-first insertion, status synchronization across storage and tracker, TTL pruning, and application restart recovery. |
| **Store & Forward Engine** | `store-and-forward.ts` | Outbound dispatch, destination reachability checking, exponential backoff retries, intermediate relay caching, ACK routing, and reconnection triggers. |

---

## 4. Message Lifecycle & State Transitions

A message traverses a deterministic finite state machine (FSM):

```
       [Send / Store Relay]
                 │
                 ▼
             (QUEUED) ◄───────────────┐ (Unreachable / retry scheduled)
                 │                    │
        [Attempt Dispatch]            │
                 │                    │
                 ▼                    │
             (PENDING) ───────────────┘
                 │
                 ├──────────────────────────┐
                 │                          │
        (End-to-End ACK)            (Max Retries / TTL)
                 │                          │
                 ▼                          ▼
            (DELIVERED)              (FAILED / EXPIRED)
```

1. **`QUEUED`**:
   - Message is validated, assigned CRC32 checksum, and committed to persistent storage.
   - Inserted into prioritized memory queue.
   - If destination is currently unreachable, it remains safely `QUEUED`.
2. **`PENDING`**:
   - Dispatch initiated. Attempt count incremented, last attempt timestamp updated in persistent storage.
   - Hop-level transmission succeeds on originator node. Packet is now in flight across the mesh.
3. **`FORWARDED`**:
   - An intermediate relay node successfully forwards a cached transit packet to the next hop.
4. **`DELIVERED`**:
   - Destination receives packet, consumes payload, and issues an end-to-end `GN_ACK_V1` control message.
   - Originator matches ACK with message ID. Message transitions to `DELIVERED` and is removed from active retry queues.
   - Retained in persistent store according to `deliveredRetentionMs` (or immediately deleted if set to 0).
5. **`EXPIRED`**:
   - Message TTL timestamp elapses before delivery confirmation.
   - Pruned from queue and marked `EXPIRED` in persistent storage.
6. **`FAILED`**:
   - Delivery retry attempts exceed `maxAttempts` (default 5) without receiving an ACK.

---

## 5. Persistence Strategy & IndexedDB Schema

### Schema Definition
- **Database Name:** `ghostnet-store-and-forward`
- **Object Store:** `saf_messages`
- **Primary Key:** `messageId` (string, `keyPath: "messageId"`)
- **Indexes:**
  - `status`: Index on lifecycle state (`QUEUED`, `PENDING`, `FORWARDED`, `DELIVERED`, `EXPIRED`, `FAILED`)
  - `destinationNodeId`: Index on target node identifier
  - `priority`: Index on priority tier (`CRITICAL`, `HIGH`, `NORMAL`, `LOW`)
  - `createdAt`: Index on creation timestamp
  - `expiresAt`: Index on expiration timestamp

### Transaction Safety & Error Isolation
- **Duplicate Prevention:** Uses `store.add()` inside readwrite transactions. `ConstraintError` is caught and mapped to `DuplicateRecordError`.
- **Integrity Verification:** Every record stores a CRC32 checksum of the payload. Upon read, the checksum is verified. Corrupted records trigger `CorruptedRecordError` and are quarantined without failing bulk `getAll()` queries.
- **Schema Migration:** Database open invokes `onupgradeneeded`. Supports programmatic migration functions preserving existing records across version bumps.

---

## 6. Queue Priority & Backpressure Behavior

### Priority Weights
Messages are assigned one of four discrete priorities:
1. `CRITICAL` (Weight 0 — highest priority)
2. `HIGH` (Weight 1)
3. `NORMAL` (Weight 2)
4. `LOW` (Weight 3 — lowest priority)

When `dequeue()` or `peek()` is invoked:
- All `CRITICAL` messages are dispatched before any `HIGH` message.
- Within the same priority level, messages are dispatched strictly in FIFO order based on local `enqueuedAtMs`.

### Backpressure Handling
When queue size reaches `maxCapacity`:
- If an incoming message is `CRITICAL` or `HIGH`, the queue searches for the oldest `LOW` (or `NORMAL`) message and evicts it to guarantee room for the emergency transmission. The evicted message transitions to `FAILED` with a backpressure overflow reason.
- If incoming message is equal to or lower than the existing queue contents, it is rejected with `{ accepted: false, backpressured: true }`.

---

## 7. Retry Algorithm & Reconnection Delivery

### Exponential Backoff with Jitter
When a message cannot be delivered or an ACK times out, retries are scheduled with exponential backoff:

$$\text{delay} = \min\left(\text{maxRetryDelayMs}, \text{initialRetryDelayMs} \times \text{backoffMultiplier}^{\text{attemptCount}}\right) \times (1 + \text{jitter} \times \text{random}(-1, 1))$$

- **Default Parameters:**
  - `maxAttempts`: 5
  - `initialRetryDelayMs`: 1,000 ms
  - `maxRetryDelayMs`: 60,000 ms
  - `backoffMultiplier`: 2.0
  - `jitter`: 0.1 (±10% randomization to prevent link collision / thundering herd)

### Automatic Delivery upon Reconnection
The engine listens to `MeshEngine.onNeighborChanged`:
- When a neighbor is `"added"` or `"refreshed"`, or when a route is installed in the routing table, `notifyConnectivity(nodeId)` evaluates the queue for all messages targeting that node (or routed through that node).
- Pending messages are dispatched immediately without waiting for the next periodic tick.

---

## 8. Multi-Hop Store-and-Forward (Relay Caching)

Intermediate nodes participating in multi-hop forwarding also utilize the Store-and-Forward engine:
1. Node B receives a packet from Node A addressed to Node C.
2. If Node B currently has no active route to Node C (e.g. C is offline or link degraded), Node B does not drop the packet permanently.
3. Node B persists the packet with `role: "relay"`, `status: "QUEUED"`.
4. When Node C reconnects to Node B, Node B forwards the cached packet to Node C.
5. Node C receives the packet, processes it, and routes an ACK back to Node A via Node B.
6. Node A receives the end-to-end ACK and marks its original message `DELIVERED`.

---

## 9. Security & Validation

All inbound messages to the Store-and-Forward engine undergo strict validation:
- **Identifier Validation:** `messageId`, `sourceNodeId`, and `destinationNodeId` must be non-empty strings $\le 128$ characters.
- **Loop & Self-Address Prevention:** Self-addressed messages (`sourceNodeId === destinationNodeId`) are rejected.
- **MTU Enforcement:** Payloads exceeding `maxPayloadBytes` (default 64 KB, configurable down to link MTU) are rejected.
- **TTL Bounds:** Messages with `expiresAt <= createdAt` or TTL exceeding `maxTtlMs` (default 7 days) are rejected.
- **Replay Protection:** Deduplication cache combined with persistent key constraints prevents duplicate delivery.
- **Data Integrity:** CRC32 checksums guarantee bit-level payload fidelity against storage or link corruption.

---

## 10. Verification & Test Evidence

### Complete Test Results
- **Command:** `npm test` (`tsx --test "tests/**/*.test.ts"`)
- **Total Tests Discovered:** 199
- **Total Tests Passed:** 199
- **Total Tests Failed:** 0
- **Total Duration:** ~3.3 seconds

### Suite Breakdown

| Category | Suite File | Tests | Status |
|---|---|---|---|
| **Phase 5: Persistence** | `tests/store-and-forward/persistence.test.ts` | 7 | ✔ Pass |
| **Phase 5: Queue Management** | `tests/store-and-forward/message-queue.test.ts` | 10 | ✔ Pass |
| **Phase 5: Delivery Tracking** | `tests/store-and-forward/delivery-tracker.test.ts` | 9 | ✔ Pass |
| **Phase 5: Engine Delivery** | `tests/store-and-forward/delivery.test.ts` | 5 | ✔ Pass |
| **Phase 5: Multi-Node Integration** | `tests/store-and-forward/multi-node.test.ts` | 5 | ✔ Pass |
| **Phase 5: Security & Validation** | `tests/store-and-forward/security.test.ts` | 11 | ✔ Pass |
| **Phase 4: Mesh Networking** | `tests/mesh/*.test.ts` (9 files) | 86 | ✔ Pass |
| **Phase 3: Transports & Codec** | `tests/transports/*.test.ts` (4 files) | 23 | ✔ Pass |
| **Phase 2: Offline Outbox** | `tests/offline/outbox.test.ts` | 17 | ✔ Pass |
| **Phase 3: Security & Dedup** | `tests/security/`, `tests/messaging/` | 26 | ✔ Pass |
| **Total** | **21 Test Suites** | **199** | **100% Pass** |

### Static Typecheck & Build
- `npm run typecheck` (`tsc --noEmit`): Clean exit with code 0.
- `npm run build` (`next build`): Compiled 6 routes with 0 warnings or errors.

---

## 11. Known Limitations & Phase 6 Hardware Integration

1. **Simulated Transports in Phase 5**: Phase 5 testing continues to use `SimulatorAdapter`. No physical LoRa, WebUSB, or serial hardware transports exist in Phase 5. Physical radio adapters are scheduled for Phase 6.
2. **Packet Fragmentation**: Store-and-Forward operates at the full message layer (up to 64 KB). Physical LoRa links typically enforce a 256-byte MTU, requiring packet segmentation and reassembly (scheduled for Phase 6).
3. **Cryptographic Authentication**: Node IDs remain plain strings in Phase 5. Cryptographic signature and envelope encryption (Ed25519 / ChaCha20-Poly1305) are scheduled for Phase 11.
4. **SQLite Persistence**: Production browser persistence uses IndexedDB. Server-side SQLite persistence for headless gateway nodes is scheduled for Phase 12.
