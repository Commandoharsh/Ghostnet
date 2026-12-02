import type { NodeIdentity } from "../identity/identity-types";
export type TrustLevel = "trusted" | "unknown" | "blocked";
export interface TrustRecord { identity: NodeIdentity; level: TrustLevel; addedAt: string; note?: string; }
export class NodeTrustManager {
  private records = new Map<string, TrustRecord>();
  add(identity: NodeIdentity, level: TrustLevel = "unknown", note?: string): TrustRecord {
    const existing = this.records.get(identity.nodeId);
    if (existing && existing.identity.signingPublicKey !== identity.signingPublicKey) {
      throw new Error("Identity key conflict: this node ID is already associated with another signing key");
    }
    const record = { identity, level, addedAt: existing?.addedAt ?? new Date().toISOString(), note };
    this.records.set(identity.nodeId, record); return record;
  }
  setLevel(nodeId: string, level: TrustLevel): TrustRecord {
    const record = this.records.get(nodeId);
    if (!record) throw new Error(`Unknown node: ${nodeId}`);
    const updated = { ...record, level }; this.records.set(nodeId, updated); return updated;
  }
  get(nodeId: string): TrustRecord | undefined { return this.records.get(nodeId); }
  canAccept(nodeId: string): boolean { return this.records.get(nodeId)?.level === "trusted"; }
  list(): TrustRecord[] { return [...this.records.values()]; }
  remove(nodeId: string): boolean { return this.records.delete(nodeId); }
}
