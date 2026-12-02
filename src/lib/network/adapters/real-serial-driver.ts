/**
 * Phase 9/10 Hardening — Node.js serialport-backed RealSerialDriver
 *
 * Implements the SerialPortDriver interface using the `serialport` npm package.
 * This driver is ONLY usable in Node.js environments with native addons
 * compiled for the current Node.js ABI.
 *
 * Hardware status:
 *   This driver provides a correct implementation of the SerialPortDriver
 *   interface for real serial ports.
 *   PHYSICAL TESTING HAS NOT BEEN PERFORMED.
 *   All automated tests for this file use SerialPortMock (see
 *   tests/hardening/real-serial-driver.test.ts) — no real hardware is required.
 *
 * Usage:
 *   const driver = new RealSerialDriver();
 *   await driver.open({ path: 'COM3', baudRate: 9600 });
 *   const unsub = driver.onData(bytes => { ... });
 *   await driver.write(bytes);
 *   await driver.close();
 *
 * Requirements:
 *   - `npm install serialport @types/serialport`
 *   - Node.js with native addon support
 *   - A physical or virtual serial port
 */

import type { SerialPortDriver, SerialPortConfig } from "./serial-transport";

// ---------------------------------------------------------------------------
// Deferred require — avoids hard import-time crash when serialport is absent.
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySerialPort = any;

function requireSerialPort(): { SerialPort: new (opts: object) => AnySerialPort } {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("serialport") as { SerialPort: new (opts: object) => AnySerialPort };
  } catch (err) {
    throw new Error(
      `RealSerialDriver requires the 'serialport' npm package: ${err instanceof Error ? err.message : String(err)}. ` +
      `Install it with: npm install serialport`,
    );
  }
}

// ---------------------------------------------------------------------------
// RealSerialDriver
// ---------------------------------------------------------------------------

/** Factory type for constructing a serialport-compatible instance. */
export type SerialPortFactory = new (opts: object) => AnySerialPort;

/**
 * Production serial port driver backed by Node.js `serialport`.
 *
 * Thread-safety: `serialport` operations are async and event-driven.
 * Open/close/write are queued internally by the library.
 *
 * Error handling:
 *   - 'error' events on the port are forwarded to registered error handlers.
 *   - 'close' events fire error handlers with a disconnection message.
 *   - Write errors are surfaced as rejected Promises.
 *
 * Testing:
 *   Pass a `SerialPortFactory` (e.g. `SerialPortMock`) to override the
 *   default `serialport.SerialPort` constructor.  This allows full testing
 *   without physical hardware.
 */
export class RealSerialDriver implements SerialPortDriver {
  private port: AnySerialPort | null = null;
  private _isOpen = false;
  private config: SerialPortConfig | null = null;
  private readonly factory: SerialPortFactory | null;

  private readonly dataHandlers = new Set<(data: Uint8Array) => void>();
  private readonly errorHandlers = new Set<(error: Error) => void>();

  /**
   * @param factory  Optional SerialPort constructor override for testing.
   *                 When omitted, uses `require('serialport').SerialPort`.
   */
  constructor(factory?: SerialPortFactory) {
    this.factory = factory ?? null;
  }

  get isOpen(): boolean {
    return this._isOpen && this.port?.isOpen === true;
  }

  /**
   * Open the serial port with the given configuration.
   *
   * @throws if `serialport` is not installed, the port path does not exist,
   *         or the port is already in use.
   */
  async open(config: SerialPortConfig): Promise<void> {
    if (this._isOpen) {
      throw new Error(`RealSerialDriver: port is already open (${this.config?.path})`);
    }
    if (!config?.path?.trim() || !Number.isInteger(config.baudRate) || config.baudRate <= 0) {
      throw new Error("RealSerialDriver: a non-empty port path and positive integer baudRate are required");
    }
    // A close/error event can leave a stale native port reference behind.
    // Release it before opening a replacement connection.
    if (this.port) await this.close();

    const SerialPortCtor: SerialPortFactory = this.factory ?? requireSerialPort().SerialPort;

    return new Promise<void>((resolve, reject) => {
      const port = new SerialPortCtor({
        path: config.path,
        baudRate: config.baudRate,
        dataBits: config.dataBits ?? 8,
        stopBits: config.stopBits ?? 1,
        parity: config.parity ?? "none",
        autoOpen: false,
      });
      this.port = port;
      this.config = { ...config };
      let settled = false;

      const failOpen = (error: Error): void => {
        if (settled) return;
        settled = true;
        this._isOpen = false;
        if (this.port === port) {
          this.port = null;
          this.config = null;
        }
        // Best-effort cleanup of a partially opened native port.
        try {
          if (port.isOpen) port.close(() => {});
        } catch { /* ignore cleanup errors */ }
        reject(new Error(`RealSerialDriver: failed to open ${config.path}: ${error.message}`));
      };

      // Wire events before calling open().
      port.on("data", (chunk: Buffer) => {
        this.dispatchData(new Uint8Array(chunk));
      });

      port.on("error", (err: Error) => {
        if (!settled) failOpen(err);
        else this.dispatchError(err);
      });

      port.on("close", () => {
        if (!settled) {
          failOpen(new Error("port closed before open completed"));
        } else if (this._isOpen) {
          this._isOpen = false;
          // Surface disconnection as an error so the adapter can recover.
          this.dispatchError(new Error(`RealSerialDriver: port ${config.path} disconnected unexpectedly`));
        }
      });

      try {
        port.open((err: Error | null) => {
          if (err) {
            failOpen(err);
            return;
          }
          if (settled) return;
          settled = true;
          this._isOpen = true;
          resolve();
        });
      } catch (error) {
        failOpen(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * Close the serial port and release OS resources.
   */
  async close(): Promise<void> {
    if (!this.port) return;
    const portRef = this.port;
    this._isOpen = false;
    this.port = null;
    this.config = null;

    return new Promise<void>((resolve, reject) => {
      portRef.close((err: Error | null) => {
        if (err) {
          // Port may already be closed — treat as success.
          resolve();
          return;
        }
        resolve();
      });
    });
  }

  /**
   * Write raw bytes to the serial port.
   *
   * @throws if the port is not open or the write fails.
   */
  async write(data: Uint8Array): Promise<void> {
    if (!this.port || !this._isOpen) {
      throw new Error("RealSerialDriver: port is not open");
    }

    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);

    return new Promise<void>((resolve, reject) => {
      this.port.write(buf, (err: Error | null) => {
        if (err) {
          reject(new Error(`RealSerialDriver: write failed: ${err.message}`));
          return;
        }
        // Drain (flush OS write buffer) before resolving.
        this.port.drain((drainErr: Error | null) => {
          if (drainErr) {
            reject(new Error(`RealSerialDriver: drain failed: ${drainErr.message}`));
            return;
          }
          resolve();
        });
      });
    });
  }

  onData(handler: (data: Uint8Array) => void): () => void {
    this.dataHandlers.add(handler);
    return () => this.dataHandlers.delete(handler);
  }

  onError(handler: (error: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private dispatchData(data: Uint8Array): void {
    for (const handler of this.dataHandlers) {
      try { handler(data); } catch { /* isolate */ }
    }
  }

  private dispatchError(error: Error): void {
    for (const handler of this.errorHandlers) {
      try { handler(error); } catch { /* isolate */ }
    }
  }
}
