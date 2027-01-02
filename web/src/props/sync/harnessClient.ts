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
// The copy of text not yet stored (sync/unstoredStore.ts) is real, over one
// fake localStorage and lock service per device, which outlive a page load. A
// life's end frees its lock and stops its writes there before anything else,
// so the next life finds what a killed page leaves. That life's startup puts
// it back, and only a put-back that fails leaves it for a later one. Two
// clients started on one Device are two tabs of one browser: they share that
// storage and those locks, and the replica's file, which the first page load
// to ask for it holds for as long as it lives. The others have no replica.
// A tab can close, and a page load can die part way through its startup.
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
import type { BatchId, BlockUid, ClientId, SyncSeq } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import type { Changes, Snapshot } from "../../replica/apply";
import { createReplica, type PendingBatch, type PutBackBatch, type Replica, type SeenAt } from "../../replica/client";
import { ReplicaUnusableError, RpcLifecycleError } from "../../replica/errors";
import { computeEditability, heldForPoison, type ReplicaMode, type SyncEvent,
         type SyncProblem } from "../../sync/syncState";
import type { ReplicaDb } from "../../replica/db";
import { getMeta } from "../../replica/meta";
import { allBatches } from "../../replica/queue";
import { ackedInLog } from "../../replica/replayLog";
import { serveRpc, toPortLike } from "../../replica/rpc";
import { failingOnce, openRawTestDb, type TestDb } from "../../replica/testDb";
import { LEASE_EXPIRED } from "../../replica/recoveryLease";
import { buildHandlers } from "../../replica/workerHandlers";
import type { BarrierOwner, OpQueue, PoisonEvent, WriteTicket } from "../../sync/opQueue";
import { type DraftText, entryKey, ownerOf } from "../../sync/unstoredCore";
import { type Claim, createUnstoredStore, type UnstoredStore } from "../../sync/unstoredStore";
import type { ReplicaSync } from "../../sync/replicaSync";
import { createSyncSession, type SyncSession } from "../../sync/session";
import { BAD_UID } from "./arbitraries";
import { repairRunning } from "./bannerModel";
import { mayBeMissing, type Parents, withOps } from "./namedDelete";
import type { ServerControl } from "./serverControl";
import { after, suiteClock, suiteNow } from "./suiteClock";
import { createTransport, type Broken, type Pacing, type Transport, type TransportOptions,
         type TransportLife } from "./transport";
import { record } from "./wire";
import { clientIdOf, batchIdOf, type FakeUnstoredEnv, fakeUnstoredEnv, seqOf }
  from "../../test-helpers";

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

/** What the tabs of one browser share. */
export interface Device {
  raw: TestDb;
  env: FakeUnstoredEnv;
  /** The page load that has the replica's file open. */
  holder: ClientId | null;
  /** Every page load that has had it open. */
  opened: Set<ClientId>;
  alive: Set<ClientId>;
  poisonIntents: PoisonEvent[];
  /** What a tab did to another that was alive. */
  findings: string[];
  /** Ticks at each first POST of a batch and each batch put back. */
  clock: number;
  /** Each batch's POST that the server took: when it went out, the page load
   * that made it, and what that page load had failed to put back by then. */
  went: Map<BatchId, { at: number; by: ClientId; leftOut: ReadonlySet<BatchId> }>;
  /** The page loads whose put-back of a batch failed, since one last stored it.
   * A row it had before is not counted. */
  leftOut: Map<BatchId, Set<ClientId>>;
  /** What was claimed from a page that was alive, by one that had its lock. */
  takenAlive: Set<BatchId>;
  /** Put back with no row or ack before, so stored as they were typed. */
  asMade: Set<BatchId>;
  /** Where the replica was when a session was last told that it had moved. */
  position: SeenAt | null;
  /** Every tab's batches the server took, by the body it took first. */
  committed: Map<BatchId, string>;
  /** Each block the server's rows have given the replica, by snapshot and
   * window, with its parent there. */
  rows: Map<BlockUid, BlockUid | null>;
  /** The same with this browser's batches on top whose rows were still to
   * come when the replica heard, by an ack or a window that named them, that
   * the server has them. A row that comes later wins. */
  given: Map<BlockUid, BlockUid | null>;
  /** A window named a batch behind a pending one, and lacked its rows. */
  namedBeforeRows: boolean;
  /** A window took a text off the replica by moving its block (noteHidden). */
  movedAway: boolean;
  /** One did so with a pending edit on top of a row that had come. */
  editedAway: boolean;
  /** One did so by the delete of a batch it named. */
  deletedAway: boolean;
  /** One left a text that the delete of a batch it named would have taken, but
   * for a batch of this browser's with its rows to come. */
  keptByOwn: boolean;
}

export async function newDevice(): Promise<Device> {
  return { raw: await openRawTestDb(), env: fakeUnstoredEnv(), holder: null, opened: new Set(),
           alive: new Set(),
           poisonIntents: [], findings: [], clock: 0, went: new Map(), committed: new Map(),
           leftOut: new Map(), asMade: new Set(), takenAlive: new Set(), position: null,
           rows: new Map(), given: new Map(), namedBeforeRows: false,
           movedAway: false, editedAway: false, deletedAway: false,
           keptByOwn: false };
}

/** The lock a page load holds while it lives (unstoredStore.ts). */
export const lockOf = (load: ClientId): string => `pkm.unstored.${load}`;

/** One call that puts batches back, as the page load that made it saw it. */
export interface PutBackRecord {
  life: ClientId;
  /** It came after startup, from a tab that closed or a lock answered late. */
  late: boolean;
  /** Which of the holds that a late one waits for were on as it was made. */
  held: readonly BarrierOwner[];
  ids: BatchId[];
  /** What it was given. */
  batches: readonly PutBackBatch[];
  /** The other page loads with entries whose locks its page load held. */
  claimed: ClientId[];
  outcome: "waiting" | "stored" | "failed" | "lost" | "unusable";
  /** When the worker had stored them. */
  storedAt: number | null;
  /** Of `ids`: those with a row before it, and those it gave one. */
  hadRow: BatchId[];
  stored: BatchId[];
  /** Every row before it, in order. */
  rows: BatchId[];
  /** Of `ids`: those with no row whose ack the replica still remembers. */
  acked: BatchId[];
  /** Of `ids`: those with no row that the server had already. */
  onServer: BatchId[];
  /** One it stored went ahead of a row that was there. */
  aheadOfRow: boolean;
  /** Another page load had the replica's file open. */
  fileTaken: boolean;
  /** Its page load died before it was answered. */
  cutOff: boolean;
  error: string | null;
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
  /** Entries in the queue's in-memory lane. */
  unsentInMemory(): number;
  /** The socket coming up. */
  online(): Promise<void>;
  /** The socket going down. */
  offline(): void;
  /** Armed, the socket goes down as the next POST is acked, before the queue
   * hears of it. */
  goOfflineAfterPost(armed: boolean): void;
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
  /** Disarms a failNextWrite. */
  clearWriteFail(): void;
  /** The current page load, by the client id it minted. */
  loadId(): ClientId;
  /** The tab is open, on a page load that has the replica. */
  hasReplica(): boolean;
  closed(): boolean;
  /** The tab goes, as a killed page does. `hard`: the worker goes at once too,
   * with whatever it had been sent and not done. */
  close(hard?: boolean): Promise<void>;
  /** A new page load in this tab, as reload()'s but in a closed one. */
  open(connectAt?: number): Promise<void>;
  /** A new page load that dies once `wait` resolves, wherever it is by then. */
  openThenDie(wait: () => Promise<void>, hard: boolean): Promise<void>;
  /** The same, as it asks for its first put-back: the worker never hears of
   * it. It dies soon after its start when it asks for none. */
  openThenDieAsking(): Promise<void>;
  /** What `edit` was told to send, by batch. */
  readonly typed: ReadonlyMap<BatchId, readonly BlockOp[]>;
  /** Whether the replica may have filled in what `id`'s ops lacked: not in a
   * batch it only ever had from a put-back. */
  mayFill(id: BatchId): boolean;
  /** An edit whose answer is not waited for. */
  startEdit(ops: BlockOp[], takesIn?: BatchId): { id: BatchId } &
    Pick<WriteTicket, "settled" | "delivered">;
  keepDraft(id: BatchId, draft: DraftText): boolean;
  forgetDraft(id: BatchId): void;
  /** Whether the device holds a copy of `id` that `load` made, or this page
   * load. */
  hasCopy(id: BatchId, load?: ClientId): boolean;
  /** From the next entry this page load removes, that one included, nothing
   * it writes to the storage counts: the page dies between two writes that
   * one call makes. The caller closes the tab as soon as the call returns. */
  dieAtNextRemoval(): void;
  /** The next put-back's reply times out while the worker stores it. */
  loseNextPutBack(): void;
  clearPutBackFault(): void;
  readonly putBacks: readonly PutBackRecord[];
  /** The earlier batches that `id` may land before, since a put-back of them
   * had failed: of `id`'s own page load, those that the page load which sent
   * `id` had itself failed to put back by then; of one before it, those that
   * `id`'s page load had failed to put back when `id` was made. */
  mayLandBefore(id: BatchId): ReadonlySet<BatchId>;
  /** The drafts this page load has shown as refused, each with its Dismiss. */
  refusedShown(): readonly { id: BatchId; forget: () => void }[];
  /** Batches a sync payload named while a put-back had given them a row. */
  putBackNamed(): number;
  /** Put-backs whose INSERT an armed write failure met, across lives. */
  putBackFailures(): number;
  /** The entries on the device that dead page loads left. */
  leftOnDevice(): number;
  /** The dead page loads that left them. */
  leftBy(): ClientId[];
  /** At rest: what is wrong with the device. It holds no entry, and no lock
   * but this page load's own. */
  deviceFindings(): string[];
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
  /** The lives whose worker died, each with the batches not yet committed
   * then: durable rows that wait for the next life, behind that life's lane. */
  readonly workerDeaths: readonly { load: ClientId; undelivered: ReadonlySet<BatchId> }[];
  /** Batches a dead worker's life pushed into the lane, across lives. */
  deathLanePushes(): number;
  /** Batches whose enqueue reply loseNextReply lost: a durable row, and a lane
   * copy for as long as the life that made it. */
  readonly lostReplyBatches: readonly BatchId[];
  /** The life that made a batch, by the client id it minted. */
  madeIn(id: BatchId): ClientId | undefined;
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
  /** It goes as it asks for a put-back, which the worker never hears of. */
  endsAtPutBack: boolean;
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
  /** What was left as the session read it, after any put-back. */
  left: { id: BatchId; ops: string }[] | null;
  /** It opened the replica's file. */
  replica: boolean;
  refused: { id: BatchId; forget: () => void }[];
  /** What dieAtNextRemoval asked for, and whether it has come. */
  storageEnds: "never" | "at the next removal" | "ended";
}

/** One page load's instances. */
interface Life {
  state: LifeState;
  clientId: ClientId;
  session: SyncSession;
  /** The worker's client, unwrapped: the oracle's reads record nothing. */
  replica: Replica;
  /** The harness's own queue listeners. */
  offs: (() => void)[];
  /** This life's view of the shared database. */
  handle: LifeDb;
  /** One slot per non-empty enqueue, in call order: the queue mints each id
   * inside the enqueue, and the mint fills the oldest empty slot. */
  idSlots: { id?: BatchId }[];
  kill(): void;
}

const PENDING_INSERT = /^\s*INSERT INTO pending_ops/i;
/** A put-back's INSERT (replica/putBack.ts), which names every column. */
const PUT_BACK_INSERT = /\(batch_id, ops_json, poisoned, error\)/i;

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
  /** The browser this is a tab of; absent, it is the only one of its own. */
  device?: Device;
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
  { connectAt, firstStart = "ok", hideLeftovers = false, device: shared }: StartOptions = {},
): Promise<HarnessClient> {
  const device = shared ?? await newDevice();
  const { env } = device;
  const { db } = device.raw;
  const transport = createTransport(server, broken,
                                    { pacing: HARNESS_PACING, committed: device.committed,
                                      ...transportOptions });
  const enqueued: BatchId[] = [];
  const poisoned: BatchId[] = [];
  const desyncs: unknown[] = [];
  const syncEvents: SyncEvent[] = [];
  const leaseRefusals: LeaseRefusal[] = [];
  const recoveries: RecoveryRecord[] = [];
  let minted = 0;
  let lives = 0;
  // failingOnce over the shared handle while a write failure is armed.
  let writeDb: ReplicaDb = db;
  let writeArmed = false;
  let lanePushes = 0;
  let putBackFailures = 0;
  const typed = new Map<BatchId, readonly BlockOp[]>();
  /** Each batch's page load, and what that had failed to put back by then. */
  const madeAt = new Map<BatchId, { load: ClientId; failed: ReadonlySet<BatchId> }>();
  let losePutBack = false;
  let putBackNamed = 0;
  const putBacks: PutBackRecord[] = [];
  let loseArmed = false;
  let lostReplies = 0;
  const laneBatches: BatchId[] = [];
  const leftoverFindings: string[] = [];
  const workerDeaths: { load: ClientId; undelivered: Set<BatchId> }[] = [];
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
        && !device.poisonIntents.some((e) => e.batch_id === b.batch_id))
      .map((b) => ({ id: b.batch_id, ops: JSON.stringify(b.ops) }));
  };

  /** The stored batches, in their order; none in a file with no schema. */
  const hasSchema = (): boolean => db.select("SELECT 1 AS n FROM sqlite_master WHERE " +
    "type = 'table' AND name = 'pending_ops'", ["n"]).length > 0;
  const ackedIds = (): Set<BatchId> => hasSchema() ? ackedInLog(db) : new Set();
  const storedIds = (): BatchId[] => !hasSchema() ? []
    : db.select("SELECT batch_id FROM pending_ops ORDER BY id", ["batch_id"])
      .map((row) => batchIdOf(String(row.batch_id)));

  /** The replica now holds the server's state at `at`, and the session of
   * `load` has been told so. A dead one writes no position to the device. */
  const nowAt = (load: LifeState, at: { cursor: SyncSeq; generation: string | null }): void => {
    if (!load.ended && at.generation !== null) {
      device.position = { cursor: at.cursor, generation: at.generation };
    }
  };

  type Queue = readonly Pick<PendingBatch, "batch_id" | "ops" | "poisoned">[];
  type Shown = ReadonlyMap<BlockUid, { text: string; parent: BlockUid | null }>;
  const shownBlocks = (): Shown => new Map(
    db.select("SELECT uid, text, parent_uid FROM blocks", ["uid", "text", "parent_uid"])
      .map((r) => [r.uid, { text: r.text, parent: r.parent_uid }]));
  /** Whether the last op in `queue` on the line `uid` leaves it as shown: with
   * `text`, or, where that is null, deleted, by itself or with one of `above`.
   * A poisoned batch is not replayed. */
  const queuedOnTop = (queue: Queue, uid: BlockUid, text: string | null,
                       above: ReadonlySet<string>): boolean => {
    const last = queue.filter((b) => !b.poisoned).flatMap((b) => b.ops).filter((op) =>
      op.op === "delete" ? above.has(op.uid) : op.op === "update_text" && op.uid === uid).at(-1);
    return last?.op === "update_text" ? last.text === text : last !== undefined && text === null;
  };
  /** Texts the server has that a window took off the replica. Three ways are
   * right, and counted, since the batches a window names are on the server
   * and those still pending go on top (contracts/sync-recovery.md § Putting it
   * back). The window, or a batch it names, gave the block, or one above it, a
   * new parent, and a delete still pending takes that parent, where a move
   * still pending may be what put the block under the one moved. Or the
   * replica has what the text came with, by a row or by a batch that the
   * window names, and an edit still pending goes on top of that. Or a batch it
   * names deletes the text with a block that another device had moved it out
   * of, alone or along with one above it, and the row of what moved is to come
   * (mayBeMissing). */
  const noteHidden = async (
    feed: Changes, before: { shown: Shown; queue: Queue; rows: Parents; given: Parents },
    after: { shown: Shown; queue: Queue },
  ): Promise<void> => {
    const { blocks } = await server.snapshot();
    const above = new Map(blocks.map((b) => [b.uid, b.parent_uid]));
    const brought = new Set(feed.blocks.map((b) => b.uid));
    const names = new Set((feed.applied_batches ?? []).map((b) => b.batch_id));
    /** The ops of the batches this window names, in queue order. The server
     * has them and none of those still queued, which go on top. */
    const landed = before.queue.filter((b) => names.has(b.batch_id)).flatMap((b) => b.ops);
    const come = (uid: BlockUid, text: string): boolean => brought.has(uid) ||
      landed.some((op) => op.op === "update_text" && op.uid === uid && op.text === text);
    const rows = new Map(feed.blocks.map((b) => [b.uid, b.parent_uid]));
    /** The blocks given a new parent, each with it: by the window's rows, or
     * by a batch it names, which a row wins over. */
    const moved = [
      ...feed.blocks.filter((b) => before.shown.get(b.uid)?.parent !== b.parent_uid)
        .map((b) => ({ uid: b.uid, to: b.parent_uid })),
      ...landed.flatMap((op) =>
        (op.op === "move" || op.op === "create") && !rows.has(op.uid)
          ? [{ uid: op.uid, to: op.parent_uid ?? null }] : [])];
    const pending = after.queue.filter((b) => !b.poisoned).flatMap((b) => b.ops);
    /** `uid` and all that may be above it as the queue is replayed: by the
     * window, the replica before it, the server, or a move still pending. */
    const over = (uid: BlockUid): Set<BlockUid> => {
      const found = new Set<BlockUid>([uid]);
      for (const at of found) {
        for (const parent of [rows.get(at), before.shown.get(at)?.parent, above.get(at),
          ...pending.map((op) => op.op === "move" && op.uid === at ? op.parent_uid : null)]) {
          if (parent) found.add(parent);
        }
      }
      return found;
    };
    const deleted = new Set<BlockUid>(pending.flatMap((op) => op.op === "delete" ? [op.uid] : []));
    const wentUnder = (uid: BlockUid): boolean => {
      const line = over(uid);
      return moved.some(({ uid: at, to }) =>
        line.has(at) && to !== null && [...over(to)].some((one) => deleted.has(one)));
    };
    for (const { uid, text } of blocks) {
      if (before.shown.get(uid)?.text !== text) continue;
      if (after.shown.get(uid)?.text === text) {
        if (mayBeMissing(uid, { given: before.rows, named: landed, rows }) &&
            !mayBeMissing(uid, { given: before.given, named: landed, rows })) {
          device.keptByOwn = true;
        }
        continue;
      }
      const line = new Set<BlockUid>();
      for (let at: BlockUid | null = uid; at !== null; at = above.get(at) ?? null) line.add(at);
      if (!after.shown.has(uid) && wentUnder(uid)) device.movedAway = true;
      else if (come(uid, text) && queuedOnTop(after.queue, uid, after.shown.get(uid)?.text ?? null, line)) {
        device.editedAway = true;
      } else if (!after.shown.has(uid) &&
                 mayBeMissing(uid, { given: before.given, named: landed, rows })) {
        device.deletedAway = true;
      } else {
        device.findings.push(`hidden: a window took ${JSON.stringify(text)} off ${uid}, ` +
          "which the server has");
      }
    }
  };

  /** What the row of a batch just put back changed of it: a put-back sends
   * the ops as they were made, and the position they were made at or none. */
  const asKept = ({ batchId, ops, seen }: PutBackBatch): string[] => {
    const [row] = db.select("SELECT ops_json FROM pending_ops WHERE batch_id = ?",
                            ["ops_json"], [batchId]);
    const at = db.select("SELECT seen_seq FROM pending_seen WHERE batch_id = ?",
                         ["seen_seq"], [batchId]).at(0)?.seen_seq ?? null;
    const known = seen !== null && seen.generation === getMeta(db, "generation");
    const want = known ? seen.cursor : null;
    return [
      ...(row.ops_json === JSON.stringify(ops) ? []
        : [`as kept: ${batchId} was kept as ${JSON.stringify(ops)}, stored as ${row.ops_json}`]),
      ...(at === want ? []
        : [`as kept: ${batchId} was made at ${want}, stored as made at ${at}`]),
    ];
  };

  /** Runs `l`'s startup, by whose end every leftover has been told of. */
  const startLife = async (l: Life): Promise<void> => {
    const before = leftUndelivered();
    await l.session.startup();
    // A startup whose poison mark fails ends without waiting for the worker.
    await l.state.leftoversRead.catch(() => undefined);
    await ticks(1);
    l.state.startupDone = true;
    // Nothing is owed to a page load that has died, nor to one that cannot
    // read the queue.
    if (l.state.ended || !l.state.replica) return;
    const told = l.state.leftovers.length;
    const left = l.state.left ?? before;
    // A worker that died before it answered had nothing to tell.
    if (told === left.length || l.state.workerDead) return;
    leftoverFindings.push(
      `${name}: told of ${told} of the ${left.length} batches left`);
  };

  const notePutBackNamed = (answer: unknown): void => {
    const named = record(answer, "sync payload").applied_batches;
    const ids = new Set(Array.isArray(named)
      ? named.map((b: unknown) => record(b, "applied batch").batch_id) : []);
    const waiting = storedIds();
    if (putBacks.some((call) => call.stored.some((id) => ids.has(id) && waiting.includes(id)))) {
      putBackNamed += 1;
    }
  };

  const buildLife = (doors: TransportLife): Life => {
    lives += 1;
    // A page load mints a new client id; batch ids carry on across lives.
    const clientId = clientIdOf(`proptest-${name}-${lives}`);
    const idSlots: { id?: BatchId }[] = [];
    const state: LifeState = {
      events: [], endsAtPutBack: false, startupDone: false, failedMarkUnanswered: false,
      workerDead: false, startAttempted: false, unsentInMemory: 0, ended: false,
      leftoversRead: Promise.resolve(), leftovers: [], left: null,
      replica: false, refused: [], storageEnds: "never",
    };
    device.alive.add(clientId);
    const handle = lifeDb(() => writeDb);
    const channel = new MessageChannel();
    const handlers = buildHandlers({
      openDb: async () => {
        if (handle.ended()) throw new Error("replica worker ended with its page load");
        if (device.holder !== null && device.holder !== clientId) {
          throw new Error("another tab has the replica's file open");
        }
        device.holder = clientId;
        device.opened.add(clientId);
        state.replica = true;
        return handle.db;
      },
      // Ends this life's view of the database, never the database: close
      // runs behind every request the worker had already received.
      closeDb: () => handle.end(),
      clockMs: suiteNow,
      after,
    });
    const nowGiven = ({ blocks }: Snapshot): void => {
      device.rows = new Map(blocks.map((b) => [b.uid, b.parent_uid]));
      device.given = new Map(device.rows);
    };
    /** Those of the queue that the server has, by `heard`, each with its seq,
     * and whose rows are still to come. */
    const yetToCome = (heard: ReadonlyMap<BatchId, SyncSeq | null>): PendingBatch[] => {
      if (heard.size === 0) return [];
      const cursor = Number(getMeta(db, "cursor") ?? 0);
      return allBatches(db).filter((b) => (heard.get(b.batch_id) ?? 0) > cursor);
    };
    const nowHeard = (batches: readonly PendingBatch[]): void => {
      for (const { ops } of batches) device.given = withOps(device.given, ops).tree;
    };
    // Noted by the worker: the page may have died, or not hear of it.
    const noting: typeof handlers = {
      ...handlers,
      applySnapshot: async (call) => {
        const res = await handlers.applySnapshot(call);
        if (res.status === "applied") nowGiven(call.snapshot);
        return res;
      },
      deleteBatch: async (call) => {
        const heard = yetToCome(new Map(
          call.ackedSeq === undefined ? [] : [[call.batchId, call.ackedSeq]]));
        const res = await handlers.deleteBatch(call);
        nowHeard(heard);
        return res;
      },
      applyChanges: async (call) => {
        const heard = yetToCome(new Map(
          (call.feed.applied_batches ?? []).map((b) => [b.batch_id, b.seq])));
        const res = await handlers.applyChanges(call);
        if (res.status === "applied") {
          const left = heard.length > 0 ? storedIds() : [];
          nowHeard(heard.filter((b) => !left.includes(b.batch_id)));
          for (const b of call.feed.blocks) {
            device.rows.set(b.uid, b.parent_uid);
            device.given.set(b.uid, b.parent_uid);
          }
        }
        return res;
      },
      commitRecovery: async (call) => {
        const res = await handlers.commitRecovery(call);
        nowGiven(call.input.snapshot);
        return res;
      },
    };
    serveRpc(toPortLike(channel.port2), noting);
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
    const claimed = (): ClientId[] => {
      const held = Object.entries(env.held()).filter(([, by]) => by === clientId);
      return [...new Set(entryOwners())].filter((o) => o !== clientId &&
        held.some(([lock]) => lock.endsWith(`.${o}`)));
    };
    /** The entries whose claims the queue was given as late ones. */
    const givenLate = new Set<BatchId>();
    /** The queue asks next which of what it put back has a row. */
    let readsPutBack = false;
    const sessionReplica: Replica = {
      ...replica,
      putBack: async (batches) => {
        const call: PutBackRecord = {
          life: clientId,
          late: !session.queue.holds("startup") || batches.some((b) => givenLate.has(b.batchId)),
          held: (["startup", "poison", "recovery"] as const).filter((o) => session.queue.holds(o)),
          ids: batches.map((b) => b.batchId), batches: structuredClone(batches), claimed: claimed(),
          outcome: "waiting", storedAt: null,
          hadRow: [], stored: [], rows: [], acked: [], onServer: [], aheadOfRow: false,
          fileTaken: device.holder !== null && device.holder !== clientId, cutOff: false,
          error: null,
        };
        putBacks.push(call);
        const before = storedIds();
        call.rows = before;
        call.hadRow = call.ids.filter((id) => before.includes(id));
        call.acked = call.ids.filter((id) => ackedIds().has(id));
        call.onServer = call.ids.filter((id) => !before.includes(id) &&
          device.committed.has(id));
        const refusedBy = (error: unknown): void => {
          call.outcome = error instanceof ReplicaUnusableError ? "unusable" : "failed";
          call.error = String(error);
          if (call.outcome === "unusable") return;
          for (const id of call.ids) {
            if (call.hadRow.includes(id)) continue;
            device.leftOut.set(id, new Set([...device.leftOut.get(id) ?? [], clientId]));
          }
        };
        if (state.endsAtPutBack) return new Promise(() => undefined);
        const sent = replica.putBack(batches).then((result) => {
          device.clock += 1;
          call.storedAt = device.clock;
          for (const id of call.ids) device.leftOut.delete(id);
          const now = storedIds();
          call.stored = call.ids.filter((id) => !before.includes(id) && now.includes(id));
          for (const id of call.stored) if (!device.committed.has(id)) device.asMade.add(id);
          call.aheadOfRow = call.stored.some((id) =>
            now.slice(now.indexOf(id) + 1).some((later) => before.includes(later)));
          device.findings.push(...call.stored.flatMap((id) =>
            asKept(call.batches.find((b) => b.batchId === id)!)));
          return result;
        });
        if (losePutBack) {
          losePutBack = false;
          call.outcome = "lost";
          // A write failure armed as well: nothing was stored, so no reply of
          // a stored one was lost.
          sent.catch(refusedBy);
          throw new RpcLifecycleError("timeout", "proptest: replica RPC putBack timed out");
        }
        try {
          const result = await sent;
          call.outcome = "stored";
          readsPutBack = true;
          return result;
        } catch (error: unknown) {
          refusedBy(error);
          throw error;
        }
      },
      // The session's own read of the leftovers is a life's first, but for
      // the one that ends a put-back.
      pendingBatches: () => {
        if (readsPutBack || readLeftovers) {
          readsPutBack = false;
          return replica.pendingBatches();
        }
        readLeftovers = true;
        state.left = leftUndelivered();
        const read = hideLeftovers ? Promise.resolve([])
          : replica.pendingBatches();
        state.leftoversRead = read;
        return read;
      },
      // A lost reply rejects on this side while the worker's write goes on.
      // Not with a write failure armed, whose INSERT would store nothing.
      enqueue: (ops, batchId, ahead) => {
        if (!loseArmed || writeArmed || state.workerDead) {
          return deadLane(batchId, replica.enqueue(ops, batchId, ahead));
        }
        loseArmed = false;
        lostReplies += 1;
        lostReplyBatches.push(batchId);
        replica.enqueue(ops, batchId, ahead).catch(() => undefined);
        return Promise.reject(new RpcLifecycleError(
          "timeout", "proptest: replica RPC enqueue timed out"));
      },
      init: async () => {
        state.startAttempted = true;
        const res = await replica.init();
        nowAt(state, res);
        return res;
      },
      applyChanges: async (feed, expectedPendingIds) => {
        const named = new Set((feed.applied_batches ?? []).map((b) => b.batch_id));
        const queued = storedIds();
        const first = queued.findIndex((id) => !named.has(id));
        // A batch the server has, behind one it has not, whose rows a window
        // short of the head may not have.
        const before = feed.next_since < feed.latest_seq && first !== -1 &&
          queued.slice(first).some((id) => named.has(id))
          ? { shown: shownBlocks(), queue: allBatches(db), rows: new Map(device.rows),
              given: new Map(device.given) } : null;
        const res = await replica.applyChanges(feed, expectedPendingIds);
        if (res.status === "applied") {
          nowAt(state, { cursor: feed.next_since, generation: feed.generation });
        }
        if (before !== null && res.status === "applied") {
          const behind = new Set(queued.slice(first));
          if (feed.applied_batches!.some((b) => behind.has(b.batch_id) &&
              (b.seq === null || b.seq > feed.next_since))) device.namedBeforeRows = true;
          await noteHidden(feed, before, { shown: shownBlocks(), queue: allBatches(db) });
        }
        if (killOnNeedsBootstrap && res.status === "needs-bootstrap") {
          killOnNeedsBootstrap = false;
          killCurrent();
        }
        return res;
      },
      // A first applySnapshot drawn to time out rejects here while the
      // worker applies it.
      applySnapshot: async (snapshot, expectedPendingIds) => {
        if (!snapshotTimeoutArmed) {
          const res = await replica.applySnapshot(snapshot, expectedPendingIds);
          if (res.status === "applied") {
            nowAt(state, { cursor: snapshot.seq, generation: snapshot.generation });
          }
          return res;
        }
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
        nowAt(state, { cursor: input.snapshot.seq, generation: input.snapshot.generation });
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
    const tab = env.tab(clientId);
    /** `store`, with what it claims from a page that is alive noted. */
    const notingClaims = (store: UnstoredStore): UnstoredStore => {
      const note = (claim: Claim): void => {
        for (const { id } of claim.entries) {
          if ([...device.alive].some((o) => env.held()[lockOf(o)] === clientId &&
              env.storage.getItem(entryKey(o, id)) !== null)) {
            device.takenAlive.add(id);
          }
        }
      };
      return {
        ...store,
        claimEarlier: (each) => store.claimEarlier((claim) => {
          note(claim);
          each?.(claim);
        }),
        onLaterClaim: (fn) => store.onLaterClaim((claim) => {
          note(claim);
          fn(claim);
        }),
      };
    };
    const session = createSyncSession({
      replica: sessionReplica,
      clientId,
      fetchJson: async (path, init, opts) => {
        const answer = await doors.fetchJson(path, init, opts);
        if (/^\/api\/sync\/(changes|snapshot)/.test(path)) notePutBackNamed(answer);
        return answer;
      },
      queue: {
        post: (body) => {
          device.clock += 1;
          const leftOut = new Set([...device.leftOut].filter(([, by]) => by.has(clientId))
            .map(([id]) => id));
          const out = { at: device.clock, by: clientId, leftOut };
          const noteTaken = (): void => {
            if (device.committed.has(body.batch_id) && !device.went.has(body.batch_id)) {
              device.went.set(body.batch_id, out);
            }
          };
          const sent = doors.post(body);
          void sent.then(noteTaken, noteTaken);
          if (!offlineAfterPost) return sent;
          offlineAfterPost = false;
          return sent.then((ack) => {
            if (!state.ended) goOffline(current());
            return ack;
          });
        },
        unstored: notingClaims(createUnstoredStore({ ...tab, storage: {
          get length() { return tab.storage.length; },
          key: (i) => tab.storage.key(i),
          getItem: (key) => tab.storage.getItem(key),
          setItem: (key, value) => {
            if (state.storageEnds !== "ended") tab.storage.setItem(key, value);
          },
          removeItem: (key) => {
            if (state.storageEnds !== "never") state.storageEnds = "ended";
            if (state.storageEnds === "ended") return;
            const from = ownerOf(key);
            if (from !== null && from !== clientId && device.alive.has(from) && !state.ended &&
                env.held()[lockOf(from)] !== clientId) {
              device.findings.push(`taken: ${clientId} removed ${key} of a live page that has its lock`);
            }
            tab.storage.removeItem(key);
          },
        } })),
        poisonStore: {
          read: () => [...device.poisonIntents],
          write: (intents) => { device.poisonIntents = [...intents]; },
        },
        newBatchId: () => {
          minted += 1;
          const id = batchIdOf(`batch-${name}-${minted}`);
          enqueued.push(id);
          madeAt.set(id, { load: clientId, failed: new Set(putBacks
            .filter((call) => call.life === clientId && call.outcome === "failed")
            .flatMap((call) => call.ids.filter((left) => !call.hadRow.includes(left)))) });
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
        showRefused: (draft, forget) => { state.refused.push({ id: draft.id, forget }); },
        hear: () => undefined,
        forgetLeftovers: () => undefined,
        retryPutOffReads: () => undefined,
        hearPages: () => undefined,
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
        unsentInMemory: (lost, kept) => {
          const n = lost + kept;
          if (n > state.unsentInMemory) lanePushes += n - state.unsentInMemory;
          state.unsentInMemory = n;
        },
        event: (event) => {
          syncEvents.push(event);
          state.events.push(event);
        },
      },
    });
    const { putBackLate } = session.queue;
    session.queue.putBackLate = (claim) => {
      for (const { id } of claim.entries) givenLate.add(id);
      return putBackLate(claim);
    };
    const offs = [
      session.actions.subscribeLocal(({ ticket, ops }) => {
        if (state.startupDone) return;
        const next = state.left?.[state.leftovers.length];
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
      state, session, replica, offs, handle, idSlots, clientId,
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
    env.kill(l.clientId);
    device.alive.delete(l.clientId);
    for (const call of putBacks) {
      if (call.life === l.clientId && call.outcome === "waiting") call.cutOff = true;
    }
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
      if (device.holder === l.clientId) device.holder = null;
    }
  };

  if (firstStart !== "ok") transport.arm("snapshot5xx");
  if (firstStart === "fails") transport.arm("snapshot5xx");
  let life = buildLife(transport.newLife());
  let offline = false;
  let offlineAfterPost = false;
  let closed = false;

  // The harness awaits the connect chain the app's socket handler leaves
  // running.
  const goOnline = (l: Life): Promise<void> => {
    offline = false;
    transport.setOffline(false);
    return l.session.onSocketStatus(true);
  };

  const current = (): Life => life;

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
    workerDeaths.push({ load: life.clientId,
                        undelivered: new Set(enqueued.filter((id) => !committed.has(id))) });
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
      if (!l.state.ended) await goOnline(l);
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

  /** A new page load, once none is left: the mount, and its connect. */
  const begin = async (at: number | undefined): Promise<void> => {
    const l = life;
    if (!offline) {
      await load(l, at);
      return;
    }
    landed = null;
    await startLife(l);
    if (!l.state.ended) goOffline(l);
  };
  const close = async (hard: boolean): Promise<void> => {
    if (closed) return;
    closed = true;
    transport.newLife();
    if (hard) life.handle.end();
    await endLife(life);
  };
  const openLife = (): void => {
    life = buildLife(transport.newLife());
    closed = false;
  };

  const openThenDie = async (wait: () => Promise<void>, hard: boolean): Promise<void> => {
    if (!closed) throw new Error(`${name} is open`);
    openLife();
    const begun = begin(undefined);
    begun.catch(() => undefined);
    await wait();
    await close(hard);
    // A mount that never ends with its page would go on into the next.
    await Promise.race([begun, ticks(20)]);
  };

  /** The page load of each entry on the device. */
  const entryOwners = (): ClientId[] =>
    Array.from({ length: env.storage.length }, (_, i) =>
      ownerOf(env.storage.key(i) ?? "")).filter((o) => o !== null);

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
    goOfflineAfterPost(armed) { offlineAfterPost = armed; },
    async edit(ops) {
      if (ops.length === 0) throw new Error("an edit needs at least one op");
      const l = life;
      const slot: { id?: BatchId } = {};
      l.idSlots.push(slot);
      const asDrawn = structuredClone(ops);
      const ticket = l.session.actions.enqueue(ops);
      await ticket.settled;
      if (slot.id === undefined) throw new Error("the queue minted no batch id");
      typed.set(slot.id, asDrawn);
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
            if (PUT_BACK_INSERT.test(sql)) {
              putBackFailures += 1;
              failing.exec(sql, params);
            }
            const batch = params?.[0];
            if (typeof batch !== "string") throw new Error("proptest: a pending insert without a batch id");
            laneBatches.push(batchIdOf(batch));
          }
          failing.exec(sql, params);
        },
      };
    },
    writeFailArmed: () => writeArmed,
    clearWriteFail() {
      writeArmed = false;
      writeDb = db;
    },
    putBackFailures: () => putBackFailures,
    mayLandBefore: (id) => {
      const made = madeAt.get(id);
      const sent = [...device.went.get(id)?.leftOut ?? []];
      return new Set([...made?.failed ?? [],
                      ...sent.filter((left) => madeAt.get(left)?.load === made?.load)]);
    },
    leftBy: () => [...new Set(entryOwners().filter((o) => !device.alive.has(o)))],
    leftOnDevice: () => entryOwners().filter((o) => !device.alive.has(o)).length,
    deviceFindings: () => [
      ...entryOwners().map((o) => `${name}: an entry of ${o} is still on the device`),
      ...Object.keys(env.held()).filter((lock) => !lock.endsWith(`.${life.clientId}`))
        .map((lock) => `${name}: the lock ${lock} is still held`)],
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
      await begin(at);
    },
    loadId: () => life.clientId,
    hasReplica: () => !closed && life.state.replica,
    closed: () => closed,
    close: (hard = false) => close(hard),
    async open(at) {
      if (!closed) throw new Error(`${name} is open`);
      openLife();
      await begin(at);
    },
    openThenDie,
    openThenDieAsking() {
      const calls = putBacks.length;
      return openThenDie(async () => {
        life.state.endsAtPutBack = true;
        for (let i = 0; i < 100 && putBacks.length === calls; i += 1) await ticks(1);
      }, true);
    },
    startEdit(ops, takesIn) {
      const slot: { id?: BatchId } = {};
      life.idSlots.push(slot);
      const ticket = life.session.actions.enqueue(ops, undefined, takesIn);
      if (slot.id === undefined) throw new Error("the queue minted no batch id");
      return { id: slot.id, settled: ticket.settled, delivered: ticket.delivered };
    },
    keepDraft: (id, draft) => life.session.actions.keepDraft(id, draft),
    forgetDraft: (id) => { life.session.actions.forgetDraft(id); },
    hasCopy: (id, load = life.clientId) => env.storage.getItem(entryKey(load, id)) !== null,
    dieAtNextRemoval() { life.state.storageEnds = "at the next removal"; },
    loseNextPutBack() { losePutBack = true; },
    clearPutBackFault() { losePutBack = false; },
    putBacks,
    typed,
    mayFill: (id) => !device.asMade.has(id),
    refusedShown: () => life.state.refused,
    putBackNamed: () => putBackNamed,
    connectLanded: () => landed,
    killWorker: () => killCurrent(),
    killOnNeedsBootstrap() { killOnNeedsBootstrap = true; },
    dieAtDiscovery(armed) { dieAtDiscovery = armed; },
    workerDead: () => life.state.workerDead,
    workerDeaths,
    deathLanePushes: () => deathLanePushes,
    lostReplyBatches,
    madeIn: (id) => madeAt.get(id)?.load,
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
      await close(false);
      if (shared === undefined) device.raw.close();
    },
  };
}
