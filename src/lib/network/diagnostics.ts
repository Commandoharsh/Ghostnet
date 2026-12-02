/**
 * Phase 10 — Network and Device Diagnostics
 *
 * Provides runtime status snapshots for the mesh network, individual transport
 * adapters, and peer connectivity.  All hardware-sourced fields (RSSI, SNR)
 * are populated only when the hardware reports them — never fabricated.
 *
 * Pure TypeScript; no browser or framework dependencies.
 */

import type { TransportRegistry } from "./registry";
import type { AdapterHealth, TransportState } from "./types";

// ---------------------------------------------------------------------------
// Diagnostic Types
// ---------------------------------------------------------------------------

export interface AdapterDiagnostic {
  adapterId: string;
  kind: string;
  state: TransportState;
  txCount: number;
  rxCount: number;
  lastTransmittedAt?: string;
  lastReceivedAt?: string;
  lastError?: string;
  /** Hardware-provided signal info (absent if unavailable). */
  signalInfo?: {
    rssiDbm?: number;
    snrDb?: number;
  };
}

export interface PeerStatus {
  nodeId: string;
  adapterId: string;
  lastSeenAt: string;
  active?: boolean;
  /** Hardware-provided signal quality 0–1 (absent if not available). */
  signalQuality?: number;
}

export interface TransportStatus {
  adapterId: string;
  state: TransportState;
  health: AdapterHealth;
}

export interface NetworkDiagnosticSnapshot {
  timestamp: string;
  nodeId: string;
  transports: TransportStatus[];
  adapters: AdapterDiagnostic[];
  /** Current simulation mode (all adapters are simulated, none are physical). */
  isFullySimulated: boolean;
  /**
   * Hardware disclaimer.
   * Present and set to true when any adapter is of kind "lora" but backed
   * by a MockSerialDriver or SimulatorAdapter.
   */
  hardwareDisclaimer?: string;
}

// ---------------------------------------------------------------------------
// DiagnosticsCollector
// ---------------------------------------------------------------------------

/**
 * Collects and formats diagnostic information from the transport registry
 * and any registered signal-info providers.
 */
export class DiagnosticsCollector {
  private readonly registry: TransportRegistry;
  private readonly nodeId: string;

  /** Optional per-adapter signal info providers.  Injected by hardware adapters. */
  private readonly signalProviders = new Map<
    string,
    () => { rssiDbm?: number; snrDb?: number }
  >();

  constructor(registry: TransportRegistry, nodeId: string) {
    this.registry = registry;
    this.nodeId = nodeId;
  }

  /**
   * Register a signal info provider for an adapter.
   * Called by LoRaSerialAdapter to expose hardware RSSI/SNR readings.
   */
  registerSignalProvider(
    adapterId: string,
    provider: () => { rssiDbm?: number; snrDb?: number },
  ): () => void {
    this.signalProviders.set(adapterId, provider);
    return () => this.signalProviders.delete(adapterId);
  }

  /**
   * Collect a full diagnostic snapshot.
   */
  collect(): NetworkDiagnosticSnapshot {
    const adapters = this.registry.list();
    const allHealth = this.registry.getAllHealth();

    const transportStatuses: TransportStatus[] = adapters.map(adapter => ({
      adapterId: adapter.id,
      state: allHealth.get(adapter.id)?.state ?? "stopped",
      health: allHealth.get(adapter.id) ?? { state: "stopped", txCount: 0, rxCount: 0 },
    }));

    const adapterDiagnostics: AdapterDiagnostic[] = adapters.map(adapter => {
      const health = allHealth.get(adapter.id);
      const signalProvider = this.signalProviders.get(adapter.id);
      return {
        adapterId: adapter.id,
        kind: adapter.kind,
        state: health?.state ?? "stopped",
        txCount: health?.txCount ?? 0,
        rxCount: health?.rxCount ?? 0,
        lastTransmittedAt: health?.lastTransmittedAt,
        lastReceivedAt: health?.lastReceivedAt,
        lastError: health?.lastError,
        signalInfo: signalProvider ? signalProvider() : undefined,
      };
    });

    // Determine if any adapter is a real hardware transport.
    const hasPhysical = adapters.some(a => a.kind === "lora" && this.signalProviders.has(a.id));
    const isFullySimulated = !hasPhysical;

    const hardwareDisclaimer = isFullySimulated
      ? "All adapters are simulated. Physical radio communication has not been verified."
      : undefined;

    return {
      timestamp: new Date().toISOString(),
      nodeId: this.nodeId,
      transports: transportStatuses,
      adapters: adapterDiagnostics,
      isFullySimulated,
      hardwareDisclaimer,
    };
  }

  /**
   * Check if all registered adapters are operational.
   */
  allAdaptersReady(): boolean {
    const allHealth = this.registry.getAllHealth();
    for (const health of allHealth.values()) {
      if (health.state !== "ready") return false;
    }
    return allHealth.size > 0;
  }

  /**
   * Return adapters that are in error or degraded state.
   */
  unhealthyAdapters(): AdapterDiagnostic[] {
    return this.collect().adapters.filter(a => a.state === "error" || a.state === "degraded");
  }
}
