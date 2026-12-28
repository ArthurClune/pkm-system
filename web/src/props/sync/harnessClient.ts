// pattern: Imperative Shell
// One simulated device: the real replica worker handlers over a
// MessageChannel, under createSyncSession, the composition SyncProvider
// runs, over an in-memory sqlite database that survives reloads. The
// harness drives the socket status itself where the app's socket would.
//
// Two things are stood in for. The open outline editors: the harness mounts
// none, so the outline repair's repairSessions is one authoritative read
// through this client's transport, of pt_seed_6's block: live for the whole
// example, so the read succeeds online whatever a Rename has done to page
// titles. It fails while the client is offline, as the real repair's does,
// so a lane rejection whose repair is cut off by the network is left for
// the next connect to retry. And the replica the session sees: one wrapper
// over the worker's client that injects the drawn faults (a lost enqueue
// reply, a timed-out first applySnapshot, a death at needs-bootstrap) and
// records what startup discovery finds poisoned.
//
// A "life" is one page load. reload() ends it the way a browser ends one by
// killing the worker and the page's fetches: the transport discards replies
// to the old life's requests and refuses its new ones, the old worker
// handlers finish what they had already received and then lose the
// database, and the old ports close, so nothing from an old promise chain
// can write into the database the new life opens.
//
// A worker can die mid-life (killWorker): its RPC client turns terminal, as
// when a real worker throws, so every later call rejects with worker-error,
// while the requests it had already received finish as a crash just after
// them would leave the file. Only a reload brings a new worker.
//
// A mark fault answers the next markPoisoned call of whichever life makes it:
// a failure that is not session-fatal, as a busy worker's would be, or a
// round that finds no row, as one does after a reset took the rejected row.
// The second removes the row first, so the rejected batch is gone for good.
//
// The recovery lease runs on the suite's clock (suiteClock.ts), shortened to
// HARNESS_LEASE_MS, with the client's renewal interval and stall bound scaled
// to it, keeping the rule the real constants keep: a live client abandons a
// stalled download and gives the gate back before the worker's lease would
// expire. Every LEASE_EXPIRED refusal of a renewal, commit or abort is
// recorded with the life's state at the time, for the oracle's lease held.
//
// A page load's first connect comes, by default, once the startup has
// finished. In the app it need not: the socket's onStatus is a macrotask
// that can land at any await inside runtime.startup(), and the session's
// first connect then waits on the startup's pending read and the startup
// run itself. A load given connectAt connects that many ticks after its
// mount begins instead, whether or not the startup has finished.
import type { BatchId, SyncSeq } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import { createReplica, type Replica } from "../../replica/client";
import { RpcLifecycleError } from "../../replica/errors";
import { computeEditability, heldForPoison, type ReplicaMode, type SyncEvent,
         type SyncProblem } from "../../sync/syncState";
import type { ReplicaDb } from "../../replica/db";
import { getMeta } from "../../replica/meta";
import { allBatches } from "../../replica/queue";
import { serveRpc, toPortLike } from "../../replica/rpc";
import { failingOnce, openRawTestDb } from "../../replica/testDb";
import { LEASE_EXPIRED } from "../../replica/recoveryLease";
import { buildHandlers } from "../../replica/workerHandlers";
import type { OpQueue, PoisonEvent, WriteTicket } from "../../sync/opQueue";
import type { ReplicaSync } from "../../sync/replicaSync";
import { createSyncSession, type SyncSession } from "../../sync/session";
import { BAD_UID } from "./arbitraries";
import { repairRunning } from "./bannerModel";
import type { ServerControl } from "./serverControl";
import { after, suiteClock, suiteNow } from "./suiteClock";
import { createTransport, type Broken, type Pacing, type Transport, type TransportOptions,
         type TransportLife } from "./transport";
import { clientIdOf, batchIdOf, seqOf } from "../../test-helpers";

/** The worker's recovery lease in the harness, and the client's renewal
 * interval and stall bound, in the real constants' proportions. */
export const HARNESS_LEASE_MS = 400;
export const HARNESS_RECOVERY_TIMING = { renewEveryMs: 50, stallMs: 100 };
if (HARNESS_RECOVERY_TIMING.stallMs + HARNESS_RECOVERY_TIMING.renewEveryMs >= HARNESS_LEASE_MS) {
  throw new Error("the harness's stall bound plus its renewal interval must be under its lease");
}
/** A slow answer's pieces come well inside the stall bound and outlast the
 * lease about two and a half times over. */
export const HARNESS_PACING: Pacing = { pieceMs: 50, pieces: 20 };

/** A renewal, commit or abort the worker refused as expired, and whether
 * the life had ended (a reload) or its worker had died at the time. */
export interface LeaseRefusal {
  call: "renew" | "commit" | "abort";
  life: number;
  ended: boolean;
  workerDead: boolean;
}

/** One recovery run that got its lease. */
export interface RecoveryRecord {
  /** When its prepareRecovery was called: the lease's first deadline is a
   * lease-length after it. */
  calledAt: number;
  /** Renewals the worker accepted. */
  renewals: number;
  committedAt: number | null;
  /** The run gave its lease back after one of this transport's paced
   * answers stalled. */
  abandonedOnStall: boolean;
}

export interface HarnessClient {
  readonly name: string;
  /** Survives reload. */
  readonly db: ReplicaDb;
  readonly transport: Transport;
  /** The current life's instances; reload() replaces them. */
  readonly queue: OpQueue;
  readonly replica: Replica;
  readonly replicaSync: ReplicaSync;
  /** Every ticket's batch id, in enqueue order, across lives. */
  readonly enqueued: BatchId[];
  /** Batch ids reported rejected: through onPoison, found poisoned by a
   * page load's startup discovery, or met by a mark that found no row. */
  readonly poisoned: BatchId[];
  /** Errors reported through onDesync. */
  readonly desyncs: unknown[];
  /** Every event the session folds, in order, across lives. */
  readonly syncEvents: SyncEvent[];
  /** The events the current life's session has folded, in order. */
  lifeEvents(): readonly SyncEvent[];
  /** Whether the current life's queue holds a poison or startup claim. */
  heldForPoison(): boolean;
  /** The next markPoisoned call throws an error that is not session-fatal. */
  failNextMark(): void;
  /** The next markPoisoned call finds no row: the row is deleted first. */
  unmatchNextMark(): void;
  /** This life met an injected mark failure, and the harness has given it
   * no Retry or Discard since. */
  failedMarkUnanswered(): boolean;
  /** A mark fault armed and not yet met. */
  markFaultArmed(): boolean;
  /** Each mark fault that fired, across lives, with where it met the
   * runtime: "fails during a repair", "unmatched at startup", and so on. */
  readonly markFaultsFired: readonly string[];
  /** Disarms any mark fault. */
  clearMarkFaults(): void;
  /** The banner's Discard (Sync.discardProblem). */
  discard(): Promise<void>;
  /** The banner's Retry (Sync.retryProblem). */
  retry(): Promise<void>;
  /** Every recovery run's lease refused as expired, across lives. */
  readonly leaseRefusals: readonly LeaseRefusal[];
  /** Every recovery run that got a lease, across lives. */
  readonly recoveries: readonly RecoveryRecord[];
  /** Entries in the queue's in-memory lane (lost by a reload). */
  unsentInMemory(): number;
  /** The socket coming up. */
  online(): Promise<void>;
  /** The socket going down. */
  offline(): void;
  /** Enqueues `ops` and waits for persistence only; delivery runs in the
   * background, as in the app. */
  edit(ops: BlockOp[]): Promise<BatchId>;
  /** Pulls now and waits for the pull to finish. */
  pull(): Promise<void>;
  /** How the last pull() met replicaSync: alone, joining a pull in flight,
   * or joining one while a poison repair owned recovery (that pass may be
   * left to the repair, and the join must still get a pass of its own). */
  lastPullJoin(): PullJoin;
  /** A websocket seq frame: not awaited. */
  nudge(seq: SyncSeq, force?: boolean): void;
  /** The next pending_ops INSERT throws. */
  failNextWrite(): void;
  /** A failNextWrite whose INSERT has not yet come. */
  writeFailArmed(): boolean;
  /** Batches pushed into the lane, across lives: how often writeFails and
   * lostReply fired together. */
  lanePushes(): number;
  /** The next enqueue's reply times out on the main thread while the worker
   * still stores the row, as when a recovery lease holds the worker's gate
   * past the RPC timeout: the batch has a durable row and a lane copy. */
  loseNextReply(): void;
  /** A loseNextReply whose enqueue has not yet come. */
  lostReplyArmed(): boolean;
  /** How often loseNextReply fired, across lives. */
  lostReplies(): number;
  /** The batch ids whose pending_ops INSERT failed, in order: the lane sends
   * them from memory, unhashed, and their ops never reach the replica. */
  readonly laneBatches: readonly BatchId[];
  /** A page reload. Online, the new life connects `connectAt` ticks after
   * its mount begins (see StartOptions); offline, it does not connect. */
  reload(connectAt?: number): Promise<void>;
  /** The current life's replica worker dies. */
  killWorker(): void;
  /** The worker dies the moment replicaSync's next applyChanges answers
   * needs-bootstrap: a fixed scenario's way to land a death between a pull
   * pass that leaves recovery to a poison repair and the pass after it. */
  killOnNeedsBootstrap(): void;
  /** Armed, the next startup discovery's worker dies as it asks: a
   * reload's worker that dies before discovery answers. */
  dieAtDiscovery(armed: boolean): void;
  /** Whether the current life's worker has died. */
  workerDead(): boolean;
  /** Batches not yet committed when a worker died, across lives: durable
   * rows that wait for the next life, behind that life's lane. */
  readonly undeliveredAtDeath: ReadonlySet<BatchId>;
  /** Batches a dead worker's life pushed into the lane, across lives. */
  deathLanePushes(): number;
  /** Batches whose enqueue reply loseNextReply lost: a lane copy and a
   * durable row, across lives. */
  readonly lostReplyBatches: readonly BatchId[];
  /** How many batches an earlier life left undelivered the current one's
   * session told subscribeLocal of. */
  leftoversTold(): number;
  /** What was wrong with those tellings, across lives, and with how the
   * current life's tickets for them ended: call at rest. */
  leftoverFindings(): Promise<string[]>;
  /** The current life's session replica mode. */
  mode(): ReplicaMode;
  /** The current life's session problem: what the banner shows. */
  problem(): SyncProblem | undefined;
  /** The current life's replicaSync.appliedVersion(). */
  appliedVersion(): number | null;
  /** The current life's replicaSync.hasStarted(). */
  hasStarted(): boolean;
  /** Whether the current life's replicaSync has called init: a start was
   * attempted, rather than held back behind a poison repair. */
  startAttempted(): boolean;
  /** What the editor may do: computeEditability over the session's status
   * and mode, as SyncProvider derives canEdit. */
  canEdit(): boolean;
  /** Whether the current life's timed connect fired before its startup had
   * finished, or null when it had no timing or did not connect. */
  connectLanded(): ConnectLanding | null;
  /** sync_client_meta "cursor", 0 before the first bootstrap. */
  cursor(): SyncSeq;
  dispose(): Promise<void>;
}

/** What one page load's instances share with the harness. */
interface LifeState {
  events: SyncEvent[];
  /** The session's startup() has resolved. */
  startupDone: boolean;
  /** An injected mark failure no Retry or Discard has answered. */
  failedMarkUnanswered: boolean;
  workerDead: boolean;
  startAttempted: boolean;
  unsentInMemory: number;
  ended: boolean;
  /** The session's read of the leftovers. */
  leftoversRead: Promise<unknown>;
  /** Told to subscribeLocal before the startup had finished, when no edit
   * of this life's can have come. */
  leftovers: { id: BatchId | undefined; ticket: WriteTicket }[];
}

/** One page load's instances. */
interface Life {
  state: LifeState;
  session: SyncSession;
  /** The worker's client, unwrapped: the oracle's reads record nothing. */
  replica: Replica;
  /** The harness's own queue listeners. */
  offs: (() => void)[];
  /** This life's view of the shared database. */
  handle: LifeDb;
  /** One slot per non-empty enqueue, in call order: the queue mints ids in
   * the same order on its persist chain, and each mint fills the oldest
   * empty slot. */
  idSlots: { id?: BatchId }[];
  kill(): void;
}

const PENDING_INSERT = /^\s*INSERT INTO pending_ops/i;

export type ConnectLanding = "mid-startup" | "after startup";

export type PullJoin = "alone" | "joined" | "joined under poison";

/** How the client's first bootstrap goes. "fails": its first two snapshot
 * fetches answer 503. "timesOut": its first snapshot fetch answers 503 and
 * the next applySnapshot reply times out while the worker applies it. Either
 * way the mount's start and the first connect's both fail, unless the
 * connect joins the mount's, and only the backoff retries it. */
export type FirstStart = "ok" | "fails" | "timesOut";

/** The backoff's first delay for a client whose first start is drawn to
 * fail: the app's second would outlast most examples. */
export const FAST_RETRY_MS = 25;

export interface StartOptions {
  /** Ticks (event-loop turns, each a setTimeout of 0) after the first
   * mount begins at which the socket connects; absent, it connects once the
   * startup has finished. */
  connectAt?: number;
  firstStart?: FirstStart;
  /** For the teeth: each life's session is told that nothing was left. */
  hideLeftovers?: boolean;
}

/** `n` event-loop turns. */
async function ticks(n: number): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** A harness life always has a replica, so its session a replicaSync. */
function replicaSyncOf(session: SyncSession): ReplicaSync {
  const replicaSync = session.replicaSync;
  if (replicaSync === null) throw new Error("a harness session has no replicaSync");
  return replicaSync;
}

interface LifeDb {
  db: ReplicaDb;
  ended(): boolean;
  end(): void;
}

/** `db` for one life: unusable once `end` has run, as a dead worker's handle
 * is, while the database itself carries on for the next life. */
function lifeDb(current: () => ReplicaDb): LifeDb {
  let ended = false;
  const live = (): ReplicaDb => {
    if (ended) throw new Error("replica worker ended with its page load");
    return current();
  };
  return {
    db: {
      exec: (sql, params) => live().exec(sql, params),
      select: (sql, keys, params) => live().select(sql, keys, params),
      introspect: (sql, params) => live().introspect(sql, params),
      transaction: (fn) => live().transaction(fn),
    },
    ended: () => ended,
    end: () => { ended = true; },
  };
}

export async function startClient(
  name: string, server: ServerControl, broken?: Broken,
  transportOptions: TransportOptions = {},
  { connectAt, firstStart = "ok", hideLeftovers = false }: StartOptions = {},
): Promise<HarnessClient> {
  const raw = await openRawTestDb();
  const db = raw.db;
  const transport = createTransport(server, broken,
                                    { pacing: HARNESS_PACING, ...transportOptions });
  const enqueued: BatchId[] = [];
  const poisoned: BatchId[] = [];
  const desyncs: unknown[] = [];
  const syncEvents: SyncEvent[] = [];
  const leaseRefusals: LeaseRefusal[] = [];
  const recoveries: RecoveryRecord[] = [];
  // Stands in for the localStorage poison-intent store, and outlives a
  // reload as localStorage does.
  let poisonIntents: PoisonEvent[] = [];
  let minted = 0;
  let lives = 0;
  // failingOnce over the shared handle while a write failure is armed.
  let writeDb: ReplicaDb = db;
  let writeArmed = false;
  let lanePushes = 0;
  let loseArmed = false;
  let lostReplies = 0;
  const laneBatches: BatchId[] = [];
  const leftoverFindings: string[] = [];
  const undeliveredAtDeath = new Set<BatchId>();
  const lostReplyBatches: BatchId[] = [];
  let deathLanePushes = 0;
  let snapshotTimeoutArmed = firstStart === "timesOut";
  let markFault: "fails" | "unmatched" | null = null;
  const markFaultsFired: string[] = [];
  const retryBaseMs = firstStart === "ok" ? undefined : FAST_RETRY_MS;
  let disposed = false;

  /** The stored batches still to be delivered, oldest first. */
  const leftUndelivered = (): { id: BatchId; ops: string }[] => {
    const stored = db.select("SELECT 1 AS n FROM sqlite_master WHERE " +
      "type = 'table' AND name = 'pending_ops'", ["n"]).length > 0;
    return !stored ? [] : allBatches(db)
      .filter((b) => !b.poisoned
        && !poisonIntents.some((e) => e.batch_id === b.batch_id))
      .map((b) => ({ id: b.batch_id, ops: JSON.stringify(b.ops) }));
  };

  /** Runs `l`'s startup, by whose end every leftover has been told of. */
  const startLife = async (l: Life): Promise<void> => {
    const left = leftUndelivered();
    await l.session.startup();
    // A startup whose poison mark fails ends without waiting for the worker.
    await l.state.leftoversRead.catch(() => undefined);
    await ticks(1);
    l.state.startupDone = true;
    const told = l.state.leftovers.length;
    // A worker that died before it answered had nothing to tell.
    if (told === left.length || l.state.workerDead) return;
    leftoverFindings.push(
      `${name}: told of ${told} of the ${left.length} batches left`);
  };

  const buildLife = (doors: TransportLife): Life => {
    lives += 1;
    // A page load mints a new client id; batch ids carry on across lives.
    const clientId = clientIdOf(`proptest-${name}-${lives}`);
    const idSlots: { id?: BatchId }[] = [];
    const state: LifeState = {
      events: [], startupDone: false, failedMarkUnanswered: false,
      workerDead: false, startAttempted: false, unsentInMemory: 0, ended: false,
      leftoversRead: Promise.resolve(), leftovers: [],
    };
    const handle = lifeDb(() => writeDb);
    const channel = new MessageChannel();
    serveRpc(toPortLike(channel.port2), buildHandlers({
      openDb: async () => {
        if (handle.ended()) throw new Error("replica worker ended with its page load");
        return handle.db;
      },
      // Ends this life's view of the database, never the database: close
      // runs behind every request the worker had already received.
      closeDb: () => handle.end(),
      clockMs: suiteNow,
      after,
    }));
    const replica = createReplica(toPortLike(channel.port1), () => {
      channel.port1.close();
      channel.port2.close();
    }, { leaseMs: HARNESS_LEASE_MS, clock: suiteClock });
    const life = lives;
    /** Each lease's run, and the transport's stall count when it began. */
    const recoveryOf = new Map<string, { record: RecoveryRecord; stallsBefore: number }>();
    /** `sent`, with a refusal as expired recorded before it rejects. */
    const leaseCall = <T>(call: LeaseRefusal["call"], sent: Promise<T>): Promise<T> =>
      sent.catch((error: unknown) => {
        if (error instanceof Error && error.message === LEASE_EXPIRED) {
          leaseRefusals.push({ call, life, ended: state.ended, workerDead: state.workerDead });
        }
        throw error;
      });
    // A dead worker's enqueue goes to the lane unhashed, as a failed write
    // does; one in flight at the death may also have stored its row.
    const deadLane = <T>(batchId: BatchId, sent: Promise<T>): Promise<T> =>
      sent.catch((error: unknown) => {
        if (error instanceof RpcLifecycleError && error.kind === "worker-error") {
          laneBatches.push(batchId);
          deathLanePushes += 1;
        }
        throw error;
      });
    // The session's replica. Each override has one caller: only the queue
    // enqueues and marks, only replicaSync calls init, applyChanges,
    // applySnapshot and the recovery lease's calls, and only the runtime
    // asks for poisonedBatches.
    let readLeftovers = false;
    const sessionReplica: Replica = {
      ...replica,
      // The session's own read of the leftovers is a life's first.
      pendingBatches: () => {
        if (readLeftovers) return replica.pendingBatches();
        readLeftovers = true;
        const read = hideLeftovers ? Promise.resolve([])
          : replica.pendingBatches();
        state.leftoversRead = read;
        return read;
      },
      // A lost reply rejects on this side while the worker's write goes on.
      // Not with a write failure armed, whose INSERT would store nothing.
      enqueue: (ops, batchId) => {
        if (!loseArmed || writeArmed || state.workerDead) {
          return deadLane(batchId, replica.enqueue(ops, batchId));
        }
        loseArmed = false;
        lostReplies += 1;
        lostReplyBatches.push(batchId);
        replica.enqueue(ops, batchId).catch(() => undefined);
        return Promise.reject(new RpcLifecycleError(
          "timeout", "proptest: replica RPC enqueue timed out"));
      },
      init: () => {
        state.startAttempted = true;
        return replica.init();
      },
      applyChanges: async (feed, expectedPendingIds) => {
        const res = await replica.applyChanges(feed, expectedPendingIds);
        if (killOnNeedsBootstrap && res.status === "needs-bootstrap") {
          killOnNeedsBootstrap = false;
          killCurrent();
        }
        return res;
      },
      // A first applySnapshot drawn to time out rejects here while the
      // worker applies it.
      applySnapshot: (snapshot, expectedPendingIds) => {
        if (!snapshotTimeoutArmed) return replica.applySnapshot(snapshot, expectedPendingIds);
        snapshotTimeoutArmed = false;
        replica.applySnapshot(snapshot, expectedPendingIds).catch(() => undefined);
        return Promise.reject(new RpcLifecycleError(
          "timeout", "proptest: replica RPC applySnapshot timed out"));
      },
      prepareRecovery: async () => {
        const calledAt = suiteNow();
        const stallsBefore = transport.stalls();
        const lease = await replica.prepareRecovery();
        const record: RecoveryRecord = {
          calledAt, renewals: 0, committedAt: null, abandonedOnStall: false,
        };
        recoveries.push(record);
        recoveryOf.set(lease.token, { record, stallsBefore });
        return lease;
      },
      renewRecovery: async (token) => {
        await leaseCall("renew", replica.renewRecovery(token));
        const run = recoveryOf.get(token);
        if (run) run.record.renewals += 1;
      },
      commitRecovery: async (token, input) => {
        await leaseCall("commit", replica.commitRecovery(token, input));
        const run = recoveryOf.get(token);
        if (run) run.record.committedAt = suiteNow();
      },
      abortRecovery: async (token) => {
        await leaseCall("abort", replica.abortRecovery(token));
        const run = recoveryOf.get(token);
        if (run) run.record.abandonedOnStall = transport.stalls() > run.stallsBefore;
      },
      markPoisoned: async (id, error, batchId) => {
        const fault = markFault;
        markFault = null;
        if (fault !== null) {
          markFaultsFired.push(`${fault} ${!state.startupDone ? "at startup"
            : repairRunning(state.events) ? "during a repair" : "at rest"}`);
        }
        if (fault === "fails") {
          state.failedMarkUnanswered = true;
          throw new Error("proptest: injected mark failure");
        }
        if (fault === "unmatched") {
          // Rejected and gone: nothing will report or repair it.
          if (!poisoned.includes(batchId)) poisoned.push(batchId);
          await replica.deleteBatch(id, batchId);
        }
        return replica.markPoisoned(id, error, batchId);
      },
      // Startup discovery. A rejection whose onPoison died with the page
      // load before (its mark landed while that life was being torn down)
      // is found here, surfaced and repaired by this one.
      poisonedBatches: async () => {
        if (dieAtDiscovery) {
          dieAtDiscovery = false;
          killCurrent();
        }
        const found = await replica.poisonedBatches();
        for (const event of found) {
          if (!poisoned.includes(event.batch_id)) poisoned.push(event.batch_id);
        }
        return found;
      },
    };
    const session = createSyncSession({
      replica: sessionReplica,
      clientId,
      fetchJson: doors.fetchJson,
      queue: {
        post: doors.post,
        poisonStore: {
          read: () => [...poisonIntents],
          write: (intents) => { poisonIntents = [...intents]; },
        },
        newBatchId: () => {
          minted += 1;
          const id = batchIdOf(`batch-${name}-${minted}`);
          enqueued.push(id);
          const slot = idSlots.find((s) => s.id === undefined);
          if (slot) slot.id = id;
          return id;
        },
      },
      retryBaseMs,
      recoveryTiming: HARNESS_RECOVERY_TIMING,
      clock: suiteClock,
      outlines: {
        track: () => undefined,
        trackLeftover: () => undefined,
        hear: () => undefined,
        forgetLeftovers: () => undefined,
        retryPutOffReads: () => undefined,
        attachReplay: () => undefined,
        repairSessions: async (onStable) => {
          await doors.fetchJson(`/api/block/${BAD_UID}`);
          onStable();
        },
      },
      isMounted: () => !state.ended,
      report: {
        status: () => undefined,
        replicaState: () => undefined,
        problem: () => undefined,
        resync: () => undefined,
        pending: () => undefined,
        unsentInMemory: (n) => {
          if (n > state.unsentInMemory) lanePushes += n - state.unsentInMemory;
          state.unsentInMemory = n;
        },
        event: (event) => {
          syncEvents.push(event);
          state.events.push(event);
        },
      },
    });
    const left = leftUndelivered();
    const offs = [
      session.actions.subscribeLocal(({ ticket, ops }) => {
        if (state.startupDone) return;
        const next = left[state.leftovers.length];
        if (JSON.stringify(ops) !== next?.ops) {
          leftoverFindings.push(`${name} life ${life}: told of ` +
            `${JSON.stringify(ops)}, not of ${next?.id ?? "nothing"}`);
        }
        state.leftovers.push({ id: next?.id, ticket });
      }),
      session.queue.onDesync((desync) => { desyncs.push(desync.error); }),
      session.queue.onPoison((event) => { poisoned.push(event.batch_id); }),
    ];
    return {
      state, session, replica, offs, handle, idSlots,
      kill: () => {
        state.workerDead = true;
        // what a Worker's error event does to the RPC client (rpc.ts)
        toPortLike(channel.port1).onerror?.({ message: "proptest: replica worker died" });
      },
    };
  };

  /** Ends a life whose transport doors are already severed, so that any of
   * its work still in flight fails at its next request instead of waiting
   * on the network. */
  const endLife = async (l: Life): Promise<void> => {
    l.state.ended = true;
    l.offs.forEach((off) => off());
    // useSocketLifecycle's teardown order: the session, then SyncProvider's
    // disposeOwned (the replica).
    l.session.dispose();
    try {
      // close queues behind every request the old worker already received,
      // so this resolves once that work has finished; then the ports close.
      await l.replica.dispose();
    } finally {
      // A close that timed out must still cut the old life off from the
      // shared database.
      l.handle.end();
    }
  };

  if (firstStart !== "ok") transport.arm("snapshot5xx");
  if (firstStart === "fails") transport.arm("snapshot5xx");
  let life = buildLife(transport.newLife());
  let offline = false;

  // The harness awaits the connect chain the app's socket handler leaves
  // running.
  const goOnline = (l: Life): Promise<void> => {
    offline = false;
    transport.setOffline(false);
    return l.session.onSocketStatus(true);
  };

  const goOffline = (l: Life): void => {
    offline = true;
    transport.setOffline(true);
    void l.session.onSocketStatus(false);
  };

  let landed: ConnectLanding | null = null;
  let killOnNeedsBootstrap = false;
  let dieAtDiscovery = false;
  const killCurrent = (): void => {
    if (life.state.workerDead) return;
    const committed = transport.committed;
    for (const id of enqueued) if (!committed.has(id)) undeliveredAtDeath.add(id);
    life.kill();
  };
  let lastJoin: PullJoin = "alone";

  /** A page load that connects: the mount, and the socket's first connect
   * either once the startup has finished or `at` ticks after the mount
   * begins, running alongside whatever of the startup is left. */
  const load = async (l: Life, at: number | undefined): Promise<void> => {
    landed = null;
    if (at === undefined) {
      await startLife(l);
      await goOnline(l);
      return;
    }
    let mountDone = false;
    const mounted = startLife(l).finally(() => {
      mountDone = true;
      l.state.startupDone = true;
    });
    // Rejected while the ticks run, it is still awaited below.
    mounted.catch(() => undefined);
    await ticks(at);
    landed = mountDone ? "after startup" : "mid-startup";
    await Promise.all([mounted, goOnline(l)]);
  };

  await load(life, connectAt);

  return {
    name,
    db,
    transport,
    get queue() { return life.session.queue; },
    get replica() { return life.replica; },
    get replicaSync() { return replicaSyncOf(life.session); },
    enqueued,
    poisoned,
    desyncs,
    syncEvents,
    lifeEvents: () => life.state.events,
    heldForPoison: () => heldForPoison(life.session.queue.holds),
    failNextMark() { markFault = "fails"; },
    unmatchNextMark() { markFault = "unmatched"; },
    markFaultArmed: () => markFault !== null,
    markFaultsFired,
    clearMarkFaults() { markFault = null; },
    failedMarkUnanswered: () => life.state.failedMarkUnanswered,
    discard: () => {
      life.state.failedMarkUnanswered = false;
      return life.session.actions.discardProblem();
    },
    retry: () => {
      life.state.failedMarkUnanswered = false;
      return life.session.actions.retryProblem();
    },
    leaseRefusals,
    recoveries,
    unsentInMemory: () => life.state.unsentInMemory,
    online: () => goOnline(life),
    offline: () => goOffline(life),
    async edit(ops) {
      if (ops.length === 0) throw new Error("an edit needs at least one op");
      const l = life;
      const slot: { id?: BatchId } = {};
      l.idSlots.push(slot);
      const ticket = l.session.actions.enqueue(ops);
      await ticket.settled;
      // The mint precedes the replica write that settles the ticket, so the
      // slot is filled unless the queue was disposed before persisting.
      if (slot.id === undefined) throw new Error("the queue minted no batch id");
      return slot.id;
    },
    async pull() {
      const l = life;
      const latest = await server.latestSeq();
      // A reload while the seq was read ended this life: never call into it.
      if (l.state.ended) return;
      const replicaSync = replicaSyncOf(l.session);
      // idle() hands out the one in-flight pull, or a fresh resolved promise
      const inFlight = replicaSync.idle() === replicaSync.idle();
      lastJoin = !inFlight ? "alone"
        : l.session.queue.holds("poison") ? "joined under poison" : "joined";
      // Forced: a rotated generation keeps the journal's seq, and a pull must
      // still run to find it.
      replicaSync.onSeq(latest, true);
      await replicaSync.idle();
    },
    lastPullJoin: () => lastJoin,
    nudge(seq, force = false) {
      replicaSyncOf(life.session).onSeq(seq, force);
    },
    failNextWrite() {
      const failing = failingOnce(db, PENDING_INSERT, "proptest: injected write failure");
      writeArmed = true;
      writeDb = {
        ...failing,
        exec(sql, params) {
          // The first matching INSERT is the one failingOnce throws on.
          if (writeArmed && PENDING_INSERT.test(sql)) {
            writeArmed = false;
            const batch = params?.[0];
            if (typeof batch !== "string") throw new Error("proptest: a pending insert without a batch id");
            laneBatches.push(batchIdOf(batch));
          }
          failing.exec(sql, params);
        },
      };
    },
    writeFailArmed: () => writeArmed,
    lanePushes: () => lanePushes,
    loseNextReply() { loseArmed = true; },
    lostReplyArmed: () => loseArmed,
    lostReplies: () => lostReplies,
    laneBatches,
    async reload(at) {
      // Severed first: the old life's fetches fail now rather than after
      // the network answers, which also releases any recovery lease it holds.
      const doors = transport.newLife();
      await endLife(life);
      // A dispose that ran while the old life was ending has closed the DB:
      // a new life built now would keep open message ports on it.
      if (disposed) return;
      life = buildLife(doors);
      if (offline) {
        landed = null;
        await startLife(life);
        goOffline(life);
      } else {
        await load(life, at);
      }
    },
    connectLanded: () => landed,
    killWorker: () => killCurrent(),
    killOnNeedsBootstrap() { killOnNeedsBootstrap = true; },
    dieAtDiscovery(armed) { dieAtDiscovery = armed; },
    workerDead: () => life.state.workerDead,
    undeliveredAtDeath,
    deathLanePushes: () => deathLanePushes,
    lostReplyBatches,
    leftoversTold: () => life.state.leftovers.length,
    async leftoverFindings() {
      const found = [...leftoverFindings];
      // A dead worker's rows wait for the next life.
      if (life.state.workerDead) return found;
      for (const { id, ticket } of life.state.leftovers) {
        const outcome = await Promise.race(
          [ticket.delivered, ticks(1).then(() => null)]);
        const want = id !== undefined && poisoned.includes(id)
          ? "failed" : "delivered";
        if (outcome?.status !== want) {
          found.push(`${name}: the ticket of ${id ?? "a batch not left"} is ` +
            `${outcome?.status ?? "open"}, not ${want}`);
        }
      }
      return found;
    },
    mode: () => life.session.replicaState().mode,
    problem: () => life.session.problem(),
    appliedVersion: () => replicaSyncOf(life.session).appliedVersion(),
    hasStarted: () => replicaSyncOf(life.session).hasStarted(),
    startAttempted: () => life.state.startAttempted,
    canEdit: () => computeEditability(life.session.status(),
                                      life.session.replicaState().mode).canEdit,
    cursor() {
      const hasMeta = db.select(
        "SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'sync_client_meta'", ["n"],
      ).length > 0;
      return seqOf(Number(hasMeta ? getMeta(db, "cursor") ?? 0 : 0));
    },
    async dispose() {
      disposed = true;
      transport.newLife();
      await endLife(life);
      raw.close();
    },
  };
}
