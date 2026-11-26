import type { MessageId, NodeId, ReliabilityMesh, RouteRecoveryResult } from "./types";

export class RouteRecoveryCoordinator {
  constructor(private readonly mesh: ReliabilityMesh) {}

  async recover(messageId: MessageId, destination: NodeId, payload: Uint8Array, failedNextHop?: NodeId): Promise<RouteRecoveryResult> {
    try {
      const nextHop = await this.mesh.findAlternateRoute(destination, failedNextHop);
      if (!nextHop) return { recovered: false, reason: "No alternate route available" };
      await this.mesh.resend(messageId, payload, nextHop);
      return { recovered: true, nextHop, reason: "Message resent through alternate route" };
    } catch (error) {
      return {
        recovered: false,
        reason: error instanceof Error ? error.message : "Unknown route recovery error",
      };
    }
  }
}
