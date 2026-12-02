/**
 * GhostNet BLE transport.
 *
 * BLE is modelled as a GATT central/client transport. A platform driver owns
 * scanning, GATT connection and characteristic I/O; this keeps browser,
 * desktop and embedded BLE stacks out of the mesh core. The included Web
 * Bluetooth driver is a browser-side central implementation. Peripheral/GATT
 * server support must be provided by the device firmware or a native driver.
 */
import type { TransportAdapter, TransportCapabilities, TransportMessage, TransportState } from "../types";
import { decodePacket, encodePacket, envelopeToTransportMessage, transportMessageToEnvelope } from "../codec";

export interface BleDeviceInfo { id: string; name?: string; }
export interface BleGattDriver {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  write(data: Uint8Array): Promise<void>;
  onData(handler: (data: Uint8Array) => void): () => void;
  isConnected(): boolean;
}
export interface BleTransportConfig {
  id: string;
  driver: BleGattDriver;
  /** Maximum characteristic write-value bytes (default 20, common default ATT payload). */
  mtu?: number;
  maxMessageBytes?: number;
  writeDelayMs?: number;
}

export class BleTransportAdapter implements TransportAdapter {
  readonly kind = "bluetooth" as const;
  readonly capabilities: TransportCapabilities;
  readonly id: string;
  private state: TransportState = "stopped";
  private readonly handlers = new Set<(message: TransportMessage) => void>();
  private readonly reassembly = new Map<number, { total: number; parts: Array<Uint8Array | undefined>; received: number; bytes: number; startedAt: number }>();
  private unsubscribeData?: () => void;
  private txCount = 0;
  private rxCount = 0;
  private readonly mtu: number;
  private readonly maxMessageBytes: number;

  constructor(private readonly config: BleTransportConfig) {
    if (!config.id.trim()) throw new Error("BLE adapter ID is required");
    this.id = config.id;
    // 20 bytes is the default ATT characteristic value size (23-byte ATT MTU - 3).
    this.mtu = config.mtu ?? 20;
    this.maxMessageBytes = config.maxMessageBytes ?? 48 * 1024;
    if (this.mtu <= BLE_FRAGMENT_HEADER_BYTES || this.mtu > 512) throw new Error(`BLE write size must be between ${BLE_FRAGMENT_HEADER_BYTES + 1} and 512 bytes`);
    this.capabilities = {
      maxPayloadBytes: Math.min(this.maxMessageBytes, Math.max(1, (this.mtu - BLE_FRAGMENT_HEADER_BYTES) * 255 - 256)),
      estimatedBandwidthBps: 100_000,
      supportsBroadcast: false,
      supportsUnicast: true,
      supportsAcknowledgements: true,
      longRange: false,
    };
  }

  async initialize(): Promise<void> {
    if (this.state === "ready") return;
    this.state = "starting";
  }
  async start(): Promise<void> {
    if (this.state === "ready") return;
    try {
      await this.config.driver.connect();
      this.unsubscribeData = this.config.driver.onData(data => this.handleData(data));
      this.state = "ready";
    } catch (error) {
      this.state = "error";
      throw error;
    }
  }
  async stop(): Promise<void> {
    this.unsubscribeData?.();
    this.unsubscribeData = undefined;
    await this.config.driver.disconnect();
    this.state = "stopped";
  }
  async send(message: TransportMessage): Promise<{ accepted: boolean; reason?: string }> {
    if (this.state !== "ready" || !this.config.driver.isConnected()) return { accepted: false, reason: "BLE is not connected" };
    if (!message.destinationNodeId || message.destinationNodeId === "broadcast") return { accepted: false, reason: "BLE GATT adapter requires a unicast destination" };
    try {
      const packet = encodePacket(transportMessageToEnvelope(message), this.maxMessageBytes);
      const frames = packet.byteLength <= this.mtu ? [packet] : fragmentBlePacket(message.messageId, packet, this.mtu);
      for (let index = 0; index < frames.length; index++) {
        await this.config.driver.write(frames[index]);
        if (this.config.writeDelayMs && index < frames.length - 1) await delay(this.config.writeDelayMs);
      }
      this.txCount++;
      return { accepted: true };
    } catch (error) {
      return { accepted: false, reason: error instanceof Error ? error.message : "BLE transmission failed" };
    }
  }
  onReceive(handler: (message: TransportMessage) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  async getStatus(): Promise<TransportState> {
    if (this.state === "ready" && !this.config.driver.isConnected()) this.state = "degraded";
    return this.state;
  }
  getStatistics(): { txCount: number; rxCount: number } { return { txCount: this.txCount, rxCount: this.rxCount }; }

  private acceptBleFragment(frame: Uint8Array): Uint8Array | null {
    if (frame.byteLength <= BLE_FRAGMENT_HEADER_BYTES || frame[2] !== BLE_FRAGMENT_VERSION) return null;
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const index = frame[3]; const total = frame[4]; const transferId = view.getUint32(5, false);
    if (total < 2 || index >= total || crc8(frame.subarray(BLE_FRAGMENT_HEADER_BYTES)) !== frame[9]) return null;
    const now = Date.now();
    for (const [id, session] of this.reassembly) if (now - session.startedAt > 30_000) this.reassembly.delete(id);
    let session = this.reassembly.get(transferId);
    if (!session) {
      if (this.reassembly.size >= 32) return null;
      session = { total, parts: new Array(total), received: 0, bytes: 0, startedAt: now };
      this.reassembly.set(transferId, session);
    }
    if (session.total !== total || session.parts[index]) return null;
    const payload = frame.slice(BLE_FRAGMENT_HEADER_BYTES);
    const buffered = [...this.reassembly.values()].reduce((sum, item) => sum + item.bytes, 0);
    if (buffered + payload.byteLength > 512 * 1024) return null;
    session.parts[index] = payload; session.received++; session.bytes += payload.byteLength;
    if (session.received !== session.total) return null;
    const result = new Uint8Array(session.bytes); let offset = 0;
    for (const part of session.parts) { if (!part) { this.reassembly.delete(transferId); return null; } result.set(part, offset); offset += part.byteLength; }
    this.reassembly.delete(transferId);
    return result;
  }

  private handleData(data: Uint8Array): void {
    try {
      if (data.byteLength > this.mtu) return;
      let packet = data;
      if (isBleFragment(data)) {
        const assembled = this.acceptBleFragment(data);
        if (!assembled) return;
        packet = assembled;
      }
      const message = envelopeToTransportMessage(decodePacket(packet, this.maxMessageBytes));
      if (Date.parse(message.expiresAt) <= Date.now()) return;
      this.rxCount++;
      for (const handler of this.handlers) handler(message);
    } catch {
      // Malformed BLE frames are discarded; they must not crash the transport.
    }
  }
}

const BLE_FRAGMENT_MAGIC_1 = 0x47; // G
const BLE_FRAGMENT_MAGIC_2 = 0x42; // B
const BLE_FRAGMENT_VERSION = 1;
const BLE_FRAGMENT_HEADER_BYTES = 10;
function isBleFragment(data: Uint8Array): boolean { return data.length >= BLE_FRAGMENT_HEADER_BYTES && data[0] === BLE_FRAGMENT_MAGIC_1 && data[1] === BLE_FRAGMENT_MAGIC_2; }
function crc8(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc & 0x80) ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff; }
  return crc;
}
function fragmentBlePacket(messageId: string, packet: Uint8Array, mtu: number): Uint8Array[] {
  const chunkSize = mtu - BLE_FRAGMENT_HEADER_BYTES;
  const total = Math.ceil(packet.byteLength / chunkSize);
  if (total > 255) throw new Error(`BLE message requires ${total} fragments; maximum is 255 at the configured GATT write size`);
  let transferId = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(messageId)) transferId = Math.imul(transferId ^ byte, 0x01000193) >>> 0;
  const frames: Uint8Array[] = [];
  for (let index = 0; index < total; index++) {
    const payload = packet.subarray(index * chunkSize, Math.min((index + 1) * chunkSize, packet.length));
    const frame = new Uint8Array(BLE_FRAGMENT_HEADER_BYTES + payload.length);
    const view = new DataView(frame.buffer);
    frame[0] = BLE_FRAGMENT_MAGIC_1; frame[1] = BLE_FRAGMENT_MAGIC_2; frame[2] = BLE_FRAGMENT_VERSION;
    frame[3] = index; frame[4] = total; view.setUint32(5, transferId, false); frame[9] = crc8(payload);
    frame.set(payload, BLE_FRAGMENT_HEADER_BYTES); frames.push(frame);
  }
  return frames;
}

/** Minimal structural Web Bluetooth types keep this adapter compatible with TS DOM libs that omit Web Bluetooth declarations. */
interface WebBluetoothCharacteristic extends EventTarget {
  value?: DataView | null;
  startNotifications(): Promise<WebBluetoothCharacteristic>;
  writeValue(value: BufferSource): Promise<void>;
  writeValueWithResponse?(value: BufferSource): Promise<void>;
  writeValueWithoutResponse?(value: BufferSource): Promise<void>;
}
interface WebBluetoothService { getCharacteristic(uuid: string): Promise<WebBluetoothCharacteristic>; }
interface WebBluetoothServer { connected: boolean; getPrimaryService(uuid: string): Promise<WebBluetoothService>; }
interface WebBluetoothDevice extends EventTarget {
  name?: string;
  gatt?: { connected: boolean; connect(): Promise<WebBluetoothServer>; disconnect(): void };
}
interface WebBluetoothApi {
  requestDevice(options: { filters?: Array<{ namePrefix: string }>; optionalServices: string[]; acceptAllDevices?: boolean }): Promise<WebBluetoothDevice>;
}

/** Browser Web Bluetooth GATT central. Requires a user gesture for requestDevice(). */
export class WebBluetoothGattDriver implements BleGattDriver {
  private device?: WebBluetoothDevice;
  private server?: WebBluetoothServer;
  private characteristic?: WebBluetoothCharacteristic;
  private readonly handlers = new Set<(data: Uint8Array) => void>();
  constructor(private readonly options: { serviceUuid: string; characteristicUuid: string; deviceNamePrefix?: string }) {}
  async connect(): Promise<void> {
    const bluetooth = (navigator as Navigator & { bluetooth?: WebBluetoothApi }).bluetooth;
    if (!bluetooth) throw new Error("Web Bluetooth is unavailable in this browser or context");
    this.device = await bluetooth.requestDevice({
      filters: this.options.deviceNamePrefix ? [{ namePrefix: this.options.deviceNamePrefix }] : undefined,
      optionalServices: [this.options.serviceUuid],
      acceptAllDevices: !this.options.deviceNamePrefix,
    });
    this.device.addEventListener("gattserverdisconnected", () => { this.server = undefined; this.characteristic = undefined; });
    this.server = await this.device.gatt!.connect();
    const service = await this.server.getPrimaryService(this.options.serviceUuid);
    this.characteristic = await service.getCharacteristic(this.options.characteristicUuid);
    await this.characteristic.startNotifications();
    this.characteristic.addEventListener("characteristicvaluechanged", this.onCharacteristicValue);
  }
  async disconnect(): Promise<void> {
    if (this.characteristic) this.characteristic.removeEventListener("characteristicvaluechanged", this.onCharacteristicValue);
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    this.characteristic = undefined; this.server = undefined;
  }
  async write(data: Uint8Array): Promise<void> {
    if (!this.characteristic) throw new Error("BLE GATT characteristic is not connected");
    const value = data.slice().buffer;
    if (this.characteristic.writeValueWithResponse) await this.characteristic.writeValueWithResponse(value);
    else if (this.characteristic.writeValueWithoutResponse) await this.characteristic.writeValueWithoutResponse(value);
    else await this.characteristic.writeValue(value);
  }
  onData(handler: (data: Uint8Array) => void): () => void { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  isConnected(): boolean { return !!this.server?.connected && !!this.characteristic; }
  private readonly onCharacteristicValue = (event: Event): void => {
    const value = (event.target as WebBluetoothCharacteristic | null)?.value;
    if (!value) return;
    const bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    for (const handler of this.handlers) handler(bytes);
  };
}

/** Deterministic in-process GATT link for tests and simulation. */
export class MockBleGattDriver implements BleGattDriver {
  private connected = false;
  private readonly handlers = new Set<(data: Uint8Array) => void>();
  peer?: MockBleGattDriver;
  pairWith(peer: MockBleGattDriver): void { this.peer = peer; peer.peer = this; }
  async connect(): Promise<void> { this.connected = true; }
  async disconnect(): Promise<void> { this.connected = false; }
  async write(data: Uint8Array): Promise<void> {
    if (!this.connected || !this.peer?.connected) throw new Error("Mock BLE peer is not connected");
    for (const handler of this.peer.handlers) handler(data.slice());
  }
  onData(handler: (data: Uint8Array) => void): () => void { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  isConnected(): boolean { return this.connected; }
}
function delay(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }
