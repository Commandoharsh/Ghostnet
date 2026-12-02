# GhostNet — Phase 8 Security Audit & Post-Fix Validation Report

**Date:** 2026-12-01  
**Scope:** Post-fix verification of Phase 6/7/8 integration, comprehensive audit of `src/lib/security/`, `tests/security/`, `tests/lora/`, and integration status across `src/lib/network/` and `app/`.

---

## 1. Executive Summary

An audit of the GhostNet repository confirms that the prior test and TypeScript fixes (LoRa packet codec metadata overrides, deterministic LoRa simulator test seeding, `NodeTrustManager` fail-closed trust enforcement, and TypeScript 5.7 `BufferSource` compatibility) are in place and passing.

However, deep inspection of `src/lib/security/` and `tests/security/phase8-security.test.ts` identified **two high-severity implementation bugs**, **several medium-severity validation/robustness gaps**, **significant negative-test coverage blind spots**, and **unwired pipeline/persistence architecture**:

1. **Replay window floor bypass (`src/lib/security/replay/replay-protection.ts`)**: Sequences pruned from the 1,024-entry `seen` set (`sequence < highest - 1024`) were not checked against the window floor, allowing old sequence numbers to be replayed and accepted once `highest` advanced past `1024`.
2. **Missing sender key pinning in `SecureMessageService.open` (`src/lib/security/authentication/secure-message-service.ts`)**: `open()` checked only `this.trust.canAccept(sender.nodeId)` without verifying that `sender.signingPublicKey` and `sender.exchangePublicKey` matched the trusted record stored in `NodeTrustManager`.
3. **Additional hardening fixes applied**: Added strict payload object/nonce validation before `replay.accept` in `SecureMessageService.open`, enforced 12-byte AES-GCM IV length in `MessageDecryption.decrypt`, and made `MessageAuthenticator.verify` and `SecureHandshake.verifyOffer` fail closed (`return false`) on malformed base64/key inputs.
4. **Architectural & production-readiness gaps**: `src/lib/security/` and `src/lib/network/phase7/` are standalone libraries not yet wired into `MeshEngine`, `StoreAndForwardEngine`, `LoRaTransport`, or `app/`. Replay windows and trust registries are in-memory only, and the X25519 handshake uses static identity keys without forward secrecy.

All targeted fixes and 3 new regression test suites were applied and verified: `npm run typecheck` passes and all **288** tests pass (`npm test`). **This codebase is a simulation-first prototype and is NOT production-secure.**

---

## 2. Current Implementation Status

| Area | Location | Status | Notes |
| :--- | :--- | :--- | :--- |
| **Phase 3–5 Mesh & Store-and-Forward** | `src/lib/network/` | Implemented & unit-tested | Runs in-memory / `SimulatorAdapter` / mock stores; no cryptographic envelope integration yet. |
| **Phase 6 LoRa Transport** | `src/lib/network/lora/` | Implemented & unit-tested | Hardened 16-byte codec + CRC-16 + fragmentation + `LoRaSimulator` + `LoRaSerialAdapter` (mocked serial in tests; no physical RF validation). |
| **Phase 7 Reliability Engine** | `src/lib/network/phase7/` | Implemented & unit-tested | Standalone (`ReliabilityEngine`, `AckManager`, `RetryManager`, `DeliveryTracker`, `NodeHealthMonitor`, `RouteRecoveryCoordinator`, `PartitionRecoveryCoordinator`). Not yet wired into `MeshEngine` or `StoreAndForwardEngine`. |
| **Phase 8 Security Foundation** | `src/lib/security/` | Implemented & unit-tested | Standalone (`IdentityManager`, `KeyManager`, `MessageSignatures`, `MessageEncryption`, `MessageDecryption`, `SecureHandshake`, `MessageAuthenticator`, `ReplayProtection`, `NodeTrustManager`, `SecureMessageService`). Not yet wired into `src/lib/network/` or `app/`. |
| **Haunted Console UI** | `app/page.tsx`, `app/layout.tsx`, `app/globals.css` | Sample UI shell | Displays hardcoded telemetry and local preview composer; does not call `/api/network`, `/api/messages`, or `src/lib/security/`. Existing `app/messages/page.tsx` is unlinked and unstyled by current `app/globals.css`. |
| **Roadmap Future Phases** | `docs/ROADMAP.md` | Not started | Wi-Fi/BLE hardware adapters, local AI triage model, offline multilingual translation, OpenStreetMap/GPS, Python/FastAPI daemon, field trials. |

### Verification of Prior Fixes
1. **LoRa codec override behavior** (`tests/lora/lora-phase6.test.ts`, `src/lib/network/lora/lora-packet-codec.ts`): `makePacket` now preserves explicit `overrides.payloadLength` and `overrides.crc16` via `??`, allowing negative tests (e.g., `rejects stale payload length metadata`) to exercise `encodeLoRaPacket` validation.
2. **Deterministic LoRa simulator tests** (`tests/lora/lora-phase6.test.ts`): `LoRaSimulator` tests that assert guaranteed delivery now pass `random: () => 0.99`, eliminating deterministic drop (`random: () => 0`) and 10% distance-based link-loss flakiness.
3. **`NodeTrustManager` fail-closed trust** (`src/lib/security/trust/node-trust-manager.ts`): `canAccept(nodeId)` requires `level === "trusted"`, rejecting `"unknown"`, `"blocked"`, and unregistered nodes.
4. **TypeScript 5.7 Web Crypto compatibility** (`src/lib/security/crypto/crypto-utils.ts` and callers): `toBufferSource` ensures `Uint8Array<ArrayBuffer>` backing for Web Crypto `BufferSource` parameters.

---

## 3. Verified Security Controls

The following controls are backed by implementation inspection and passing tests (`tests/security/phase8-security.test.ts` and `tests/lora/lora-phase6.test.ts`):

- **Asymmetric Identity & Signing (`IdentityManager`, `MessageSignatures`)**: Generates Ed25519 signing keys and X25519 key-exchange keys via Web Crypto (`crypto.subtle`). `importPublicIdentity` validates `GN-[A-F0-9]{12}` format and imports both raw keys through Web Crypto.
- **Authenticated Key Exchange & KDF (`SecureHandshake`, `KeyManager`)**: Signs handshake offers (`GHOSTNET-HANDSHAKE-1`, `node`, `nonce`) with Ed25519, rejects self-session derivation (`local === remote`), derives X25519 shared secrets, and runs HKDF-SHA-256 with deterministic sorted node-ID salt and `GhostNet:<context>` info.
- **Authenticated Encryption (`MessageEncryption`, `MessageDecryption`)**: Uses AES-256-GCM with 12-byte random CSPRNG nonces, 128-bit authentication tags, and AAD binding `[messageId, sourceNodeId, destinationNodeId, sequence, createdAt]` in `SecureMessageService`. Ciphertext, nonce, tag, AAD, wrong session key, and algorithm tampering all fail decryption.
- **Message Authentication (`MessageAuthenticator`, `SecureMessageService`)**: Signs canonical `[messageId, sourceNodeId, destinationNodeId, sequence, createdAt, payload]`, verifies `message.sourceNodeId === identity.nodeId` and non-negative safe-integer `sequence`, pins `sender` public keys to `NodeTrustManager`, and rejects tampered metadata or mismatched envelope nonces before recording replay state.
- **Replay Protection (`ReplayProtection`)**: Enforces bounded per-sender sliding windows (`1024` sequence span), rejects duplicates, rejects sequences below `highest - 1024` (after fix), rejects forward jumps exceeding `maxSequenceGap`, and rejects empty senders, negative numbers, and non-integers.
- **Trust Management (`NodeTrustManager`)**: Fail-closed `canAccept` (`"trusted"` only), prevents overwriting an existing `nodeId` with a different `signingPublicKey` (`Identity key conflict`), and rejects `setLevel` for unknown nodes.
- **LoRa Packet Framing & Bounds (`LoRaPacketCodec`)**: Rejects truncated headers, wrong magic bytes, unsupported versions, unknown flags, inconsistent fragment flags, stale payload length metadata, trailing bytes, invalid hop counts (`hopCount >= maxHops`), non-integer sequence numbers, and CRC-16 mismatches.

---

## 4. Vulnerabilities or Weaknesses Discovered

### Fixed During This Audit
1. **[HIGH] Replay protection window floor bypass (`src/lib/security/replay/replay-protection.ts`)**
   - **Finding**: `accept()` evicted entries `< window.highest - 1024` from `window.seen`, but never rejected incoming sequences `< floor`. Any sequence older than `highest - 1024` could be replayed and accepted indefinitely.
   - **Status**: **Fixed** (see Section 6).
2. **[HIGH] Missing sender public-key pinning in `SecureMessageService.open` (`src/lib/security/authentication/secure-message-service.ts`)**
   - **Finding**: `open(envelope, sender, sessionKey)` checked `this.trust.canAccept(sender.nodeId)` without verifying that `sender.signingPublicKey` and `sender.exchangePublicKey` matched the pinned `NodeTrustManager` record.
   - **Status**: **Fixed** (see Section 6).
3. **[MEDIUM] Replay sequence burn & unvalidated JSON payload in `SecureMessageService.open`**
   - **Finding**: `envelope.nonce` sits outside the Ed25519 canonical signed fields; `replay.accept` previously ran before validating `envelope.encryption`, `JSON.parse(envelope.payload)`, and `candidate.nonce === envelope.nonce`. Additionally, `"null"` or primitive JSON payloads caused an unhandled `TypeError`.
   - **Status**: **Fixed** (see Section 6).
4. **[MEDIUM] Unvalidated AES-GCM IV length in `MessageDecryption.decrypt` (`src/lib/security/crypto/decryption.ts`)**
   - **Finding**: Nonce length was not checked to be 12 bytes before passing to `crypto.subtle.decrypt`.
   - **Status**: **Fixed** (see Section 6).
5. **[MEDIUM] Verifier methods threw on malformed untrusted inputs (`MessageAuthenticator.verify`, `SecureHandshake.verifyOffer`)**
   - **Finding**: Invalid base64 signatures, malformed public keys, or missing nested fields caused `atob`/`importKey` exceptions instead of returning `false` from `Promise<boolean>` verification methods.
   - **Status**: **Fixed** (see Section 6).

### Remaining Unfixed Architectural / Design Weaknesses (Out of Scope for Minimal Patch)
6. **[HIGH — Architectural] Security modules are not integrated into mesh/transport pipelines**: `MeshEngine`, `StoreAndForwardEngine`, `LoRaTransport`, `/api/messages`, and `app/page.tsx` currently process unsigned, unencrypted `TransportMessage` payloads.
7. **[HIGH — Cryptographic] Static X25519 keys & no forward secrecy**: `SecureHandshake` derives the same static AES-256-GCM key for every session between two nodes. Compromise of a node's exchange private key exposes all past and future sessions; captured `HandshakeOffer`s also have no expiration or challenge-response freshness check. Under heavy volume, a static AES-GCM key with random 96-bit nonces also has a $2^{32}$-message nonce-collision ceiling.
8. **[HIGH — Persistence] In-memory-only replay & trust state**: `ReplayProtection` and `NodeTrustManager` lose all state on restart, permitting post-restart replay of previously accepted messages and resetting block/trust decisions. Additionally, once `maxTrackedSenders` (`2048`) is reached, `ReplayProtection` evicts the least-recently-touched sender, resetting that sender's replay window.
9. **[MEDIUM — Identity] `nodeId` not bound to public key & extractable private keys**: `GN-<12 hex>` IDs are 48 random bits rather than a hash/fingerprint of `signingPublicKey`. `IdentityManager.create` marks private keys `extractable: true`, `KeyManager.exportPrivateKeys` exports unencrypted PKCS#8 material, and `KeyManager.importPrivateKeys` ignores its `identity` parameter (`void identity`) without verifying that imported private keys match `identity`'s public keys.
10. **[MEDIUM — Envelope] Outer `envelope.nonce` and `envelope.encryption` are unsigned**: `SecureMessageService.open` validates them against the signed inner `payload` (blocking tamper), but signing them directly in `MessageAuthenticator` would eliminate redundant outer metadata.
11. **[LOW — Protocol/API] `IdentityManager.importPublicIdentity` does not parse-validate `createdAt`**, and `app/api/messages/route.ts` / `app/api/network/route.ts` have no authentication or persistence.

---

## 5. Test Coverage Gaps

Before this audit, `tests/security/phase8-security.test.ts` contained only **5 tests** (~85 lines) and lacked negative coverage for:
- `ReplayProtection` window eviction floor (`< highest - 1024`), empty sender, negative/non-integer sequences. *(Added in this audit.)*
- `SecureMessageService.open` rejecting unknown senders, key-impersonating senders claiming a trusted `nodeId`, tampered metadata (`destinationNodeId`, `nonce`), malformed JSON payloads (`"null"`), and verifying that outer header tampering does not burn replay sequence numbers. *(Added in this audit.)*
- Direct `MessageDecryption` failures (wrong session key, AAD mismatch, non-12-byte nonce, unsupported algorithm). *(Added in this audit.)*
- `MessageAuthenticator` and `SecureHandshake` negative/malformed cases (mismatched `nodeId`, negative sequence, bad base64, wrong protocol, tampered offer, self-handshake). *(Added in this audit.)*
- `NodeTrustManager` unregistered `canAccept`, unknown `setLevel`, and `Identity key conflict` errors. *(Added in this audit.)*
- `IdentityManager.importPublicIdentity` invalid shapes and `KeyManager.exportPrivateKeys`/`importPrivateKeys` roundtrip. *(Added in this audit.)*

**Remaining Test Gaps (Requires Future Integration Phase):**
- No tests for `ReplayProtection` `maxTrackedSenders` eviction behavior under sender flooding.
- No end-to-end tests passing `SecureEnvelope` payloads through `MeshEngine`, `StoreAndForwardEngine`, `LoRaFragmentation`/`LoRaReassembler`, or `LoRaSimulator`.
- No tests for `ReliabilityEngine` (`src/lib/network/phase7/`) integrated with live `MeshEngine` / `StoreAndForwardEngine` instances.
- No UI / API integration tests for `app/page.tsx`, `app/messages/page.tsx`, or `/api/*` routes.

---

## 6. Fixes Applied

Minimal, targeted fixes applied during this audit:

1. **`src/lib/security/replay/replay-protection.ts`**: Reject `sequence < Math.max(0, window.highest - 1024)` before checking `window.seen` so pruned historical sequence numbers can never be replayed.
2. **`src/lib/security/authentication/secure-message-service.ts`**:
   - Pin `sender.signingPublicKey` and `sender.exchangePublicKey` against `this.trust.get(sender.nodeId)?.identity`.
   - Validate `envelope.encryption`, parse/validate `envelope.payload` shape, and verify `candidate.nonce === envelope.nonce` **before** calling `this.replay.accept`.
3. **`src/lib/security/crypto/decryption.ts`**: Enforce `iv.length === 12` before calling `crypto.subtle.decrypt`.
4. **`src/lib/security/authentication/message-authenticator.ts` & `secure-handshake.ts`**: Wrap base64 decoding and Web Crypto key import in `try/catch` and check structural fields so `verify` / `verifyOffer` return `false` cleanly on malformed untrusted inputs.
5. **`tests/security/phase8-security.test.ts`**: Added 3 comprehensive regression test suites covering the above vulnerabilities and negative cryptographic/validation paths.

---

## 7. Verification Results

Commands executed after the final edit:

- **`npm run typecheck`** (`tsc --noEmit`): **Passed** (exit code `0`, 0 errors).
- **`npm test`** (`tsx --test "tests/**/*.test.ts"`): **Passed — 288 tests, 288 passed, 0 failed** (up from 285 with 3 new security regression test suites).
- **Previously verified baseline** (before audit edits): 5 consecutive runs of `tests/lora/lora-phase6.test.ts` passed (`0` failures).
- **Important caveat**: All networking and LoRa tests run against in-memory/simulated transports (`SimulatorAdapter`, `LoRaSimulator`, `MockSerialPort`) and Node `webcrypto`, **not** physical ESP32/SX1262 hardware, real RF channels, or multi-device browsers.

---

## 8. Remaining Limitations

- **Simulation-only verification**: Radio range, RSSI/SNR, serial framing, and mesh hops are simulated; no RF performance, interference, or regulatory duty-cycle compliance is proven.
- **No end-to-end security on the wire yet**: Mesh and outbox traffic remain unencrypted/unsigned until integrated.
- **No forward secrecy or durable security state**: Restarting a node clears replay protection and trust state; static X25519 session keys lack ephemeral key exchange and rotation.
- **Prototype UI**: `app/page.tsx` shows static/sample data and a local preview composer; `app/messages/page.tsx` lacks styles in the current `app/globals.css`.

---

## 9. Recommended Next Milestone

**Milestone: End-to-End Phase 7 & 8 Runtime Integration (Before Any New Roadmap Features)**

1. **Wire `src/lib/security/` into `MeshEngine` / `StoreAndForwardEngine`**:
   - Wrap application payloads in `SecureEnvelope` on send, verify/decrypt on final delivery, and forward ciphertext opaquely at relay hops.
   - Include `envelope.nonce` and `envelope.encryption` inside the signed canonical transcript (or omit duplicate outer fields).
2. **Persist security state & strengthen key lifecycle**:
   - Back `NodeTrustManager` and `ReplayProtection` with durable storage (`PersistentMessageStore` / IndexedDB / SQLite).
   - Upgrade `SecureHandshake` to ephemeral X25519 key agreement (signed by long-term Ed25519 identity keys) for forward secrecy and handshake freshness, add key rotation, and verify key-pair ownership in `KeyManager.importPrivateKeys`.
3. **Wire `ReliabilityEngine` (`src/lib/network/phase7/`) and live UI**:
   - Connect `ReliabilityEngine` into `MeshEngine` / `StoreAndForwardEngine`, bind `app/page.tsx` to live API/engine snapshots, and restore styling/navigation for `app/messages/page.tsx`.
4. **Add end-to-end integration tests**:
   - Test signed/encrypted multi-hop delivery, replay across simulated restarts, untrusted relay forwarding, and LoRa fragmentation/reassembly with `SecureEnvelope` + `ReliabilityEngine`.
