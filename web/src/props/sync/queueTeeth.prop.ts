// pattern: Imperative Shell
// The queue property's teeth: each mutant puts one fixed bug back into the
// queue, and the property must fail on the invariant that exists to catch
// it. A mutant that survives means the property cannot see that bug.
//   resume clears all    the barrier as one boolean: any owner's resume
//                        lifts every claim (barrier, or claim when no POST
//                        follows before the property sees the lost claim)
//   drain past holders   the drain reads the barrier as clear while
//                        holds() still answers truly (barrier alone)
//   mark after the RPC   a batch marked as following the lane only once its
//                        persist reply arrives, so a lost reply leaves its
//                        durable row unmarked (order)
//   claims unreported    a queue whose holds() answers false for every
//                        owner (claim)
//   poison kept          the runtime never resumes poison, so a repair
//                        that succeeds keeps its claim (release)
//   discard frees        a discard releases poison even while a repair
//                        runs (claim, or barrier when a POST follows)
//   discard keeps        a discard with no repair running keeps the claim
//                        (release)
//   mark failure frees   a failed mark releases poison, though its row is
//                        still unmarked (claim, barrier)
//   unmatched keeps      a marking round that matched no row keeps the
//                        claim (release)
//   part unmatched keeps the repair after a round that matched some rows and
//                        not others keeps the claim (release). Too seldom
//                        drawn to rely on, so it has an example of its own
//   lane ahead skipped   a leased flush posts its batch before the lane
//                        entries it follows (order)
//   lane ahead unasked   a leased flush asks about poison only once every
//                        lane entry ahead of its batch is out (barrier)
//   leased not terminal  a leased flush reads a rejection as a failure to
//                        retry: its batch claims no poison and a lane entry
//                        ahead stays (claim, or barrier when the rejection
//                        lands while the run quiesces, where no claim is
//                        checked, and a drain then posts)
//   lane not terminal    a leased flush reads a lane entry ahead's rejection
//                        as a failure to retry: the entry stays and the flush
//                        throws before its batch (claim, or barrier as above)
//   waiting not counted  only the lane arms the unload guard, so a batch the
//                        replica has not stored yet does not (unload)
//   guard never lifts    once armed, the unload guard stays (unload)
//   thrown read unasked  a drain whose read throws goes on without asking
//                        the barrier again (barrier, offline)
//   discard as gone      a reset does not say what it discarded, so the
//                        drain takes the missing rows for delivered (discard)
//   copy gone at once    a batch's copy goes as it is enqueued (copy)
//   copy gone stored     a stored batch's copy goes though it follows a lane
//                        entry (copy)
//   copy gone, lost      a lost reply's copy goes once its row is stored,
//                        though its lane copy waits behind another (copy)
//   copy outstays        a stored batch that followed no lane entry keeps its
//                        copy once the lane fills after it (copy)
//   place unsaid         a stored batch with no copy, behind a lane entry,
//                        does not count as at risk (unload)
//   copy kept for good   a batch's copy never goes (copy)
//   full unsaid          a batch the storage had no room for counts as
//                        copied (unload)
//   copies as lost       a lane entry with a copy is counted as one without
//                        (lane)
//   order unsaid         a batch stored behind the lane does not name what is
//                        ahead of it (behind)
//   bare entry named     it names one that has no copy (behind)
//   copies not waiting   only batches with no copy count as waiting (waiting)
//   recovery unheeded    the queue says it keeps up while a recovery holds
//                        the replica (unload)
// What other page loads kept:
//   late unheeding       a late put-back asks nobody who holds the barrier
//                        (hold)
//   late in line         a late put-back waits for the holders in the edits'
//                        way (typing)
//   startup unlimited    startup waits for a lock service that never answers
//                        (typing)
//   place not kept       startup's put-back takes its place once the claims
//                        have come, behind the edits made meanwhile (order)
//   at the end always    a missing batch goes behind the stored row that
//                        follows it (order)
//   late put first       a missing batch goes ahead of the whole queue
//                        (order)
//   timed out missed     the drain's read misses a batch stored after its
//                        put-back timed out, so the lane goes first (order)
//   nothing uncalled     a put-back with nothing to store is said to be done
//                        with no call to the replica (put back). Two such look
//                        alike, so an example of its own leaves out the second
//   gone on failure      a put-back that failed drops the copies (kept)
//   gone unshown         a refused draft's copy goes with its claim (kept)
//   lock outstays        a claim that is left keeps its lock (lock)
//   draft sent twice     a draft goes back beside the batch that took it in
//                        (put back)
//   replica's in lane    without a replica, the entries of a page load that
//                        had one go to the lane (kept, delivery)
//   all left             a page load without a replica leaves every claim,
//                        those it could have taken too (put back)
//   all asked for        it asks for every lock, and keeps the ones it cannot
//                        use (lock)
//   live tab's taken     a lock is taken for granted whoever holds it (put
//                        back)
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BatchId } from "../../api/brands";
import type { ClientRuntimeDeps } from "../../sync/clientRuntime";
import type { BarrierOwner } from "../../sync/queueState";
import type { Claim } from "../../sync/unstoredStore";
import { expectMutantsCaught } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { queueCommands } from "./queueArbitraries";
import { lostReplyIds, type QueueCmd, runQueueExample } from "./queueHarness";

captureFaultWarnings("sync queue teeth");

const mutants = vi.hoisted(() => ({
  resumeClearsAll: false,
  drainIgnoresHolders: false,
  markAfterRpc: false,
  holdsNothing: false,
  keepPoison: false,
  discardFrees: false,
  discardKeeps: false,
  markFailureFrees: false,
  unmatchedKeeps: false,
  partUnmatchedKeeps: false,
  /** What the marks since the last round that matched nothing have found. */
  marksFound: new Set<boolean>(),
  skipLaneAhead: false,
  laneAheadUnasked: false,
  leasedNotTerminal: false,
  laneAheadNotTerminal: false,
  waitingNotCounted: false,
  guardStays: false,
  recoveryUnheeded: false,
  thrownReadUnasked: false,
  discardUnsaid: false,
  claimUnsaid: false,
  copyGoneAtOnce: false,
  copyGoneStored: false,
  copyGoneLost: false,
  copyOutstays: false,
  placeUnsaid: false,
  copyStays: false,
  fullUnsaid: false,
  copiesLost: false,
  copiesNotWaiting: false,
  orderUnsaid: false,
  lateUnheeding: false,
  lateInLine: false,
  startupUnlimited: false,
  placeNotKept: false,
  atTheEnd: false,
  latePutFirst: false,
  timedOutMissed: false,
  /** The first put-back with nothing to store that makes no call. */
  nothingUncalledFrom: Infinity,
  goneOnFailure: false,
  goneUnshown: false,
  lockOutstays: false,
  draftTwice: false,
  replicaInLane: false,
  liveTaken: false,
  allLeft: false,
  allAskedFor: false,
  /** The drain's read threw, and its next look at the barrier is due. */
  readThrew: false,
  inLeased: false,
  /** The last answer to whether the lane's head goes before a batch. */
  headDue: false,
  /** The batch the running leased flush delivers. */
  leasedBatch: null as string | null,
  /** Errors from the leased POSTs an armed mutant misjudges, so it spares a
   * drain POST that was in flight when the flush began. */
  notTerminal: new WeakSet<object>(),
  isLost: (_id: string): boolean => false,
}));

vi.mock("../../sync/queueState", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/queueState")>();
  return {
    ...real,
    transitionQueue: (...[state, event]: Parameters<typeof real.transitionQueue>) =>
      mutants.resumeClearsAll && event.type === "resume" && state.holders.has(event.owner)
        ? { state: { ...state, holders: new Set() }, effects: [{ type: "kick" }] }
        : real.transitionQueue(state, event),
    terminalReason: (...[state]: Parameters<typeof real.terminalReason>) => {
      if (mutants.readThrew) {
        mutants.readThrew = false;
        return null;
      }
      return real.terminalReason(
        mutants.drainIgnoresHolders ? { ...state, holders: new Set() } : state);
    },
  };
});

vi.mock("../../sync/outbox", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/outbox")>();
  return {
    ...real,
    markFollows: (...[s, batchId]: Parameters<typeof real.markFollows>) =>
      mutants.markAfterRpc && mutants.isLost(batchId) ? s : real.markFollows(s, batchId),
    headPrecedes: (...args: Parameters<typeof real.headPrecedes>) => {
      mutants.headDue = !(mutants.skipLaneAhead && mutants.inLeased) &&
        real.headPrecedes(...args);
      return mutants.headDue;
    },
  };
});

vi.mock("../../sync/rejection", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/rejection")>();
  return {
    ...real,
    isTerminalRejection: (error: unknown): boolean =>
      !(error instanceof Error && mutants.notTerminal.has(error)) && real.isTerminalRejection(error),
  };
});

vi.mock("../../replica/putBackOrder", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../replica/putBackOrder")>();
  const atTheEnd: typeof real.queueFromFirstMissing = (rows, batches, _, acked) => batches
    .filter((b) => !acked.has(b.batchId) && !rows.some((r) => r.batch_id === b.batchId))
    .map((batch) => ({ batch }));
  const putFirst: typeof real.queueFromFirstMissing = (rows, ...rest) => {
    const missing = atTheEnd(rows, ...rest);
    return missing.length === 0 ? [] : [...missing, ...rows.map((row) => ({ row }))];
  };
  return {
    ...real,
    queueFromFirstMissing: (...args: Parameters<typeof real.queueFromFirstMissing>) =>
      mutants.atTheEnd ? atTheEnd(...args)
        : mutants.latePutFirst ? putFirst(...args) : real.queueFromFirstMissing(...args),
  };
});

vi.mock("../../sync/unstoredCore", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/unstoredCore")>();
  return {
    ...real,
    needsReplica: (entries: Parameters<typeof real.needsReplica>[0]) =>
      mutants.allLeft ? entries.length > 0 : !mutants.allAskedFor && real.needsReplica(entries),
    planPutBack: (...[claims, hasReplica]: Parameters<typeof real.planPutBack>) => {
      const held = !mutants.draftTwice ? claims : claims.map((entries) =>
        entries.map((e) => e.kind === "batch" ? { ...e, takesIn: null } : e));
      const planned = real.planPutBack(held, hasReplica || mutants.replicaInLane);
      if (!mutants.goneUnshown) return planned;
      const { plan, left } = planned;
      return { left, plan: { ...plan, refused: [],
                             drop: [...plan.drop, ...plan.refused.map((d) => d.id)] } };
    },
  };
});

vi.mock("../../sync/unstoredStore", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/unstoredStore")>();
  return {
    ...real,
    createUnstoredStore: (deps: Parameters<typeof real.createUnstoredStore>[0]) => {
      const store = real.createUnstoredStore(!mutants.liveTaken ? deps : {
        ...deps,
        locks: { request: (name, _options, callback) =>
          Promise.resolve(callback({ name, mode: "exclusive" })) },
      });
      if (!mutants.lockOutstays) return store;
      const kept = (claim: Claim): Claim => ({ ...claim, release: () => undefined });
      return {
        ...store,
        claimEarlier: async (each) =>
          (await store.claimEarlier((claim) => each?.(kept(claim)))).map(kept),
        onLaterClaim: (fn) => store.onLaterClaim((claim) => { fn(kept(claim)); }),
      } satisfies typeof store;
    },
  };
});

vi.mock("../../sync/opQueue", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/opQueue")>();
  return {
    ...real,
    createOpQueue: (...[replica, deps]: Parameters<typeof real.createOpQueue>) => {
      const post = deps?.post;
      const store = deps?.unstored;
      /** Every lane entry, copied or not. */
      let laneAll = 0;
      /** What `placeUnsaid` counts as at risk, and whom it tells. */
      const bare = new Set<BatchId>();
      const riskHeard = new Set<() => void>();
      /** Batches sent with the lane empty, and removals `copyOutstays` has
       * put off until it is again, or until the batch is posted or discarded:
       * past that any rule sees them. */
      const leading = new Set<BatchId>();
      const putOff = new Set<BatchId>();
      const ended = new Set<BatchId>();
      const end = (id: BatchId): void => {
        ended.add(id);
        if (putOff.delete(id)) store?.remove(id);
      };
      const unheard = new Set<BatchId>();
      let withNothing = 0;
      const read: typeof replica = {
        ...replica,
        enqueue: async (ops, id, ahead) => {
          if (laneAll === 0) leading.add(id);
          let stored;
          try {
            stored = await replica.enqueue(
              ops, id, mutants.orderUnsaid ? undefined : ahead);
          } catch (error: unknown) {
            leading.delete(id);
            if (mutants.copyGoneLost && laneAll > 0 && lostReplyIds.has(id)) {
              // Answered once the row is stored, since the worker is a FIFO.
              replica.pendingCount().then(() => store?.remove(id), () => undefined);
            }
            throw error;
          }
          if (mutants.copyGoneStored) store?.remove(id);
          if (mutants.placeUnsaid && bare.delete(id)) {
            queueMicrotask(() => riskHeard.forEach((fn) => { fn(); }));
          }
          return stored;
        },
        markPoisoned: async (...args) => {
          const marked = await replica.markPoisoned(...args);
          mutants.marksFound.add(marked.matched);
          return marked;
        },
        putBack: (batches) => {
          if (batches.length === 0) withNothing += 1;
          if (batches.length === 0 && withNothing >= mutants.nothingUncalledFrom) {
            return replica.pendingCount().then((pending) => ({ pending }));
          }
          return replica.putBack(batches).catch((error: unknown) => {
            if (mutants.goneOnFailure) batches.forEach((b) => { store?.remove(b.batchId); });
            batches.forEach((b) => { unheard.add(b.batchId); });
            throw error;
          });
        },
        nextBatch: () => replica.nextBatch().then((row) =>
          mutants.timedOutMissed && row !== null && laneAll > 0 && unheard.has(row.batch_id)
            ? null : row,
        (error: unknown) => {
          mutants.readThrew = mutants.thrownReadUnasked;
          throw error;
        }),
      };
      const queue = real.createOpQueue(read, post === undefined ? deps : {
        ...deps,
        unstored: store && {
          ...store,
          putBatch: (id, ops, takesIn) => {
            const kept = store.putBatch(id, ops, takesIn);
            if (mutants.copyGoneAtOnce) store.remove(id);
            if (!kept) bare.add(id);
            return kept || mutants.fullUnsaid;
          },
          remove: (id) => {
            bare.delete(id);
            if (mutants.copyStays) return;
            if (!mutants.copyOutstays || !leading.delete(id)) {
              store.remove(id);
              return;
            }
            // By then a batch sent in the same step may have reached the lane.
            setImmediate(() => {
              if (laneAll > 0 && !ended.has(id)) putOff.add(id);
              else store.remove(id);
            });
          },
        },
        post: (body) => {
          end(body.batch_id);
          const sent = post(body);
          const misjudged = mutants.inLeased && (mutants.leasedNotTerminal ||
            (mutants.laneAheadNotTerminal && body.batch_id !== mutants.leasedBatch));
          if (!misjudged) return sent;
          return sent.catch((error: unknown) => {
            if (error instanceof Error) mutants.notTerminal.add(error);
            throw error;
          });
        },
      });
      let lane = 0;
      queue.onUnsentInMemory((lost, kept) => {
        lane = lost;
        laneAll = lost + kept;
        if (laneAll > 0) return;
        putOff.forEach((id) => { store?.remove(id); });
        putOff.clear();
      });
      let armed = false;
      let called = false;
      const calling = (run: () => void): void => {
        called = true;
        try { run(); } finally { called = false; }
      };
      return {
        ...queue,
        pause: (o: BarrierOwner) => { calling(() => { queue.pause(o); }); },
        resume: (o: BarrierOwner) => { calling(() => { queue.resume(o); }); },
        onBarrier: (fn: () => void) => queue.onBarrier(() => {
          if (called || !mutants.claimUnsaid) fn();
        }),
        atRisk: () => {
          armed ||= queue.atRisk();
          if (mutants.guardStays) return armed;
          if (mutants.placeUnsaid) return bare.size > 0;
          return mutants.waitingNotCounted ? lane > 0 : queue.atRisk();
        },
        onAtRisk: (fn: () => void) => {
          riskHeard.add(fn);
          return queue.onAtRisk(fn);
        },
        keepsUp: () => queue.keepsUp() ||
          (mutants.recoveryUnheeded && queue.holds("recovery") && !queue.atRisk()),
        putBack: async (claims: Parameters<typeof queue.putBack>[0]) => {
          if (mutants.placeNotKept) return queue.putBack(Promise.resolve(await claims));
          if (!mutants.startupUnlimited) return queue.putBack(claims);
          // The limit alone ends the wait with nothing claimed.
          return queue.putBack(claims.then((taken) =>
            taken.length > 0 ? taken : new Promise<never>(() => undefined)));
        },
        putBackLate: (claim: Claim) => {
          if (mutants.lateUnheeding) return queue.putBack(Promise.resolve([claim]));
          if (!mutants.lateInLine) return queue.putBackLate(claim);
          const free = (): boolean => (["startup", "poison", "recovery"] as const)
            .every((o) => !queue.holds(o));
          return queue.putBack(new Promise((resolve) => {
            const look = (): void => { if (free()) resolve([claim]); };
            queue.onBarrier(look);
            look();
          }));
        },
        waiting: () => mutants.copiesNotWaiting ? queue.atRisk() : queue.waiting(),
        onUnsentInMemory: (fn: Parameters<typeof queue.onUnsentInMemory>[0]) =>
          queue.onUnsentInMemory((lost, kept) => {
            if (mutants.copiesLost) fn(lost + kept, 0);
            else fn(lost, kept);
          }),
        settleDiscarded: (batches: Parameters<typeof queue.settleDiscarded>[0]) => {
          batches.forEach((b) => { end(b.batch_id); });
          if (!mutants.discardUnsaid) queue.settleDiscarded(batches);
        },
        holds: (o: BarrierOwner) => !mutants.holdsNothing && queue.holds(o),
        deliverLeased: async (...[batch, beforePost]: Parameters<typeof queue.deliverLeased>) => {
          mutants.inLeased = true;
          mutants.leasedBatch = batch.batch_id;
          try {
            return await queue.deliverLeased(batch, () => {
              if (!(mutants.laneAheadUnasked && mutants.headDue)) beforePost();
            });
          } finally {
            mutants.inLeased = false;
            mutants.leasedBatch = null;
          }
        },
      };
    },
  };
});

vi.mock("../../sync/clientRuntime", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/clientRuntime")>();
  return {
    ...real,
    createClientRuntime: (deps: ClientRuntimeDeps) => {
      const runtime = real.createClientRuntime({
        ...deps,
        queue: {
          ...deps.queue,
          resume: (o) => {
            const kept = mutants.keepPoison ||
              (mutants.partUnmatchedKeeps && mutants.marksFound.size > 1);
            if (!(kept && o === "poison")) deps.queue.resume(o);
          },
          onPoisonMarkFailed: (fn) => deps.queue.onPoisonMarkFailed((failure) => {
            fn(failure);
            if (mutants.markFailureFrees) deps.queue.resume("poison");
          }),
          onPoisonMarkUnmatched: (fn) => deps.queue.onPoisonMarkUnmatched(() => {
            mutants.marksFound.clear();
            if (!mutants.unmatchedKeeps) fn();
          }),
        },
      });
      return {
        ...runtime,
        discardPoisonIntents: () => {
          if (mutants.discardKeeps) {
            deps.queue.discardPoisonIntents();
            return Promise.resolve();
          }
          const done = runtime.discardPoisonIntents();
          if (mutants.discardFrees) deps.queue.resume("poison");
          return done;
        },
      };
    },
  };
});

const NUM_RUNS = 10_000;
const TIME_LIMIT_MS = 15_000;

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

const disarm = (): void => {
  mutants.resumeClearsAll = false;
  mutants.drainIgnoresHolders = false;
  mutants.markAfterRpc = false;
  mutants.holdsNothing = false;
  mutants.keepPoison = false;
  mutants.discardFrees = false;
  mutants.discardKeeps = false;
  mutants.markFailureFrees = false;
  mutants.unmatchedKeeps = false;
  mutants.partUnmatchedKeeps = false;
  mutants.marksFound.clear();
  mutants.skipLaneAhead = false;
  mutants.laneAheadUnasked = false;
  mutants.leasedNotTerminal = false;
  mutants.laneAheadNotTerminal = false;
  mutants.waitingNotCounted = false;
  mutants.guardStays = false;
  mutants.recoveryUnheeded = false;
  mutants.thrownReadUnasked = false;
  mutants.readThrew = false;
  mutants.discardUnsaid = false;
  mutants.claimUnsaid = false;
  mutants.copyGoneAtOnce = false;
  mutants.copyGoneStored = false;
  mutants.copyGoneLost = false;
  mutants.copyOutstays = false;
  mutants.placeUnsaid = false;
  mutants.copyStays = false;
  mutants.fullUnsaid = false;
  mutants.copiesLost = false;
  mutants.copiesNotWaiting = false;
  mutants.orderUnsaid = false;
  mutants.lateUnheeding = false;
  mutants.lateInLine = false;
  mutants.startupUnlimited = false;
  mutants.placeNotKept = false;
  mutants.atTheEnd = false;
  mutants.latePutFirst = false;
  mutants.timedOutMissed = false;
  mutants.nothingUncalledFrom = Infinity;
  mutants.goneOnFailure = false;
  mutants.goneUnshown = false;
  mutants.lockOutstays = false;
  mutants.draftTwice = false;
  mutants.replicaInLane = false;
  mutants.liveTaken = false;
  mutants.allLeft = false;
  mutants.allAskedFor = false;
  mutants.notTerminal = new WeakSet();
};

expectMutantsCaught({
  suite: "queue property",
  mutants: {
    "a resume that clears every owner breaks the barrier": {
      catches: ["barrier", "claim"], disarm,
      arm: () => { mutants.resumeClearsAll = true; },
    },
    "a drain that posts past the holders breaks the barrier": {
      catches: ["barrier"], disarm,
      arm: () => { mutants.drainIgnoresHolders = true; },
    },
    "marking a batch only after its persist reply breaks the order": {
      catches: ["order"], disarm,
      arm: () => {
        mutants.markAfterRpc = true;
        mutants.isLost = (id) => [...lostReplyIds].some((lost) => lost === id);
      },
    },
    "a queue that never reports a claim breaks the claim": {
      catches: ["claim"], disarm,
      arm: () => { mutants.holdsNothing = true; },
    },
    "a queue that does not say it claimed is not heard": {
      catches: ["heard"], disarm,
      arm: () => { mutants.claimUnsaid = true; },
    },
    "a poison repair that never releases its claim breaks the release": {
      catches: ["release"], disarm,
      arm: () => { mutants.keepPoison = true; },
    },
    "a discard that frees poison under a running repair breaks the claim": {
      catches: ["claim", "barrier"], disarm,
      arm: () => { mutants.discardFrees = true; },
    },
    "a discard that keeps poison with no repair running breaks the release": {
      catches: ["release"], disarm,
      arm: () => { mutants.discardKeeps = true; },
    },
    "a failed mark that frees poison breaks the claim": {
      catches: ["claim", "barrier"], disarm,
      arm: () => { mutants.markFailureFrees = true; },
    },
    "an unmatched round that keeps poison breaks the release": {
      catches: ["release"], disarm,
      arm: () => { mutants.unmatchedKeeps = true; },
    },
    "a leased flush that skips the lane ahead breaks the order": {
      catches: ["order"], disarm,
      arm: () => { mutants.skipLaneAhead = true; },
    },
    "a leased flush that asks only after the lane ahead breaks the barrier": {
      catches: ["barrier"], disarm,
      arm: () => { mutants.laneAheadUnasked = true; },
    },
    "a leased flush that ignores a rejection breaks the claim": {
      catches: ["claim", "barrier"], disarm,
      arm: () => { mutants.leasedNotTerminal = true; },
    },
    "a leased flush that ignores a lane entry's rejection breaks the claim": {
      catches: ["claim", "barrier"], disarm,
      arm: () => { mutants.laneAheadNotTerminal = true; },
    },
    "an unload guard armed by the lane alone misses a waiting batch": {
      catches: ["unload"], disarm,
      arm: () => { mutants.waitingNotCounted = true; },
    },
    "an unload guard that never lifts asks with nothing to lose": {
      catches: ["unload"], disarm,
      arm: () => { mutants.guardStays = true; },
    },
    "a queue that keeps up under a recovery asks nothing about a draft": {
      catches: ["unload"], disarm,
      arm: () => { mutants.recoveryUnheeded = true; },
    },
    "a copy that goes at the enqueue is missed": {
      catches: ["copy"], disarm,
      arm: () => { mutants.copyGoneAtOnce = true; },
    },
    "a stored batch's copy that goes under a lane entry is missed": {
      catches: ["copy"], disarm,
      arm: () => { mutants.copyGoneStored = true; },
    },
    "a lost reply's copy that goes under its lane entry is missed": {
      catches: ["copy"], disarm,
      arm: () => { mutants.copyGoneLost = true; },
    },
    "a stored batch's copy that waits for a lane it never followed stays": {
      catches: ["copy"], disarm,
      arm: () => { mutants.copyOutstays = true; },
    },
    "a stored batch with no copy whose place is not counted is missed": {
      catches: ["unload"], disarm,
      arm: () => { mutants.placeUnsaid = true; },
    },
    "a copy that never goes is one too many": {
      catches: ["copy"], disarm,
      arm: () => { mutants.copyStays = true; },
    },
    "a batch with no copy that counts as copied is not asked about": {
      catches: ["unload"], disarm,
      arm: () => { mutants.fullUnsaid = true; },
    },
    "a lane entry with a copy that is told as lost miscounts the lane": {
      catches: ["lane"], disarm,
      arm: () => { mutants.copiesLost = true; },
    },
    "a batch that does not say what it follows leaves its place unknown": {
      catches: ["behind"], disarm,
      arm: () => { mutants.orderUnsaid = true; },
    },
    "a batch said to follow one with no copy leaves its place unknown": {
      catches: ["behind"], disarm,
      arm: () => { mutants.fullUnsaid = true; },
    },
    "a queue that forgets its copied batches says none waits": {
      catches: ["waiting"], disarm,
      arm: () => { mutants.copiesNotWaiting = true; },
    },
    "a late put-back that asks nobody comes under a holder": {
      catches: ["hold"], disarm,
      arm: () => { mutants.lateUnheeding = true; },
    },
    "a late put-back that waits in line holds up the edits": {
      catches: ["typing"], disarm,
      arm: () => { mutants.lateInLine = true; },
    },
    "a startup that waits for ever for the locks holds up the edits": {
      catches: ["typing"], disarm,
      arm: () => { mutants.startupUnlimited = true; },
    },
    "a startup put-back that keeps no place comes after the edits": {
      catches: ["order"], disarm,
      arm: () => { mutants.placeNotKept = true; },
    },
    "a batch put back at the end always breaks the order": {
      catches: ["order"], disarm,
      arm: () => { mutants.atTheEnd = true; },
    },
    "a put-back that goes ahead of the whole queue breaks the order": {
      catches: ["order"], disarm,
      arm: () => { mutants.latePutFirst = true; },
    },
    "a read that misses a put-back that timed out breaks the order": {
      catches: ["order"], disarm,
      arm: () => { mutants.timedOutMissed = true; },
    },
    "a put-back said to be done with no call is noticed": {
      catches: ["put back"], disarm,
      arm: () => { mutants.nothingUncalledFrom = 1; },
    },
    "a put-back that fails and drops the copies loses them": {
      catches: ["kept"], disarm,
      arm: () => { mutants.goneOnFailure = true; },
    },
    "a refused draft's copy that goes with its claim is missed": {
      catches: ["kept"], disarm,
      arm: () => { mutants.goneUnshown = true; },
    },
    "a copy that outlives its put-back is one too many": {
      catches: ["kept"], disarm,
      arm: () => { mutants.copyStays = true; },
    },
    "a claim that is left and keeps its lock is noticed": {
      catches: ["lock"], disarm,
      arm: () => { mutants.lockOutstays = true; },
    },
    "a draft put back beside its batch is noticed": {
      catches: ["put back"], disarm,
      arm: () => { mutants.draftTwice = true; },
    },
    "a replica's entries put in the lane are noticed": {
      catches: ["kept", "delivery"], disarm,
      arm: () => { mutants.replicaInLane = true; },
    },
    "a claim left though it could be taken is noticed": {
      catches: ["put back"], disarm,
      arm: () => { mutants.allLeft = true; },
    },
    "a lock kept though its entries can only be left is noticed": {
      catches: ["lock"], disarm,
      arm: () => { mutants.allAskedFor = true; },
    },
    "a live tab's entries taken are noticed": {
      catches: ["put back"], disarm,
      arm: () => { mutants.liveTaken = true; },
    },
    "a reset that does not say what it discarded breaks the discard": {
      catches: ["discard"], disarm,
      arm: () => { mutants.discardUnsaid = true; },
    },
    "a drain that asks no barrier after a read that throws breaks it": {
      catches: ["barrier"], disarm,
      arm: () => { mutants.thrownReadUnasked = true; },
    },
    "a drain that asks nothing after a read that throws posts offline": {
      catches: ["offline"], disarm,
      arm: () => { mutants.thrownReadUnasked = true; },
    },
  },
  arbs: [queueCommands],
  problems: async (_, cmds: QueueCmd[]) => runQueueExample(cmds, () => undefined),
  numRuns: NUM_RUNS, limitMs: TIME_LIMIT_MS,
});

// The first refusal's row is gone before its mark, which fails, so the next
// round marks it beside the second's.
const refused = (mark: "ok" | "fails"): QueueCmd =>
  ({ t: "edit", persist: "ok", refusal: "none", bad: true, mark, full: false });
const ONE_ROW_OF_TWO: readonly QueueCmd[] = [
  refused("fails"), { t: "recoveryStart" }, { t: "resetEnd" },
  refused("ok"), { t: "recoveryStart" }, { t: "recoveryFlush" },
];

test("the repair of one refused batch frees another that has no row", async () => {
  disarm();
  expect(await runQueueExample(ONE_ROW_OF_TWO, () => undefined)).toEqual([]);
});

test("a claim kept after such a repair breaks the release", async () => {
  disarm();
  mutants.partUnmatchedKeeps = true;
  try {
    expect(await runQueueExample(ONE_ROW_OF_TWO, () => undefined))
      .toEqual(["release: poison still held by the queue"]);
  } finally {
    disarm();
  }
});

// Two tabs that each kept a refused draft end, so neither call has anything to
// store. The refused edit's poison claim makes the first wait again, and the
// second goes ahead of it.
const TWO_WITH_NOTHING: readonly QueueCmd[] = [
  { t: "past", unusable: false, slow: true, loads: [{ replica: true, sent: 0, fate: "ok", edits: [
    { kind: "batch", stored: true, heard: false, bad: false },
    { kind: "batch", stored: false, heard: false, bad: true }] }] },
  { t: "tabEdit", tab: 1, kind: "refused", bad: true },
  { t: "tabEdit", tab: 0, kind: "refused", bad: true },
  { t: "tabDies", tab: 1, fate: "ok" }, { t: "retryTimer" }, { t: "tabDies", tab: 0, fate: "ok" },
  { t: "edit", persist: "lostReply", refusal: "none", bad: true, mark: "unmatched", full: true },
  { t: "respond", kind: "ack" }, { t: "recoveryStart" },
];

test("two calls with nothing to store are told apart, out of order", async () => {
  disarm();
  expect(await runQueueExample(TWO_WITH_NOTHING, () => undefined)).toEqual([]);
});

test("the second of two such put-backs is missed when it makes no call", async () => {
  disarm();
  mutants.nothingUncalledFrom = 2;
  try {
    expect(await runQueueExample(TWO_WITH_NOTHING, () => undefined))
      .toContain("put back: load 2 is stored, uncalled");
  } finally {
    disarm();
  }
});
