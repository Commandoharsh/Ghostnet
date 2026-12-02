/**
 * Hardening — LoRa Packet Fragmentation Tests
 *
 * Tests the fragment()/Reassembler pipeline:
 *   - Single fragment when payload fits in MTU
 *   - Multi-fragment split and correct byte count
 *   - Fragment header fields (magic, version, index, total, CRC-32)
 *   - Reassembly of ordered fragments
 *   - Reassembly of out-of-order fragments
 *   - Duplicate fragment suppression
 *   - Corrupted fragment rejected (bad CRC)
 *   - Invalid magic rejected
 *   - Invalid indices rejected
 *   - Total-count consistency check
 *   - Reassembler memory bound (maxPendingMessages)
 *   - Reassembly timeout (fake clock)
 *   - isFragment discriminator
 *   - MTU too small throws
 *   - Empty payload throws
 *   - Payload too large (> FRAG_MAX_COUNT fragments) throws
 *   - crc32 accuracy
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  fragment,
  Reassembler,
  isFragment,
  crc32,
  FRAG_HEADER_SIZE,
  FRAG_MAGIC_1,
  FRAG_MAGIC_2,
  FRAG_VERSION,
  FRAG_MAX_COUNT,
} from "../../src/lib/network/fragmentation";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function randomBytes(n: number): Uint8Array {
  const buf = new Uint8Array(n);
  for (let i = 0; i < n; i++) buf[i] = (i * 37 + 13) % 256;
  return buf;
}

const MTU = 60; // small MTU for testing
const DATA_PER_FRAG = MTU - FRAG_HEADER_SIZE; // 42 bytes per fragment at MTU=60

// ---------------------------------------------------------------------------
// CRC-32
// ---------------------------------------------------------------------------

test("frag: crc32 produces consistent values", () => {
  const data = new Uint8Array([0x47, 0x4E, 0x01, 0x02]);
  const a = crc32(data);
  const b = crc32(data);
  assert.equal(a, b);
  assert.ok(a !== 0 || data.every(x => x === 0), "CRC should be non-zero for non-zero data");
});

test("frag: crc32 differs for different inputs", () => {
  const a = crc32(new Uint8Array([1, 2, 3]));
  const b = crc32(new Uint8Array([1, 2, 4]));
  assert.notEqual(a, b);
});

// ---------------------------------------------------------------------------
// fragment()
// ---------------------------------------------------------------------------

test("frag: single fragment when payload fits in MTU", () => {
  const payload = randomBytes(DATA_PER_FRAG); // exactly one fragment
  const frags = fragment("msg-id-001", payload, MTU);
  assert.equal(frags.length, 1);
  assert.equal(frags[0].byteLength, MTU);
  assert.equal(frags[0][0], FRAG_MAGIC_1);
  assert.equal(frags[0][1], FRAG_MAGIC_2);
  assert.equal(frags[0][2], FRAG_VERSION);
  assert.equal(frags[0][3], 0); // index 0
  assert.equal(frags[0][4], 1); // total 1
});

test("frag: multiple fragments for oversized payload", () => {
  const payload = randomBytes(DATA_PER_FRAG * 3 + 7); // 3 full + 1 partial
  const frags = fragment("msg-id-002", payload, MTU);
  assert.equal(frags.length, 4);
  for (let i = 0; i < 4; i++) {
    assert.equal(frags[i][3], i, `index should be ${i}`);
    assert.equal(frags[i][4], 4, `total should be 4`);
  }
});

test("frag: fragment indices are contiguous starting from 0", () => {
  const payload = randomBytes(DATA_PER_FRAG * 5);
  const frags = fragment("msg-id-003", payload, MTU);
  assert.equal(frags.length, 5);
  for (let i = 0; i < 5; i++) {
    assert.equal(frags[i][3], i);
    assert.equal(frags[i][4], 5);
  }
});

test("frag: fragment CRC-32 matches actual payload bytes", () => {
  const payload = randomBytes(DATA_PER_FRAG * 2 + 10);
  const frags = fragment("msg-id-004", payload, MTU);
  for (const frag of frags) {
    const view = new DataView(frag.buffer, frag.byteOffset, frag.byteLength);
    const storedCrc = view.getUint32(21, false);
    const actualPayload = frag.subarray(FRAG_HEADER_SIZE);
    assert.equal(storedCrc, crc32(actualPayload), "Stored CRC must match actual payload CRC");
  }
});

test("frag: reassembled payload equals original", () => {
  const payload = randomBytes(DATA_PER_FRAG * 3 + 20);
  const frags = fragment("reassemble-test", payload, MTU);
  const reassembler = new Reassembler();
  let result: Uint8Array | null = null;
  for (const frag of frags) {
    const r = reassembler.accept(frag);
    if (r && r.done) result = r.payload;
  }
  assert.ok(result !== null, "Reassembled payload must not be null");
  assert.deepEqual(Array.from(result!), Array.from(payload));
});

test("frag: throws on empty payload", () => {
  assert.throws(() => fragment("x", new Uint8Array(0), MTU), /empty/i);
});

test("frag: throws when MTU is too small to fit header", () => {
  assert.throws(() => fragment("x", randomBytes(10), FRAG_HEADER_SIZE), /MTU.*too small/i);
});

test("frag: throws when payload produces too many fragments", () => {
  // Need > FRAG_MAX_COUNT fragments: (FRAG_MAX_COUNT+1) * DATA_PER_FRAG bytes
  const bigPayload = randomBytes((FRAG_MAX_COUNT + 1) * DATA_PER_FRAG);
  assert.throws(() => fragment("x", bigPayload, MTU), /exceeds the maximum/i);
});

// ---------------------------------------------------------------------------
// isFragment()
// ---------------------------------------------------------------------------

test("frag: isFragment returns true for valid fragment magic", () => {
  const frag = fragment("id-disc", randomBytes(10), MTU)[0];
  assert.equal(isFragment(frag), true);
});

test("frag: isFragment returns false for non-fragment data", () => {
  // GhostNet codec magic (GN, not GF)
  const buf = new Uint8Array([0x47, 0x4E, 0x01, 0x00, 0x05]);
  assert.equal(isFragment(buf), false);
});

test("frag: isFragment returns false for short buffer", () => {
  assert.equal(isFragment(new Uint8Array([0x47, 0x46])), false);
});

// ---------------------------------------------------------------------------
// Reassembler
// ---------------------------------------------------------------------------

test("frag: reassembler accepts out-of-order fragments", () => {
  const payload = randomBytes(DATA_PER_FRAG * 3);
  const frags = fragment("ooo-test", payload, MTU);
  const reassembler = new Reassembler();

  // Send in reverse order.
  let result: Uint8Array | null = null;
  for (let i = frags.length - 1; i >= 0; i--) {
    const r = reassembler.accept(frags[i]);
    if (r && r.done) result = r.payload;
  }
  assert.ok(result !== null, "Must reassemble out-of-order fragments");
  assert.deepEqual(Array.from(result!), Array.from(payload));
});

test("frag: reassembler suppresses duplicate fragments", () => {
  const payload = randomBytes(DATA_PER_FRAG * 2);
  const frags = fragment("dup-test", payload, MTU);
  const reassembler = new Reassembler();

  // Send fragment 0 twice.
  const r1 = reassembler.accept(frags[0]);
  const r2 = reassembler.accept(frags[0]); // duplicate

  assert.ok(!r1 || !r1.done, "Should not be done after first fragment");
  assert.ok(r2 !== null && !r2.done, "Duplicate must return {done:false}, not null");

  // Send fragment 1 — now complete.
  const r3 = reassembler.accept(frags[1]);
  assert.ok(r3 !== null && r3.done, "Must complete after all unique fragments received");
});

test("frag: corrupted fragment (bad CRC) is rejected", () => {
  const payload = randomBytes(DATA_PER_FRAG + 5);
  const frags = fragment("crc-test", payload, MTU);

  // Flip a byte in the payload area of fragment 0.
  const corrupted = new Uint8Array(frags[0]);
  corrupted[FRAG_HEADER_SIZE + 2] ^= 0xff;

  const reassembler = new Reassembler();
  const r = reassembler.accept(corrupted);
  assert.equal(r, null, "Corrupted fragment must be rejected (null)");
});

test("frag: invalid magic bytes cause rejection", () => {
  const payload = randomBytes(DATA_PER_FRAG);
  const frags = fragment("magic-test", payload, MTU);
  const bad = new Uint8Array(frags[0]);
  bad[0] = 0x00; // break magic byte 1

  const reassembler = new Reassembler();
  const r = reassembler.accept(bad);
  assert.equal(r, null, "Bad magic must be rejected");
});

test("frag: fragment with index >= total is rejected", () => {
  const frag = fragment("idx-test", randomBytes(10), MTU)[0];
  // Manually set index = total (invalid).
  const bad = new Uint8Array(frag);
  bad[3] = bad[4]; // index = total

  const reassembler = new Reassembler();
  const r = reassembler.accept(bad);
  assert.equal(r, null, "Fragment with index >= total must be rejected");
});

test("frag: inconsistent total count triggers rejection", () => {
  const payload = randomBytes(DATA_PER_FRAG * 2);
  const frags = fragment("total-test", payload, MTU);
  const reassembler = new Reassembler();

  // Accept fragment 0 (total=2).
  reassembler.accept(frags[0]);

  // Create a spoofed fragment claiming total=3 for the same message ID.
  const spoofed = new Uint8Array(frags[1]);
  spoofed[4] = 3; // change total to 3
  // Recompute CRC for the modified header area — but actually we're only
  // spoofing the header, not the payload, so CRC is still valid.  The
  // consistency check fires on the total mismatch.
  const r = reassembler.accept(spoofed);
  assert.equal(r, null, "Inconsistent total count must be rejected");
});

test("frag: reassembler respects maxPendingMessages limit", () => {
  const reassembler = new Reassembler({ maxPendingMessages: 2 });
  const payload = randomBytes(DATA_PER_FRAG * 3); // 3 fragments each

  // Start sessions for 2 messages.
  const frags1 = fragment("lim-1", payload, MTU);
  const frags2 = fragment("lim-2", payload, MTU);
  const frags3 = fragment("lim-3", payload, MTU);

  // Accept first fragment of each — creates sessions.
  reassembler.accept(frags1[0]);
  reassembler.accept(frags2[0]);
  // Third session should be dropped due to capacity.
  const r = reassembler.accept(frags3[0]);
  assert.equal(r, null, "Session at capacity must reject new messages");
  assert.equal(reassembler.activeSessions(), 2);
});

test("frag: reassembly timeout discards stale sessions (fake clock)", () => {
  let fakeNow = Date.now();
  const reassembler = new Reassembler({
    reassemblyTimeoutMs: 5_000,
    now: () => fakeNow,
  });

  const payload = randomBytes(DATA_PER_FRAG * 2);
  const frags = fragment("timeout-test", payload, MTU);

  // Start session by accepting first fragment.
  reassembler.accept(frags[0]);
  assert.equal(reassembler.activeSessions(), 1);

  // Advance clock past timeout.
  fakeNow += 6_000;

  // The next accept call prunes stale sessions first.
  // Create a fresh payload so the new accept doesn't complete the old session.
  const freshFrags = fragment("fresh-after-timeout", randomBytes(DATA_PER_FRAG * 2), MTU);
  reassembler.accept(freshFrags[0]);

  // The old timed-out session must be gone; only the fresh one remains.
  assert.equal(reassembler.activeSessions(), 1);
});

test("frag: pruneTimedOut returns count of discarded sessions", () => {
  let fakeNow = Date.now();
  const reassembler = new Reassembler({
    reassemblyTimeoutMs: 1_000,
    now: () => fakeNow,
  });

  fragment("pt-1", randomBytes(DATA_PER_FRAG * 2), MTU).slice(0, 1).forEach(f => reassembler.accept(f));
  fragment("pt-2", randomBytes(DATA_PER_FRAG * 2), MTU).slice(0, 1).forEach(f => reassembler.accept(f));

  fakeNow += 2_000; // past timeout
  const pruned = reassembler.pruneTimedOut();
  assert.equal(pruned, 2);
  assert.equal(reassembler.activeSessions(), 0);
});

test("frag: single-fragment round-trip (small payload, MTU=240)", () => {
  const payload = new TextEncoder().encode("Hello GhostNet");
  const frags = fragment("small-rt", payload, 240);
  assert.equal(frags.length, 1);

  const reassembler = new Reassembler();
  const r = reassembler.accept(frags[0]);
  assert.ok(r && r.done);
  if (!r || !r.done) throw new Error("Expected the single fragment to reassemble immediately");
  assert.deepEqual(Array.from(r.payload), Array.from(payload));
});


test("frag: IDs sharing the same prefix use distinct reassembly sessions", () => {
  const reassembler = new Reassembler();
  const payload = randomBytes(DATA_PER_FRAG * 2);
  const first = fragment("message-alpha-unique", payload, MTU);
  const second = fragment("message-beta-unique", payload, MTU);

  assert.equal(reassembler.accept(first[0])?.done, false);
  assert.equal(reassembler.accept(second[0])?.done, false);
  assert.equal(reassembler.activeSessions(), 2);
});

test("frag: reassembler rejects fragments larger than configured frame limit", () => {
  const reassembler = new Reassembler({ maxFragmentBytes: MTU });
  const valid = fragment("bounded-frame", randomBytes(10), MTU)[0];
  const oversized = new Uint8Array(MTU + 1);
  oversized.set(valid);
  assert.equal(reassembler.accept(oversized), null);
});

test("frag: reassembler enforces a total buffered-byte budget", () => {
  const reassembler = new Reassembler({ maxFragmentBytes: MTU, maxBufferedBytes: 50 });
  const payload = randomBytes(DATA_PER_FRAG * 2);
  const frames = fragment("bounded-memory", payload, MTU);
  assert.equal(reassembler.accept(frames[0])?.done, false);
  assert.equal(reassembler.accept(frames[1]), null);
  assert.equal(reassembler.activeSessions(), 1);
});
