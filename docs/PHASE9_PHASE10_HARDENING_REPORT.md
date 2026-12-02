# GhostNet Phase 9–10 Hardening Report

**Scope:** Follow-up hardening of the Phase 9 reliable-delivery and Phase 10 LoRa/serial transport implementation.

**Status:** Code changes and focused tests implemented. Full-project verification remains pending in the user's normal development environment because the uploaded archive did not contain installed dependencies and dependency installation did not complete in this execution environment.

## 1. Changes implemented

### 1.1 Exponential retry hardening

File: `src/lib/network/retry-manager.ts`

- Exponential backoff now uses each message's configured `retryIntervalMs` as its base.
- Backoff is capped at `maxDelayMs`, including jitter.
- Configuration and per-message retry values are validated.
- Adapter exceptions are treated as failed attempts rather than aborting the retry tick.
- Invalid callback results and exceptions from exhaustion observers are isolated.
- Overlapping timer ticks are prevented so a slow adapter call cannot cause concurrent duplicate retries.
- Scheduler callbacks catch unexpected failures and do not leave an unhandled rejected promise.

### 1.2 SQLite SAF queue hardening

File: `src/lib/network/sqlite-saf-queue.ts`

- Queue capacity is validated at construction.
- Enqueued entries are checked for required identifiers, valid timestamps, and valid retry counters.
- Expired pending rows are purged before capacity is evaluated.
- Oldest-entry eviction and insertion now run in one SQLite transaction, preventing an eviction without a corresponding insert if the write fails.
- Existing serialization format and `PersistentMessageQueue` contract are preserved.

### 1.3 Fragmentation and reassembly

File: `src/lib/network/fragmentation.ts`

- Fragment header now carries a 64-bit message-ID fingerprint instead of a truncated message-ID prefix, reducing accidental session collisions for IDs sharing the same prefix.
- Fragment header size is now 26 bytes; payload capacity per frame is reduced accordingly.
- Fragmenter validates message IDs and MTU values.
- Reassembler validates configuration, limits individual frame size, and enforces a total buffered-payload byte budget in addition to the pending-session limit and timeout.
- Existing CRC-32, duplicate suppression, out-of-order assembly, and timeout behavior are retained.

### 1.4 LoRa adapter integration

File: `src/lib/network/adapters/serial-transport.ts`

- Complete GhostNet packets are encoded before being split into radio-MTU-sized frames.
- Oversized packets are fragmented and sent sequentially.
- Incoming fragments are reassembled before GhostNet packet decoding and delivery.
- Fragment reassembly limits follow the adapter's configured MTU.
- Unterminated serial input is bounded to prevent unbounded line-buffer growth.
- Adapter shutdown closes the driver even if its `isOpen` flag is already false.
- Reconnect attempts are serialized and cancelled if the adapter is stopped during the reconnect delay.

### 1.5 Real serial driver lifecycle

File: `src/lib/network/adapters/real-serial-driver.ts`

- Port path and baud rate are validated.
- Open failure handling is settled once and clears stale driver state.
- Partially opened native ports are closed best-effort.
- A stale native port reference is closed before a subsequent open attempt.

## 2. Tests added or updated

- `tests/hardening/exponential-backoff.test.ts`: adapter exception isolation and per-message retry base.
- `tests/hardening/fragmentation.test.ts`: fingerprint collision avoidance, maximum frame size, total buffered-byte limit, and updated CRC header offset.
- `tests/hardening/sqlite-saf-queue.test.ts`: corrected asynchronous restart test so assertions complete before the test exits.
- `tests/phase10/serial-transport.test.ts`: oversized packet fragmentation and inbound fragment reassembly through the LoRa adapter.

## 3. Focused verification performed

A focused TypeScript compile was run for the changed network modules and relevant tests using the globally available TypeScript compiler with temporary ambient declarations because this archive's `node_modules` installation was incomplete.

**Focused test execution:**

- Exponential backoff tests: included.
- Fragmentation/reassembly tests: included.
- LoRa serial transport tests: included.
- Result: **60 passed, 0 failed**.

The 60 tests were compiled to a temporary output directory and executed with Node's built-in test runner. They cover the modified retry, fragmentation, and serial-adapter behavior.

## 4. Verification not completed

The following have **not** been verified in this environment:

- Full `npm test` suite.
- Full `npm run typecheck` across the Next.js application.
- `npm run build`.
- SQLite runtime tests using the native `better-sqlite3` addon.
- RealSerialDriver runtime tests using the native `serialport` addon.
- Physical LoRa radio transmission/reception.

An `npm ci` attempt did not complete, and the unpacked `node_modules` directory did not contain the required installed package/type files. This is an environment limitation, not evidence that the full project passes.

## 5. Important protocol compatibility note

The fragmentation header changed from 18 bytes to 26 bytes and the fragment protocol version was incremented to v2. Both ends of a fragmented LoRa link must support v2. Older builds that use the v1 18-byte header will not interoperate with v2 fragments. Unfragmented GhostNet packets retain their existing packet codec format. The 64-bit message-ID fingerprint is for session separation, not cryptographic authentication; CRC-32 detects accidental corruption, while message authenticity must come from the existing message-security layer.

## 6. Remaining work

1. In the normal project environment, run `npm ci` and then `npm run typecheck`, `npm test`, and `npm run build`.
2. Confirm the SQLite queue persistence/restart tests on the installed native SQLite addon.
3. Confirm RealSerialDriver tests against the installed serialport package and a virtual serial port.
4. Perform a physical two-device LoRa test before claiming hardware verification.
5. Consider protocol version negotiation or explicit fragmentation-version compatibility if mixed-version devices must communicate.

## 7. Hardware disclaimer

No physical LoRa hardware was available during this work. The serial driver and LoRa adapter have only been assessed through code-level checks and simulated/focused tests. Physical RF communication, range, RSSI/SNR behavior, radio parameter compatibility, and real-world packet loss remain unverified.
