// pattern: Imperative Shell
// The route to this device's replica, for reads that the server cannot
// answer. Apart from client.ts so that a module can ask whether the app is
// offline without the transport.
export interface GatewayResult {
  handled: boolean;
  status?: number;
  body?: unknown;
  /** Set when the replica was asked to catch up and had not in time, so the
   * answer may lack what the server has: resolves once it has. */
  behindUntil?: Promise<void>;
}

export interface OfflineGateway {
  /** True when requests should be served locally (socket not connected). */
  offline(): boolean;
  /** With `caughtUp`, first pulls what the server has and the replica lacks,
   * but waits only so long for it (GatewayResult.behindUntil). */
  handle(path: string, init?: RequestInit,
         opts?: { caughtUp: boolean }): Promise<GatewayResult>;
}

let gateway: OfflineGateway | null = null;

/** Installed by SyncProvider once the replica is ready; null tears down. */
export function setOfflineGateway(gw: OfflineGateway | null): void {
  gateway = gw;
}

export const currentGateway = (): OfflineGateway | null => gateway;

/** The socket is known to be down. */
export const isOffline = (): boolean => gateway?.offline() ?? false;
