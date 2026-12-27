// pattern: Imperative Shell
// What the replica's answer is worth when a page is read from it while
// connected: it is only as fresh as its last pull, and it shows a batch the
// server refused until the batch is marked.
import { REFRESH_WAIT_MS } from "../api/client";
import type { ReplicaSync } from "./replicaSync";

const refreshWait = (): Promise<void> =>
  new Promise((resolve) => { setTimeout(resolve, REFRESH_WAIT_MS); });

/** Pulls, but waits only so long for it. `behindUntil` is set when the pull
 * failed or is still out, as in offlineGateway.ts's GatewayResult. Null while
 * a batch is refused and its mark has not landed: the worker leaves only the
 * marked ones off a page. */
export async function catchUpReplica(
  sync: Pick<ReplicaSync, "start" | "pulled">, unmarked: () => boolean,
  wait: () => Promise<void> = refreshWait,
): Promise<{ behindUntil?: Promise<void> } | null> {
  // start() joins no pull that is already out, which may have been answered
  // too early, so this can take two requests' timeouts.
  const pull = sync.start().catch(() => false);
  const inTime = await Promise.race([pull, wait().then(() => false)]);
  if (unmarked()) return null;
  return inTime
    ? {} : { behindUntil: pull.then((ok) => ok ? undefined : sync.pulled()) };
}
