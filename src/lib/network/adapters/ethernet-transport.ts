/** Node.js TCP Ethernet/LAN transport with length-prefixed GhostNet packets. */
import { createServer, connect, type Server, type Socket } from "node:net";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import type { TransportAdapter, TransportCapabilities, TransportMessage, TransportState } from "../types";
import { decodePacket, encodePacket, envelopeToTransportMessage, transportMessageToEnvelope } from "../codec";

export interface EthernetPeer { nodeId: string; host: string; port: number; }
export interface EthernetTransportConfig {
  id: string;
  nodeId: string;
  host?: string;
  port: number;
  peers?: EthernetPeer[];
  maxPacketBytes?: number;
  connectTimeoutMs?: number;
}

export class EthernetTransportAdapter implements TransportAdapter {
  readonly kind = "ethernet" as const;
  readonly capabilities: TransportCapabilities = {
    maxPayloadBytes: 64 * 1024,
    estimatedBandwidthBps: 100_000_000,
    supportsBroadcast: true,
    supportsUnicast: true,
    supportsAcknowledgements: true,
    longRange: false,
  };
  readonly id: string;
  private state: TransportState = "stopped";
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  private readonly peers = new Map<string, Socket>();
  private readonly handlers = new Set<(message: TransportMessage) => void>();
  private readonly buffers = new WeakMap<Socket, Buffer>();
  private readonly maxPacketBytes: number;
  private readonly connectTimeoutMs: number;
  private txCount = 0;
  private rxCount = 0;
  private lastError?: string;

  constructor(private readonly config: EthernetTransportConfig) {
    if (!config.id.trim() || !config.nodeId.trim()) throw new Error("Ethernet adapter ID and nodeId are required");
    if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error("Ethernet port must be between 0 and 65535");
    this.id = config.id;
    this.maxPacketBytes = config.maxPacketBytes ?? 64 * 1024;
    this.connectTimeoutMs = config.connectTimeoutMs ?? 5000;
    this.capabilities = { ...this.capabilities, maxPayloadBytes: this.maxPacketBytes };
  }

  async initialize(): Promise<void> { if (this.state === "ready") return; this.state = "starting"; }
  async start(): Promise<void> {
    if (this.state === "ready") return;
    this.state = "starting";
    this.server = createServer(socket => this.attachSocket(socket));
    await new Promise<void>((resolve, reject) => {
      const server = this.server!;
      const onError = (error: Error) => { server.off("listening", onListening); reject(error); };
      const onListening = () => { server.off("error", onError); resolve(); };
      server.once("error", onError); server.once("listening", onListening);
      server.listen(this.config.port, this.config.host ?? "0.0.0.0");
    });
    this.state = "ready";
    const peers = this.config.peers ?? [];
    await Promise.all(peers.map(peer => this.connectPeer(peer).catch(error => { this.lastError = error instanceof Error ? error.message : String(error); })));
  }
  async stop(): Promise<void> {
    this.state = "stopped";
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear(); this.peers.clear();
    if (this.server) await new Promise<void>(resolve => this.server!.close(() => resolve()));
    this.server = undefined;
  }
  getBoundPort(): number {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.port : this.config.port;
  }
  async connectPeer(peer: EthernetPeer): Promise<void> {
    if (peer.nodeId === this.config.nodeId) throw new Error("Cannot connect Ethernet adapter to itself");
    if (this.peers.get(peer.nodeId)?.destroyed === false) return;
    const socket = connect({ host: peer.host, port: peer.port });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { socket.destroy(); reject(new Error(`Connection timeout to ${peer.nodeId}`)); }, this.connectTimeoutMs);
      socket.once("connect", () => { clearTimeout(timer); resolve(); });
      socket.once("error", error => { clearTimeout(timer); reject(error); });
    });
    this.peers.set(peer.nodeId, socket);
    this.attachSocket(socket);
  }
  async send(message: TransportMessage): Promise<{ accepted: boolean; reason?: string }> {
    if (this.state !== "ready") return { accepted: false, reason: "Ethernet adapter is not ready" };
    if (Date.parse(message.expiresAt) <= Date.now()) return { accepted: false, reason: "Message expired" };
    try {
      const packet = encodePacket(transportMessageToEnvelope(message), this.maxPacketBytes);
      const frame = Buffer.allocUnsafe(4 + packet.byteLength);
      frame.writeUInt32BE(packet.byteLength, 0); Buffer.from(packet).copy(frame, 4);
      const destination = message.destinationNodeId;
      const targets = destination && destination !== "broadcast"
        ? [this.peers.get(destination)].filter((socket): socket is Socket => !!socket && !socket.destroyed)
        : [...this.sockets].filter(socket => !socket.destroyed);
      if (!targets.length) return { accepted: false, reason: destination && destination !== "broadcast" ? `No Ethernet connection for peer ${destination}` : "No connected Ethernet peers" };
      await Promise.all(targets.map(socket => writeSocket(socket, frame)));
      this.txCount++;
      return { accepted: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Ethernet send failed";
      this.lastError = reason;
      return { accepted: false, reason };
    }
  }
  onReceive(handler: (message: TransportMessage) => void): () => void { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  async getStatus(): Promise<TransportState> {
    if (this.state === "ready" && this.sockets.size === 0 && (this.config.peers?.length ?? 0) > 0) return "degraded";
    return this.state;
  }
  /** Bind LAN discovery events to outbound TCP connections. Start discovery separately. */
  attachDiscovery(discovery: EthernetPeerDiscovery): () => void {
    return discovery.onPeerDiscovered(peer => {
      void this.connectPeer(peer).catch(error => { this.lastError = error instanceof Error ? error.message : String(error); });
    });
  }

  getStatistics(): { txCount: number; rxCount: number; connectedPeers: number; lastError?: string } {
    return { txCount: this.txCount, rxCount: this.rxCount, connectedPeers: this.sockets.size, lastError: this.lastError };
  }

  private attachSocket(socket: Socket): void {
    if (this.sockets.has(socket)) return;
    this.sockets.add(socket); this.buffers.set(socket, Buffer.alloc(0));
    // Exchange a small node-ID hello so either side can address the TCP peer.
    const nodeBytes = Buffer.from(this.config.nodeId, "utf8");
    const helloBody = Buffer.concat([Buffer.from("GNH1", "ascii"), nodeBytes]);
    const helloFrame = Buffer.allocUnsafe(4 + helloBody.length);
    helloFrame.writeUInt32BE(helloBody.length, 0); helloBody.copy(helloFrame, 4);
    socket.write(helloFrame);
    socket.on("data", chunk => this.consume(socket, typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk)));
    socket.on("error", error => { this.lastError = error.message; });
    socket.on("close", () => {
      this.sockets.delete(socket);
      for (const [nodeId, peerSocket] of this.peers) if (peerSocket === socket) this.peers.delete(nodeId);
    });
  }
  private consume(socket: Socket, chunk: Buffer): void {
    let buffer = Buffer.concat([this.buffers.get(socket) ?? Buffer.alloc(0), chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE(0);
      if (length < 5 || length > this.maxPacketBytes + 512) { this.lastError = "Invalid Ethernet frame length"; socket.destroy(); return; }
      if (buffer.length < length + 4) break;
      const packet = new Uint8Array(buffer.subarray(4, length + 4));
      buffer = buffer.subarray(length + 4);
      if (packet.byteLength > 4 && Buffer.from(packet.subarray(0, 4)).toString("ascii") === "GNH1") {
        const peerNodeId = Buffer.from(packet.subarray(4)).toString("utf8").trim();
        if (peerNodeId && peerNodeId !== this.config.nodeId && peerNodeId.length <= 128) this.peers.set(peerNodeId, socket);
        continue;
      }
      try {
        const message = envelopeToTransportMessage(decodePacket(packet, this.maxPacketBytes));
        if (Date.parse(message.expiresAt) <= Date.now()) continue;
        this.rxCount++;
        for (const handler of this.handlers) handler(message);
      } catch { this.lastError = "Discarded malformed Ethernet packet"; }
    }
    this.buffers.set(socket, buffer);
  }
}

/** UDP broadcast beacon discovery for peers on the same LAN. */
export class EthernetPeerDiscovery {
  private socket?: UdpSocket;
  private readonly peers = new Map<string, { nodeId: string; host: string; port: number; lastSeenAt: string }>();
  private readonly listeners = new Set<(peer: { nodeId: string; host: string; port: number }) => void>();
  constructor(private readonly options: { nodeId: string; tcpPort: number; discoveryPort?: number; intervalMs?: number; staleAfterMs?: number }) {}
  async start(): Promise<void> {
    if (this.socket) return;
    const port = this.options.discoveryPort ?? 41234;
    const socket = createSocket({ type: "udp4", reuseAddr: true }); this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject); socket.bind(port, "0.0.0.0", () => { socket.off("error", reject); socket.setBroadcast(true); resolve(); });
    });
    socket.on("message", (data, rinfo) => {
      try {
        const beacon = JSON.parse(data.toString("utf8")) as { magic?: string; nodeId?: string; tcpPort?: number };
        if (beacon.magic !== "GHOSTNET_DISCOVERY_V1" || !beacon.nodeId || beacon.nodeId === this.options.nodeId || typeof beacon.tcpPort !== "number" || !Number.isInteger(beacon.tcpPort) || beacon.tcpPort < 1 || beacon.tcpPort > 65535) return;
        const peer = { nodeId: beacon.nodeId, host: rinfo.address, port: beacon.tcpPort, lastSeenAt: new Date().toISOString() };
        this.peers.set(peer.nodeId, peer); for (const listener of this.listeners) listener(peer);
      } catch { /* Ignore malformed discovery datagrams. */ }
    });
    const advertise = () => {
      const message = Buffer.from(JSON.stringify({ magic: "GHOSTNET_DISCOVERY_V1", nodeId: this.options.nodeId, tcpPort: this.options.tcpPort }));
      socket.send(message, port, "255.255.255.255");
      const staleBefore = Date.now() - (this.options.staleAfterMs ?? 30_000);
      for (const [id, peer] of this.peers) if (Date.parse(peer.lastSeenAt) < staleBefore) this.peers.delete(id);
    };
    advertise();
    (socket as UdpSocket & { __ghostnetTimer?: NodeJS.Timeout }).__ghostnetTimer = setInterval(advertise, this.options.intervalMs ?? 5000);
  }
  async stop(): Promise<void> {
    if (!this.socket) return;
    const socket = this.socket as UdpSocket & { __ghostnetTimer?: NodeJS.Timeout };
    if (socket.__ghostnetTimer) clearInterval(socket.__ghostnetTimer);
    await new Promise<void>(resolve => socket.close(() => resolve())); this.socket = undefined; this.peers.clear();
  }
  onPeerDiscovered(handler: (peer: { nodeId: string; host: string; port: number }) => void): () => void { this.listeners.add(handler); return () => this.listeners.delete(handler); }
  listPeers(): Array<{ nodeId: string; host: string; port: number; lastSeenAt: string }> { return [...this.peers.values()]; }
}

function writeSocket(socket: Socket, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => { socket.write(data, error => error ? reject(error) : resolve()); });
}
