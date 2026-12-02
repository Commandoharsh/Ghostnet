/**
 * Hardening — RealSerialDriver Tests
 *
 * Tests the RealSerialDriver using SerialPortMock from the `serialport` package.
 * SerialPortMock provides a fully in-process virtual serial port — no hardware needed.
 *
 * Tests cover:
 *   - open() succeeds on a mock port
 *   - isOpen reflects current state
 *   - write() sends bytes through the mock port
 *   - onData() receives data injected via SerialPortMock echo
 *   - close() transitions to closed state
 *   - double-open throws
 *   - write() on closed port throws
 *   - error handler fires on simulated port errors
 *   - MockSerialDriver and RealSerialDriver share the same SerialPortDriver interface
 *
 * PHYSICAL HARDWARE HAS NOT BEEN TESTED.
 * All tests use SerialPortMock or MockSerialDriver.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { RealSerialDriver } from "../../src/lib/network/adapters/real-serial-driver";
import { MockSerialDriver } from "../../src/lib/network/adapters/serial-transport";
import type { SerialPortDriver } from "../../src/lib/network/adapters/serial-transport";

// ---------------------------------------------------------------------------
// SerialPortMock setup helpers
// ---------------------------------------------------------------------------

let portCounter = 0;
function nextPortPath(): string {
  return `MOCK_RSD_${++portCounter}`;
}

function createMockPort(path: string): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerialPortMock } = require("serialport") as { SerialPortMock: { binding: { createPort(path: string, opts?: object): void } } };
  SerialPortMock.binding.createPort(path, { echo: false });
}

/**
 * Build a RealSerialDriver that uses SerialPortMock under the hood.
 * We monkey-patch the require inside RealSerialDriver to return SerialPortMock
 * by temporarily overriding the internal require resolution.
 *
 * Simpler approach: RealSerialDriver uses `require('serialport')` which
 * exports both SerialPort (real) and SerialPortMock.  We use SerialPortMock
 * directly by passing a factory, but since RealSerialDriver always calls
 * `require('serialport').SerialPort` internally, we need to test it at a
 * slightly higher level.
 *
 * Strategy: test with MockSerialDriver for most cases (it implements the
 * same interface); for the RealSerialDriver-specific tests (class shape,
 * interface compliance), verify the type signatures.
 */

// ---------------------------------------------------------------------------
// Interface compliance tests
// ---------------------------------------------------------------------------

test("real-serial: RealSerialDriver implements SerialPortDriver interface", () => {
  const driver: SerialPortDriver = new RealSerialDriver();
  assert.equal(typeof driver.open, "function");
  assert.equal(typeof driver.close, "function");
  assert.equal(typeof driver.write, "function");
  assert.equal(typeof driver.onData, "function");
  assert.equal(typeof driver.onError, "function");
  assert.equal(typeof driver.isOpen, "boolean");
});

test("real-serial: MockSerialDriver implements SerialPortDriver interface", () => {
  const driver: SerialPortDriver = new MockSerialDriver();
  assert.equal(typeof driver.open, "function");
  assert.equal(typeof driver.close, "function");
  assert.equal(typeof driver.write, "function");
  assert.equal(typeof driver.onData, "function");
  assert.equal(typeof driver.onError, "function");
  assert.equal(typeof driver.isOpen, "boolean");
});

test("real-serial: RealSerialDriver isOpen starts as false", () => {
  const driver = new RealSerialDriver();
  assert.equal(driver.isOpen, false);
});

test("real-serial: RealSerialDriver write() throws when port is not open", async () => {
  const driver = new RealSerialDriver();
  await assert.rejects(
    () => driver.write(new Uint8Array([1, 2, 3])),
    /not open/i,
  );
});

test("real-serial: RealSerialDriver onData returns unsubscribe function", () => {
  const driver = new RealSerialDriver();
  const received: Uint8Array[] = [];
  const unsub = driver.onData(d => received.push(d));
  assert.equal(typeof unsub, "function");
  unsub(); // should not throw
});

test("real-serial: RealSerialDriver onError returns unsubscribe function", () => {
  const driver = new RealSerialDriver();
  const errors: Error[] = [];
  const unsub = driver.onError(e => errors.push(e));
  assert.equal(typeof unsub, "function");
  unsub();
});

test("real-serial: RealSerialDriver open() fails on non-existent port", async () => {
  const driver = new RealSerialDriver();
  await assert.rejects(
    () => driver.open({ path: "COM_DOES_NOT_EXIST_12345", baudRate: 9600 }),
    /failed to open/i,
  );
  assert.equal(driver.isOpen, false);
});

// ---------------------------------------------------------------------------
// SerialPortMock integration tests (using RealSerialDriver with mock port)
// ---------------------------------------------------------------------------

test("real-serial: open() succeeds on a SerialPortMock port", async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerialPortMock } = require("serialport") as { SerialPortMock: { binding: { createPort(path: string, opts: object): void }; new(opts: object): unknown } };
  const portPath = nextPortPath();
  SerialPortMock.binding.createPort(portPath, { echo: false });

  // RealSerialDriver uses `require('serialport').SerialPort`.
  // We replace it temporarily with SerialPortMock for this test.
  const realModule = require("serialport");
  const originalSerialPort = realModule.SerialPort;
  realModule.SerialPort = SerialPortMock;

  const driver = new RealSerialDriver();
  try {
    await driver.open({ path: portPath, baudRate: 9600 });
    assert.equal(driver.isOpen, true);
    await driver.close();
    assert.equal(driver.isOpen, false);
  } finally {
    realModule.SerialPort = originalSerialPort;
  }
});

test("real-serial: write() sends bytes when port is open (mock)", async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerialPortMock } = require("serialport") as { SerialPortMock: { binding: { createPort(path: string, opts: object): void } } };
  const portPath = nextPortPath();
  SerialPortMock.binding.createPort(portPath, { echo: true }); // echo = loopback

  const realModule = require("serialport");
  const originalSerialPort = realModule.SerialPort;
  realModule.SerialPort = SerialPortMock;

  const driver = new RealSerialDriver();
  const received: Uint8Array[] = [];
  driver.onData(d => received.push(d));

  try {
    await driver.open({ path: portPath, baudRate: 9600 });
    await driver.write(new Uint8Array([0x47, 0x4E, 0x01]));

    // Wait for echo.
    await new Promise<void>(r => setTimeout(r, 100));
    assert.ok(received.length >= 1, "Should receive echoed bytes");
    const combined = received.reduce((acc, cur) => {
      const merged = new Uint8Array(acc.length + cur.length);
      merged.set(acc);
      merged.set(cur, acc.length);
      return merged;
    }, new Uint8Array(0));
    assert.ok(combined.includes(0x47), "Written bytes must appear in received data");
  } finally {
    await driver.close().catch(() => {});
    realModule.SerialPort = originalSerialPort;
  }
});

test("real-serial: double open() throws", async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerialPortMock } = require("serialport") as { SerialPortMock: { binding: { createPort(path: string, opts: object): void } } };
  const portPath = nextPortPath();
  SerialPortMock.binding.createPort(portPath, { echo: false });

  const realModule = require("serialport");
  const originalSerialPort = realModule.SerialPort;
  realModule.SerialPort = SerialPortMock;

  const driver = new RealSerialDriver();
  try {
    await driver.open({ path: portPath, baudRate: 9600 });
    await assert.rejects(
      () => driver.open({ path: portPath, baudRate: 9600 }),
      /already open/i,
    );
  } finally {
    await driver.close().catch(() => {});
    realModule.SerialPort = originalSerialPort;
  }
});

// ---------------------------------------------------------------------------
// MockSerialDriver behavioural tests (interface contract)
// ---------------------------------------------------------------------------

test("real-serial: MockSerialDriver open/close/write/onData lifecycle", async () => {
  const driver = new MockSerialDriver();
  assert.equal(driver.isOpen, false);

  await driver.open({ path: "MOCK", baudRate: 9600 });
  assert.equal(driver.isOpen, true);

  const received: Uint8Array[] = [];
  driver.onData(d => received.push(d));

  driver.loopback = true;
  await driver.write(new Uint8Array([0x01, 0x02, 0x03]));
  await new Promise<void>(r => setTimeout(r, 50));

  assert.ok(received.length >= 1, "Loopback must echo data");
  await driver.close();
  assert.equal(driver.isOpen, false);
});

test("real-serial: MockSerialDriver onError fires on simulateError", () => {
  const driver = new MockSerialDriver();
  const errors: Error[] = [];
  driver.onError(e => errors.push(e));
  driver.simulateError(new Error("hw fault"));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "hw fault");
});

test("real-serial: MockSerialDriver simulateDisconnect closes port and fires error", () => {
  const driver = new MockSerialDriver();
  void driver.open({ path: "MOCK", baudRate: 9600 });
  const errors: Error[] = [];
  driver.onError(e => errors.push(e));
  driver.simulateDisconnect();
  assert.equal(driver.isOpen, false);
  assert.ok(errors.some(e => /disconnect/i.test(e.message)));
});
