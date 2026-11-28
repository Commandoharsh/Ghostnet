# GhostNet — Phase 8 Security + Haunted Console

This delivery adds a security foundation and a new Next.js dashboard based on the supplied haunted/Halloween visual reference.

## Added security modules

- Ed25519 signing and verification.
- X25519 static Diffie-Hellman key agreement.
- HKDF-SHA-256 session-key derivation.
- AES-256-GCM authenticated message encryption.
- Signed peer handshake offers.
- Bounded in-memory replay windows.
- In-memory node trust registry.
- Unit tests for handshake/session encryption, tamper detection, replay rejection and trust state.

Public exports: `src/lib/security/index.ts`.

## UI

A responsive Next.js App Router interface is added under `app/`. It includes Day, Night and Haunted themes, mesh overview, simulated node topology, transport status, message preview, security summary and settings.

**Important:** the dashboard intentionally labels its telemetry as simulation/sample data. This uploaded repository contained networking libraries and tests but no existing `app/`, `pages/`, components, styles or UI assets. Consequently this is a new console shell, not a wired-up replacement for an existing UI. Its message composer is a local preview and does not send packets.

## Security limitations — do not treat this as production-ready yet

1. X25519 uses long-lived identity exchange keys in this initial handshake. It does not provide forward secrecy. Add ephemeral key agreement and authenticated key rotation before production.
2. `ReplayProtection` and `NodeTrustManager` are in-memory only. Persist replay windows and trust decisions in the existing durable storage layer before relying on them across restarts.
3. The handshake authenticates a key to its claimed node ID, but does not establish out-of-band identity trust. Verify fingerprints through a trusted channel before marking a peer trusted.
4. Private-key export is intentionally not exposed in the UI. If you use `KeyManager.exportPrivateKeys`, encrypt backups with a user-controlled secret and never store raw private keys in IndexedDB/localStorage.
5. Browser Web Crypto support for Ed25519/X25519 varies. Run on a supported modern runtime and HTTPS/localhost; handle unsupported algorithms explicitly.
6. The security modules are not yet inserted into the existing mesh send/receive pipeline. Integration requires adapting the current transport message types and deciding how broadcast key distribution works. Relays should forward ciphertext without decrypting it.
7. This project remains simulation-first. The LoRa simulator does not prove RF performance or regulatory compliance.

## Run

```powershell
npm ci
npm run typecheck
npm test
npm run build
npm run dev
```

Open `http://localhost:3000`.

## Phase 8 acceptance still outstanding

- Connect `MessageAuthenticator` and `ReplayProtection` to inbound/outbound mesh processing.
- Persist peer trust and replay state.
- Add key rotation, secure backup and recovery.
- Add integration tests over simulator and LoRa packet boundaries.
- Run typecheck, complete test suite and production build in the target environment.
