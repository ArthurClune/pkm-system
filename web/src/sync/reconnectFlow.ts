// pattern: Imperative Shell
// The reconnect protocol the sync session (session.ts) runs on a connect:
// after a gap, flush the preserved ops first, then pull the changes feed,
// then bump resyncGeneration so views refetch state that already reflects both
// (flush -> pull -> resync, docs/architecture/sync-and-offline.md
// § Offline editing and reconnect).
//
// The bump is conditional on the catch-up having moved local data, because a
// flapping link otherwise makes every 2 s blip cost a full refetch of every
// view. The order is unchanged; only *whether* to refetch narrows.
// Two things make the replica's own cursor the right thing to ask:
//   * a drain that delivered ops needs no signal of its own — the POST commits
//     server-side before it resolves, and the drain resolves before the pull
//     starts, so those rows are in the very window this pull reads;
//   * everything that landed while the socket was UP was already delivered to
//     the views as WS batches, so "moved since this reconnect began" is the
//     same question as "moved since the views were last correct".
// That second equivalence is exactly what a FIRST connect does not have — its
// views read the server before any of this session's catch-up ran — which is
// why `begin({ viewsAreStale: true })` exists and skips the comparison.
//
// Three entrants share ONE completion (`completion`, a coalesce run):
//   * `begin()` — a socket (re)connect, which drains first;
//   * `observeDrain()` — the queue's own drain observer, so a drain that
//     completes out of band (an automatic retry after a blocked flush) still
//     finishes the reconnect that is waiting on it;
//   * `refresh()` — text put back in mid-session has been delivered.
// A reconnect first reruns a repair whose last attempt failed
// (`retryFailedRepair`): the runtime's poison repair, then the outline
// repair of a rejected lane batch (outlineRepair.ts). Either holds the
// recovery barrier, so nothing below it can deliver until it succeeds, and a
// repair cut off by the network going down has no other trigger. It runs from
// begin() only, once per (re)connect; observeDrain fires on every drain while
// connected and never calls it, so a repair that fails again waits for the
// next connect instead of looping.
//
// `intent` is what makes overlapping reconnects collapse: a second connect
// while a completion is already running joins that run, and no stale intent
// survives it. The join asks the run for one more pull (`trailing`): the run
// may be past its pull already, and the server sends no seq frame on
// connect, so nothing else would fetch the changes made during the second
// gap. Once the run has left its pull loop to decide, a connect can no longer
// be served by it, and coalesce owes it a completion of its own.
import { coalesce } from "./coalesce";
import type { DrainOutcome, OpQueue } from "./opQueue";
import type { ReplicaSync } from "./replicaSync";

export interface ReconnectFlow {
  /** A socket (re)connect: drain, and finish only if the drain got through.
   * `viewsAreStale` skips the "did anything move?" comparison and always
   * resyncs — for a caller that already knows the views read the server
   * before this catch-up, which no cursor position can tell it. */
  begin(opts?: { viewsAreStale?: boolean }): Promise<void>;
  /** Flush, pull and resync as `begin({ viewsAreStale: true })` does, but not
   * as a connect: it reruns no failed repair. For batches put back in
   * mid-session, which no view has shown. The pull matters: the replica shows
   * the text of a batch the server had already until a window corrects it. */
  refresh(): Promise<void>;
  /** Queue drain observation: completes a reconnect waiting on that drain. */
  observeDrain(outcome: DrainOutcome): void;
}

export function createReconnectFlow(deps: {
  queue: Pick<OpQueue, "drain">;
  replicaSync: Pick<ReplicaSync, "start" | "idle" | "appliedVersion"> | null;
  /** False after unmount: nothing may be finished or resynced past it. */
  isMounted: () => boolean;
  onResync: () => void;
  /** A connect's first step: rerun a failed poison repair (the client
   * runtime's retryFailedRepair, when there is a runtime), then a failed
   * outline repair (outlineRepair.ts's retryFailed). Required, so that no
   * caller can drop the retry by leaving it out. */
  retryFailedRepair: () => Promise<void>;
}): ReconnectFlow {
  let intent = false;
  // Rides with the intent, not the call: a stale-views drain that gets through
  // out of band must still resync unconditionally when observeDrain finishes
  // it.
  let staleViews = false;
  // A connect joined the running completion: pull once more before it
  // decides whether to resync.
  let trailing = false;
  // Set in the step the pull loop exits, so no connect joins a run that has
  // stopped reading `trailing`.
  let deciding = false;

  const completion = coalesce(async () => {
    deciding = false;
    if (!deps.isMounted()) return;
    const before = deps.replicaSync?.appliedVersion() ?? null;
    // Only the last pull counts: a served pull read from the cursor every
    // earlier one left, so the version comparison covers the whole run.
    let served = false;
    do {
      trailing = false;
      served = await deps.replicaSync?.start() ?? false;
      await deps.replicaSync?.idle();
    } while (trailing && deps.isMounted());
    deciding = true;
    const after = deps.replicaSync?.appliedVersion() ?? null;
    // Read at the decision, not at the start of the run, so a stale-views
    // connect that JOINED this completion is still honoured by it.
    const unconditional = staleViews;
    staleViews = false;
    // Refetch only when the catch-up actually moved local data.
    // `null` on either side is "cannot tell" — no replica, or one this
    // session can never use — and must count as moved, or an online-only
    // session would stop refreshing its views altogether. An unserved pull
    // cannot tell either: the backoff retry that later applies the gap
    // resyncs nothing, so this decision is the views' only refetch.
    const moved = unconditional || !served ||
      before === null || after === null || before !== after;
    if (deps.isMounted() && moved) deps.onResync();
  }, { merge: () => undefined, joinable: () => !deciding });

  // The promise the last entrant got, so a connect whose intent another
  // entrant took shares that completion's outcome, its failure included.
  let lastCompletion: Promise<void> = Promise.resolve();

  const finish = (): Promise<void> => {
    if (!deps.isMounted()) return Promise.resolve();
    if (!intent) {
      return completion.running() ? lastCompletion : Promise.resolve();
    }
    intent = false;
    trailing = true;
    lastCompletion = completion(undefined);
    return lastCompletion;
  };

  const drainThenFinish = async (): Promise<void> => {
    const outcome = await deps.queue.drain();
    if (outcome.status !== "drained" || !deps.isMounted()) return;
    await finish();
  };

  return {
    begin: async (opts) => {
      intent = true;
      staleViews = staleViews || opts?.viewsAreStale === true;
      if (deps.isMounted()) await deps.retryFailedRepair();
      await drainThenFinish();
    },
    refresh: () => {
      intent = true;
      staleViews = true;
      return drainThenFinish();
    },
    observeDrain: (outcome) => {
      if (outcome.status === "drained") void finish().catch(() => undefined);
    },
  };
}
