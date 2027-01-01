// pattern: Imperative Shell
// The one composition of the sync parts, without React: the op queue, the
// replica sync, the client runtime (startup poison gate and poison repair),
// the outline repair and the reconnect flow, with the socket status,
// the first-connect gate and the delivery-health fold over transitionSync.
// SyncProvider runs it and publishes what it reports; the sync property
// harness runs the same session over its own transport.
//
// Building subscribes every listener but starts no work and calls no report:
// SyncProvider builds the session during render (StrictMode may build one it
// then discards), so all work begins at startup() and onSocketStatus, which
// only effects reach. Every listener and report checks live() first, because
// an owner's isMounted turns false at unmount, a microtask before the
// deferred dispose() a StrictMode replay may cancel.
import type { BatchId, ClientId, RawTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { OutlineReplayAction } from "../outline/outlineState";
import type { Replica } from "../replica/client";
import { ReplicaUnusableError } from "../replica/errors";
import { createClientRuntime } from "./clientRuntime";
import { listeners } from "./listeners";
import { createOutlineRepair } from "./outlineRepair";
import { createOpQueue, type OpQueue, type OpQueueDeps, type QueuedWrite,
         type WriteTicket } from "./opQueue";
import { createPageFeed } from "./pageFeed";
import type { HearPages } from "./pageMoves";
import { createPutBackFlow } from "./putBackFlow";
import { createReconnectFlow } from "./reconnectFlow";
import { createReplicaSync, ResetBlockedError, type ReplicaState,
         type ReplicaSync, type ReplicaSyncDeps } from "./replicaSync";
import { planRetry } from "./retryPolicy";
import type { WsBatch, WsSeq } from "./socket";
import { heldForPoison, shownProblem, transitionSync, type SyncEvent,
         type SyncProblem, type SyncState, type SyncStatus } from "./syncState";
import type { DraftEntry, DraftText } from "./unstoredCore";

/** One write of this tab's: as `enqueue` was given it, or, a `leftover`, as an
 * earlier page load left it in the queue. */
export interface LocalBatch extends QueuedWrite {
  leftover?: boolean;
}

/** Everything callable. One object for the session's whole lifetime: every
 * outline keeps it in the dependencies of its handlers, its edit runner and
 * its DnD api, so a new identity here re-renders every mounted Journal day.
 * Each method reads the session's current state rather than closing over
 * rendered state, which is what makes that possible. */
export interface SyncActions {
  /** Retry the retained rejected-batch repair, if it failed. */
  retryProblem(): Promise<void>;
  /** Clear repaired details. Failed/running problems cannot be dismissed. */
  dismissProblem(): void;
  /** Give up on a mark-failed rejected batch: drop its retained intents and
   * release the recovery barrier they held. The escape from a
   * profile whose replica can never open — without it the intent can never
   * clear and every future session boots wedged. Safe to give up because the
   * unmarked batch redelivers if the replica ever opens again, and the server
   * rejects it back into the normal poison → repair flow. */
  discardProblem(): Promise<void>;
  /** Manual recovery for a stalled replica: flushes pending writes
   * then rebuilds from a fresh snapshot. Pass discardPending=true to proceed
   * even when the flush cannot be delivered. */
  resetReplica(discardPending?: boolean): Promise<void>;
  /** `takesIn`: the draft that these ops were flushed from. Its copy is then
   * the queue's to drop (OpQueue.enqueue), not `forgetDraft`'s. */
  enqueue(ops: BlockOp[], scope?: readonly string[], takesIn?: BatchId): WriteTicket;
  /** Keep a copy of a draft's present text on the device, in place of its
   * last, for a later page load to send if this one dies. False when it could
   * not be, and the last stays. */
  keepDraft(id: BatchId, draft: DraftText): boolean;
  /** Drop that copy: the draft has nothing to send. */
  forgetDraft(id: BatchId): void;
  attachOutlineReplay(ticket: WriteTicket, title: RawTitle,
                      replay: readonly OutlineReplayAction[]): void;
  /** Remote batches only — own echoes are filtered out here. */
  subscribe(fn: (batch: WsBatch) => void): () => void;
  /** This tab's own batches, told once each as the queue accepts them, and
   * those an earlier page load left undelivered, which no server read holds
   * yet. The leftovers are told before any batch is delivered, but once the
   * replica has opened, so a write of this page load can be told first. */
  subscribeLocal(fn: (batch: LocalBatch) => void): () => void;
  /** The server changed by something other than a batch, from this client or
   * another: a page renamed or deleted, a pin, an asset deleted. It does not
   * say what. */
  subscribeOtherWrites(fn: () => void): () => void;
  /** Resolves when all accepted writes have finished persistence. */
  settled(): Promise<void>;
  /** Whether a write made now goes to the replica at once: the session
   * keeps up, and no batch is ahead. */
  storesAtOnce(): boolean;
}

/** What a session without a replica reports, as its mode's error and as
 * absentReplica()'s every call. */
const NO_REPLICA = "no replica in this environment";

/** The queue always has a Replica; where there is none, this reports the same
 * permanent unavailability the worker reports for a database it could not open.
 * The queue latches that once and answers it by delivering online-only through
 * its in-memory lane — which is what a browser with no usable OPFS
 * already does, so "no replica at all" needs no second delivery path. Reachable
 * only where `Worker` is undefined (jsdom) or a test passes `replica={null}`; a
 * real browser always builds the worker-backed replica (SyncProvider's
 * defaultReplica). */
export function absentReplica(): Replica {
  const absent = async (): Promise<never> => {
    throw new ReplicaUnusableError(NO_REPLICA);
  };
  return {
    init: absent, applySnapshot: absent, applyChanges: absent,
    enqueue: absent, putBack: absent, nextBatch: absent, pendingBatches: absent,
    poisonedBatches: absent, deleteBatch: absent, markPoisoned: absent,
    pendingCount: absent, localApi: absent, prepareRecovery: absent,
    commitRecovery: absent, renewRecovery: absent, abortRecovery: absent,
    diagnostics: absent, dispose: absent,
  };
}

/** The open outline editors: outline/outlineSessions.ts in the app. */
export interface OutlineHooks {
  track(ticket: WriteTicket, ops: readonly BlockOp[]): void;
  /** A batch an earlier page load left undelivered. */
  trackLeftover(ticket: WriteTicket, ops: readonly BlockOp[]): void;
  /** Another device's batch. Every open page hears it here, so a view need
   * not subscribe for the page it shows. */
  hear(batch: WsBatch): void;
  /** Where the pages on the server have gone. */
  hearPages: HearPages;
  /** The replica is gone for the session, and no leftover will be delivered. */
  forgetLeftovers(): void;
  /** A draft an earlier page load kept, linking to a title the server refuses:
   * for the user to copy. `forget` drops what is kept of it, which a page load
   * after this one shows again otherwise. */
  showRefused(draft: DraftEntry, forget: () => void): void;
  attachReplay(ticket: WriteTicket, title: RawTitle,
               replay: readonly OutlineReplayAction[]): void;
  /** outlineRepair's repairSessions. */
  repairSessions(onStable: () => void): Promise<void>;
  /** A read that had no answer may have one now: the replica has let a
   * refused batch go, or offline is all there is to ask. */
  retryPutOffReads(): void;
}

/** Each is called only while the session is live. */
export interface SyncReports {
  status(status: SyncStatus): void;
  replicaState(state: ReplicaState): void;
  /** Only when the problem's identity changes. */
  problem(problem: SyncProblem | undefined): void;
  resync(): void;
  /** The queue's count; refreshPending is the only way to re-read it. */
  pending(n: number): void;
  /** The queue's onUnsentInMemory. */
  unsentInMemory(lost: number, kept: number): void;
  /** Every event the session folds, in order. */
  event?(event: SyncEvent): void;
}

export interface SyncSessionDeps {
  /** null: no replica in this environment; the queue runs on
   * absentReplica() and delivers online-only. */
  replica: Replica | null;
  clientId: ClientId;
  fetchJson: ReplicaSyncDeps["fetchJson"];
  queue?: Omit<OpQueueDeps, "clientId">;
  retryBaseMs?: number;
  recoveryTiming?: ReplicaSyncDeps["recoveryTiming"];
  clock?: ReplicaSyncDeps["clock"];
  outlines: OutlineHooks;
  /** False between an unmount and its deferred dispose. */
  isMounted?: () => boolean;
  report: SyncReports;
}

export interface SyncSession {
  /** One object for the session's life. */
  readonly actions: SyncActions;
  readonly queue: OpQueue;
  readonly replicaSync: ReplicaSync | null;
  /** Once per session; a later call returns the first run. Resolves with
   * the runtime's startup run. */
  startup(): Promise<void>;
  /** The socket's status callback. Resolves when the connect's chain
   * settles and never rejects. Throws if called before startup(). */
  onSocketStatus(up: boolean): Promise<void>;
  onBatch(batch: WsBatch): void;
  onSeq(frame: WsSeq): void;
  status(): SyncStatus;
  replicaState(): ReplicaState;
  problem(): SyncProblem | undefined;
  /** The replica is ready, and the queue keeps up (OpQueue.keepsUp). */
  keepsUp(): boolean;
  /** Stops the replica sync, disposes the queue, then the runtime. The
   * replica stays its creator's to dispose. */
  dispose(): void;
}

/** A repair starts once its batches are marked, and holds the replica until it
 * ends: a read may have been turned away before, or have timed out during. */
const POISON_REPAIR_EVENTS: ReadonlySet<SyncEvent["type"]> =
  new Set(["repair-started", "repair-succeeded", "repair-failed"]);

export function createSyncSession(deps: SyncSessionDeps): SyncSession {
  const { replica, clientId, outlines, report } = deps;
  let disposed = false;
  const live = (): boolean => !disposed && (deps.isMounted?.() ?? true);

  let status: SyncStatus = "connecting";
  let replicaState: ReplicaState = { mode: "starting" };
  let syncState: SyncState = {};
  const subscribers = new Set<(batch: WsBatch) => void>();
  const local = listeners<LocalBatch>();
  const otherWrites = listeners<void>();
  // The last frame was a batch's, so a seq frame now is that batch's own
  // (docs/architecture/write-path.md § Post-commit nudges).
  let afterBatch = false;

  // The deterministic delivery-health policy lives in transitionSync; this
  // keeps its state and reports the outcome. The state is updated before any
  // report, so a fold that a report itself triggers sees it.
  const fold = (event: SyncEvent): void => {
    if (!live()) return;
    const prev = shownProblem(syncState);
    const transition = transitionSync(syncState, event);
    syncState = transition.state;
    report.event?.(event);
    const problem = shownProblem(transition.state);
    if (problem !== prev) report.problem(problem);
    for (const effect of transition.effects) {
      if (effect.type === "bump-resync") report.resync();
    }
    if (POISON_REPAIR_EVENTS.has(event.type)) outlines.retryPutOffReads();
  };

  // Every mode writer reports here, so each report is folded with the mode it
  // replaces and the socket status of that moment.
  const reportMode = (next: ReplicaState): void => {
    if (!live()) return;
    const prev = replicaState.mode;
    replicaState = next;
    report.replicaState(next);
    fold({ type: "replica-state", prev, state: next, status });
    tellOutlines();
  };

  // The outlines read a page that a leftover is on from the replica alone, so
  // they are not told until it can answer: a page they had not read yet would
  // stay loading until the leftover was delivered.
  let outlinesUntold: readonly QueuedWrite[] = [];
  const tellOutlines = (): void => {
    if (replicaState.mode === "no-replica") {
      void pageFeed.catchUp();
      outlinesUntold = [];
      outlines.forgetLeftovers();
    }
    if (replicaState.mode !== "ready") return;
    const writes = outlinesUntold;
    outlinesUntold = [];
    for (const { ticket, ops } of writes) outlines.trackLeftover(ticket, ops);
  };

  const queue = createOpQueue(replica ?? absentReplica(),
                              { ...deps.queue, clientId });

  // Read from the queue itself, so the banner cannot drift from the barrier.
  const noteBarrier = (): void => {
    const held = heldForPoison(queue.holds);
    if (held !== (syncState.deliveryHeld === true)) {
      fold({ type: "delivery-held", held });
    }
  };

  const outlineRepair = createOutlineRepair({
    repairSessions: (onStable) => outlines.repairSessions(onStable),
    onEvent: fold,
    resume: () => queue.resume("lane"),
    isMounted: live,
  });

  const hearPages: HearPages = (window) => {
    if (live()) outlines.hearPages(window);
  };

  const replicaSync = replica === null ? null : createReplicaSync({
    replica,
    fetchJson: deps.fetchJson,
    queue,
    // Same predicate as SyncProvider's offline gateway: a failed pull's retry
    // is pointless while the socket is down, and the reconnect's own start()
    // resumes it once the status flips back.
    isOffline: () => status === "reconnecting",
    onState: reportMode,
    hearPages,
    notePosition: (seen) => deps.queue?.unstored?.notePosition(seen),
    retryBaseMs: deps.retryBaseMs,
    recoveryTiming: deps.recoveryTiming,
    clock: deps.clock,
  });

  const pageFeed = createPageFeed({ fetchJson: deps.fetchJson, hearPages });

  // It subscribes the queue's poison signals itself.
  const runtime = replicaSync === null || replica === null ? null
    : createClientRuntime({
      queue,
      replica,
      replicaSync,
      onSyncEvent: fold,
      isMounted: live,
    });

  const reconnect = createReconnectFlow({
    queue,
    replicaSync: {
      start: async () => {
        const served = await replicaSync?.start() ?? false;
        // Before the views read again: a page renamed in the gap has nothing
        // under the title they have.
        if (replicaState.mode === "no-replica") await pageFeed.catchUp();
        return served;
      },
      idle: () => replicaSync?.idle() ?? Promise.resolve(),
      appliedVersion: () => replicaSync?.appliedVersion() ?? null,
    },
    isMounted: live,
    onResync: () => report.resync(),
    // Either repair's failed last attempt is rerun by a connect. The poison
    // repair goes first: it holds the durable queue's recovery barrier.
    retryFailedRepair: async () => {
      await (runtime?.retryFailedRepair() ?? Promise.resolve());
      await outlineRepair.retryFailed();
    },
  });

  const putBackFlow = createPutBackFlow({
    unstored: deps.queue?.unstored,
    queue,
    live,
    showRefused: (draft, forget) => outlines.showRefused(draft, forget),
    refresh: () => reconnect.refresh(),
    reread: () => report.resync(),
  });

  const offs = [
    queue.onDesync((desync) => {
      if (live()) void outlineRepair.run(desync.error, desync);
    }),
    // An ack named a skipped op, whichever POST or settled payload it came
    // with: a replica-backed tab's own feed tombstones the row, but nothing
    // else bumps resync for it, so this refetches regardless. Never a
    // desync: the batch committed.
    queue.onSkipped(() => fold({ type: "ops-skipped" })),
    queue.onPending((n) => { if (live()) report.pending(n); }),
    queue.onUnsentInMemory((lost, kept) => {
      if (live()) report.unsentInMemory(lost, kept);
    }),
    queue.onBarrier(noteBarrier),
    // Drains completing out of band finish a reconnect waiting on them.
    queue.onDrain((outcome) => {
      if (live()) reconnect.observeDrain(outcome);
    }),
    // Not live-guarded: the latch emits once, and a StrictMode replay that
    // keeps the session must still know the replica is gone. The report
    // itself is guarded in reportMode.
    queue.onUnavailable((error) => replicaSync?.noteUnavailable(error)),
  ];

  let startupRun: Promise<void> | null = null;
  let initialPending: Promise<number> | null = null;
  let everConnected = false;

  /** Reads what the durable queue holds from earlier page loads, before the
   * runtime lets the queue deliver any of it. Resolves with the count. The
   * queue is asked for that, not the replica: report.pending has one writer,
   * the queue's listener, because the queue suppresses a re-emit of an
   * unchanged count and a second writer would turn that suppression into a
   * stuck banner (see opQueue's emitPending). */
  const readQueue = (): Promise<number> => {
    const count = queue.refreshPending();
    void queue.adoptLeftovers().then((writes) => {
      if (!live()) return;
      writes.forEach((write) => local.emit({ ...write, leftover: true }));
      outlinesUntold = writes;
      tellOutlines();
    });
    return count;
  };

  const startup = (): Promise<void> => {
    if (startupRun !== null) return startupRun;
    // A reload's retained mark intents claim "poison" as the queue is built,
    // before this listened.
    noteBarrier();
    const putBack = putBackFlow.begin();
    if (runtime === null) {
      reportMode({ mode: "no-replica", error: NO_REPLICA });
      startupRun = putBack?.() ?? Promise.resolve();
      initialPending = Promise.resolve(0);
    } else if (putBack === null) {
      void readQueue();
      startupRun = runtime.startup();
      // Leftovers from a previous page load (a reload can kill an in-flight
      // POST): read before the first connect can start draining them.
      initialPending = queue.refreshPending();
    } else {
      // What is put back is a leftover too, so the queue is read after it.
      let read!: (n: Promise<number>) => void;
      initialPending = new Promise((resolve) => { read = resolve; });
      startupRun = runtime.startup(async () => {
        try {
          await putBack();
        } finally {
          // The first connect waits for this count.
          read(readQueue());
        }
      });
    }
    return startupRun;
  };

  const firstConnect = (pending: Promise<number>): Promise<void> =>
    pending.then(async (n) => {
      await (runtime?.startupRun() ?? Promise.resolve());
      // An unmount during the startup run: nothing may drain, start or repair
      // through a queue that is being disposed.
      if (!live()) return;
      // A first connect with a non-empty durable queue IS a reconnect after
      // a gap that spans page loads. Views have already fetched server state
      // that predates the flush, and the flushed batches echo back under
      // this tab's own clientId (filtered), so only the resync bump can
      // refresh them. `viewsAreStale` says so: the startup's catch-up may
      // already have absorbed the flush, leaving the reconnect's own cursor
      // comparison with nothing to report.
      //
      // A pending count of zero is not by itself proof there is nothing to
      // do: an offline cold start's startup run already tried
      // replicaSync.start(), and if its snapshot fetch failed for being
      // offline the replica never reached "ready". That failure is swallowed
      // in clientRuntime.startup, and a failed start arms no retry timer
      // while offline, so only this connect retries it. A replica that never
      // existed needs no such retry.
      const needsBootstrap = replicaSync !== null && !replicaSync.hasStarted();
      if (n > 0 || needsBootstrap) {
        await reconnect.begin({ viewsAreStale: true });
      }
    }).catch((error: unknown) => {
      console.error("first-connect reconnect.begin() failed", error);
    });

  const onSocketStatus = (up: boolean): Promise<void> => {
    if (initialPending === null) {
      throw new Error("sync session: socket status before startup()");
    }
    // The queue's connectivity is driven synchronously here, never from a
    // status effect, which would race child refetch effects.
    queue.setOnline(up);
    afterBatch = false;
    status = up ? "connected" : "reconnecting";
    let chain = Promise.resolve();
    if (up) {
      // begin() does not swallow: a throw inside it (a non-availability
      // replicaSync.start() failure) must not become an unhandled rejection.
      chain = everConnected
        ? reconnect.begin().catch((error: unknown) => {
          console.error("reconnect.begin() failed", error);
        })
        : firstConnect(initialPending);
      everConnected = true;
    }
    if (live()) {
      report.status(status);
      outlines.retryPutOffReads();
    }
    return chain;
  };

  const keepsUp = (): boolean =>
    replicaState.mode === "ready" && queue.keepsUp();

  const actions: SyncActions = {
    retryProblem: () => {
      // Which recovery this click means is a pure decision (retryPolicy.ts);
      // its execution belongs to the runtime, except the outline
      // repair. With no runtime, startup never ran, so its gate still counts
      // as up.
      const plan = planRetry(shownProblem(syncState), {
        startupDiscoveringPoison: runtime?.discoveringPoison() ?? true,
      });
      if (plan.kind === "outline-repair") {
        return outlineRepair.run(outlineRepair.rejected());
      }
      return runtime?.runRetry(plan) ?? Promise.resolve();
    },
    discardProblem: () => {
      const current = shownProblem(syncState);
      if (current?.kind !== "rejected-batch" ||
          current.repair !== "mark-failed") return Promise.resolve();
      return runtime?.discardPoisonIntents() ?? Promise.resolve();
    },
    dismissProblem: () => {
      const current = shownProblem(syncState);
      if (current?.kind === "outline-rejected" && current.repair === "repaired") {
        outlineRepair.clear();
      } else if (current?.kind === "rejected-batch" &&
          current.repair === "repaired") {
        runtime?.clearRepairTargets();
      } else if (current?.kind === "replica-stalled" &&
          (current.reset === "blocked" || current.reset === "failed")) {
        // Acknowledging a blocked or failed reset only clears the banner: a
        // later stall report raises it afresh (syncState's "dismiss").
      } else {
        return;
      }
      fold({ type: "dismiss" });
    },
    resetReplica: async (discardPending = false) => {
      fold({ type: "reset-started" });
      try {
        await replicaSync?.resetLocalData({ discardPending });
        fold({ type: "reset-succeeded" });
      } catch (e: unknown) {
        if (e instanceof ResetBlockedError) {
          fold({ type: "reset-blocked", pending: e.pending });
        } else {
          fold({
            type: "reset-failed",
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    },
    enqueue: (ops, scope, takesIn) => {
      const ticket = queue.enqueue(ops, scope, takesIn);
      outlines.track(ticket, ops);
      local.emit({ ticket, ops });
      return ticket;
    },
    keepDraft: (id, draft) =>
      deps.queue?.unstored?.putDraft(id, draft) ?? false,
    forgetDraft: (id) => { deps.queue?.unstored?.remove(id); },
    attachOutlineReplay: (ticket, title, replay) => {
      outlines.attachReplay(ticket, title, replay);
    },
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => { subscribers.delete(fn); };
    },
    subscribeLocal: local.add,
    subscribeOtherWrites: otherWrites.add,
    settled: () => queue.settled(),
    storesAtOnce: () => keepsUp() && !queue.waiting(),
  };

  return {
    actions,
    queue,
    replicaSync,
    startup,
    onSocketStatus,
    onBatch: (batch) => {
      afterBatch = true;
      if (batch.client_id === clientId) return; // our own echo
      outlines.hear(batch);
      subscribers.forEach((fn) => fn(batch));
    },
    onSeq: (frame) => {
      replicaSync?.onSeq(frame.seq, frame.force === true);
      if (!afterBatch) {
        if (replicaState.mode === "no-replica") void pageFeed.catchUp();
        otherWrites.emit(undefined);
      }
      afterBatch = false;
    },
    status: () => status,
    replicaState: () => replicaState,
    problem: () => shownProblem(syncState),
    keepsUp,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      // A stopped instance's in-flight pull may still finish, but must not
      // reschedule another backoff retry that outlives the session.
      replicaSync?.stop();
      putBackFlow.dispose();
      queue.dispose();
      runtime?.dispose();
      offs.forEach((off) => off());
    },
  };
}
