/** Native BLE drivers for real hardware. Node.js only; never import from browser bundles. */
import { createRequire } from "node:module";
import type { BleGattDriver } from "./ble-transport";

const require = createRequire(import.meta.url);
export const GHOSTNET_BLE_SERVICE_UUID = "7f510001-1b15-4f0a-9c3d-7a5b8e2d0001";
export const GHOSTNET_BLE_CHARACTERISTIC_UUID = "7f510002-1b15-4f0a-9c3d-7a5b8e2d0001";

type DataHandler = (data: Uint8Array) => void;

/** GATT central: scans for a GhostNet peripheral and writes/notifies on its data characteristic. */
export class NativeBleCentralDriver implements BleGattDriver {
  private noble: any;
  private peripheral: any;
  private characteristic: any;
  private connected = false;
  private readonly handlers = new Set<DataHandler>();
  constructor(private readonly options: { serviceUuid?: string; characteristicUuid?: string; deviceNamePrefix?: string; scanTimeoutMs?: number } = {}) {}

  async connect(): Promise<void> {
    
    const loaded = require("@stoprocent/noble");
    this.noble = loaded.default ?? loaded;
    await waitForPoweredOn(this.noble, this.options.scanTimeoutMs ?? 15000);
    const service = normalizeUuid(this.options.serviceUuid ?? GHOSTNET_BLE_SERVICE_UUID);
    const characteristicUuid = normalizeUuid(this.options.characteristicUuid ?? GHOSTNET_BLE_CHARACTERISTIC_UUID);
    this.peripheral = await this.discoverPeripheral(service, this.options.scanTimeoutMs ?? 15000);
    await connectPeripheral(this.peripheral);
    const found = await discoverCharacteristics(this.peripheral, service, characteristicUuid);
    this.characteristic = found;
    this.characteristic.on("data", this.handleNotification);
    await subscribe(this.characteristic);
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    if (this.characteristic) this.characteristic.removeListener?.("data", this.handleNotification);
    if (this.peripheral?.state === "connected") await disconnectPeripheral(this.peripheral);
    this.characteristic = undefined; this.peripheral = undefined;
  }
  async write(data: Uint8Array): Promise<void> {
    if (!this.connected || !this.characteristic) throw new Error("Native BLE central is not connected");
    await writeCharacteristic(this.characteristic, Buffer.from(data), true);
  }
  onData(handler: DataHandler): () => void { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  isConnected(): boolean { return this.connected && this.peripheral?.state === "connected"; }
  private readonly handleNotification = (data: Buffer): void => { const bytes = new Uint8Array(data); for (const handler of this.handlers) handler(bytes); };

  private discoverPeripheral(service: string, timeoutMs: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error("No GhostNet BLE peripheral found before scan timeout")); }, timeoutMs);
      const onDiscover = (p: any) => {
        const name = p.advertisement?.localName ?? "";
        const services: string[] = p.advertisement?.serviceUuids ?? [];
        if (services.map(normalizeUuid).includes(service) && (!this.options.deviceNamePrefix || name.startsWith(this.options.deviceNamePrefix))) {
          cleanup(); resolve(p);
        }
      };
      const cleanup = () => { clearTimeout(timer); this.noble.removeListener("discover", onDiscover); void stopScan(this.noble); };
      this.noble.on("discover", onDiscover);
      void startScan(this.noble, [service]).catch((e: unknown) => { cleanup(); reject(e); });
    });
  }
}

/** GATT peripheral: advertises GhostNet service, accepts writes and notifies the connected central. */
export class NativeBlePeripheralDriver implements BleGattDriver {
  private bleno: any;
  private characteristic: any;
  private notify?: (data: Buffer) => void;
  private connected = false;
  private readonly handlers = new Set<DataHandler>();
  constructor(private readonly options: { serviceUuid?: string; characteristicUuid?: string; localName?: string } = {}) {}

  async connect(): Promise<void> {
    const loaded = require("@stoprocent/bleno");
    this.bleno = loaded.default ?? loaded;
    const serviceUuid = normalizeUuid(this.options.serviceUuid ?? GHOSTNET_BLE_SERVICE_UUID).replaceAll("-", "");
    const characteristicUuid = normalizeUuid(this.options.characteristicUuid ?? GHOSTNET_BLE_CHARACTERISTIC_UUID).replaceAll("-", "");
    const bleno = this.bleno;
    const owner = this;
    this.characteristic = new bleno.Characteristic({
      uuid: characteristicUuid,
      properties: ["write", "writeWithoutResponse", "notify"],
      onWriteRequest(data: Buffer, _offset: number, _withoutResponse: boolean, callback: (result: number) => void) {
        for (const handler of owner.handlers) handler(new Uint8Array(data));
        callback(bleno.Characteristic.RESULT_SUCCESS);
      },
      onSubscribe(_maxValueSize: number, updateValueCallback: (data: Buffer) => void) { owner.notify = updateValueCallback; },
      onUnsubscribe() { owner.notify = undefined; },
    });
    const service = new bleno.PrimaryService({ uuid: serviceUuid, characteristics: [this.characteristic] });
    await waitForBlenoPoweredOn(bleno);
    await new Promise<void>((resolve, reject) => {
      bleno.once("advertisingStart", (error: Error | null) => {
        if (error) return reject(error);
        bleno.setServices([service], (serviceError: Error | null) => serviceError ? reject(serviceError) : resolve());
      });
      bleno.startAdvertising(this.options.localName ?? "GhostNet", [serviceUuid], (error: Error | null) => { if (error) reject(error); });
    });
    bleno.on("accept", () => { this.connected = true; });
    bleno.on("disconnect", () => { this.connected = false; this.notify = undefined; });
  }
  async disconnect(): Promise<void> {
    this.connected = false;
    if (this.bleno) { await new Promise<void>(resolve => this.bleno.stopAdvertising(() => resolve())); }
  }
  async write(data: Uint8Array): Promise<void> {
    if (!this.notify) throw new Error("No BLE central is subscribed to GhostNet notifications");
    this.notify(Buffer.from(data));
  }
  onData(handler: DataHandler): () => void { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  isConnected(): boolean { return this.connected; }
}

function normalizeUuid(uuid: string): string { return uuid.toLowerCase().replace(/[^a-f0-9]/g, ""); }
function waitForPoweredOn(noble: any, timeout: number): Promise<void> {
  if (noble.state === "poweredOn") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { noble.removeListener("stateChange", onState); reject(new Error("Bluetooth adapter did not become poweredOn")); }, timeout);
    const onState = (state: string) => { if (state === "poweredOn") { clearTimeout(timer); noble.removeListener("stateChange", onState); resolve(); } else if (state === "unsupported" || state === "unauthorized") { clearTimeout(timer); noble.removeListener("stateChange", onState); reject(new Error(`Bluetooth adapter state: ${state}`)); } };
    noble.on("stateChange", onState);
  });
}
function waitForBlenoPoweredOn(bleno: any): Promise<void> {
  if (bleno.state === "poweredOn") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("BLE peripheral adapter did not become poweredOn")), 15000);
    bleno.once("stateChange", (state: string) => { clearTimeout(timer); state === "poweredOn" ? resolve() : reject(new Error(`BLE peripheral adapter state: ${state}`)); });
  });
}
async function startScan(noble: any, services: string[]): Promise<void> { if (noble.startScanningAsync) await noble.startScanningAsync(services, false); else noble.startScanning(services, false); }
async function stopScan(noble: any): Promise<void> { try { if (noble.stopScanningAsync) await noble.stopScanningAsync(); else noble.stopScanning(); } catch { /* already stopped */ } }
async function connectPeripheral(p: any): Promise<void> { if (p.connectAsync) await p.connectAsync(); else await new Promise<void>((r, j) => p.connect((e: Error | null) => e ? j(e) : r())); }
async function disconnectPeripheral(p: any): Promise<void> { if (p.disconnectAsync) await p.disconnectAsync(); else await new Promise<void>(r => p.disconnect(() => r())); }
async function discoverCharacteristics(p: any, service: string, characteristic: string): Promise<any> {
  if (p.discoverSomeServicesAndCharacteristicsAsync) {
    const result = await p.discoverSomeServicesAndCharacteristicsAsync([service], [characteristic]);
    const found = result.characteristics?.[0]; if (!found) throw new Error("GhostNet BLE characteristic not found"); return found;
  }
  return new Promise((resolve, reject) => p.discoverSomeServicesAndCharacteristics([service], [characteristic], (e: Error | null, _s: any[], chars: any[]) => e ? reject(e) : chars?.[0] ? resolve(chars[0]) : reject(new Error("GhostNet BLE characteristic not found"))));
}
async function subscribe(c: any): Promise<void> { if (c.subscribeAsync) await c.subscribeAsync(); else await new Promise<void>((r, j) => c.subscribe((e: Error | null) => e ? j(e) : r())); }
async function writeCharacteristic(c: any, data: Buffer, withoutResponse: boolean): Promise<void> { if (c.writeAsync) await c.writeAsync(data, withoutResponse); else await new Promise<void>((r, j) => c.write(data, withoutResponse, (e: Error | null) => e ? j(e) : r())); }
