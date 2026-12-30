// pattern: Imperative Shell
// Persistence completion and HTTP delivery are deliberately separate: a
// WriteTicket settles when the active storage accepts a write, while drain()
// reports whether every retained write reached the server.
//
// Every signal is a listener added after construction: the sync session
// (session.ts) adds its own as it builds the queue, and starts no queue work
// before its startup(), which SyncProvider reaches from an effect. No event may
// precede those subscriptions, and none may reach a report during a render.
// Every emission but those named here follows at least one await (persist
// runs on persistChain, delivery waits on a POST). resume emits onRelease
// synchronously, so its listener acts on the release before any other call
// can claim the owner again; that also needs a release listener to report
// nothing synchronously. Every claim and release emits onBarrier
// synchronously, the queue's own claims included, so holds() never disagrees
// with what its listener last heard; the session's listener folds and
// reports there, which no queue call re-enters.
// settleCommitted emits onSkipped synchronously, for a sync payload
// replicaSync has just applied. All are sound only because the method is
// reached from effects and async paths, never from a render. enqueue emits
// onAtRisk synchronously, so that a reload right behind it is guarded, and
// settleCommitted and settleDiscarded do when nothing is at risk any more;
// its one listener moves a DOM listener and sets no state. Any other
// synchronous emission needs the same check.
import { ApiError } from "../api/client";
import type { BatchId, BlockUid, ClientId, SyncSeq } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { OpBatch, OpsAck, SkippedOp } from "../api/payloads";
import { describeTextLimit, findOpTextLimitViolation } from "../grammar/textLimits";
import { apiPost } from "../api/typedClient";
import type { PendingBatch, Replica } from "../replica/client";
import { sha256Hex } from "../replica/sha256";
import { wellFormed, wellFormedOps } from "../replica/wellFormed";
import { asSessionFatal, availabilityOf, ReplicaError,
         ReplicaUnusableError, type ReplicaAvailability,
         type SessionFatalError } from "../replica/errors";
import { mintTicketId } from "../ids";
import { newBatchId as freshBatchId, newClientId } from "../uid";
import { listeners } from "./listeners";
import { readOpsAck, type OpsAckReading } from "./opsAck";
import { append, clearMarks, createOutbox, forget, headPrecedes, laneHead,
         markFollows, settleHead, type LaneEntry, type OutboxState } from "./outbox";
import { readPoisonMarkIntents,
         writePoisonMarkIntents } from "./poisonIntentStore";
import { withIntent, withoutIntents, type PoisonEvent } from "./poisonIntents";
import { createQueueState, terminalReason, transitionQueue,
         type BarrierOwner, type QueueBlockReason, type QueueEffect,
         type QueueEvent } from "./queueState";
import { isTerminalRejection } from "./rejection";
import { needsReplica, planPutBack, type DraftEntry } from "./unstoredCore";
import type { Claim, UnstoredStore } from "./unstoredStore";

export const clientId = newClientId();

export type WriteOutcome =
  | { status: "persisted"; pending: number }
  | { status: "failed"; error: unknown };

export type DeliveryOutcome =
  | { status: "delivered" }
  | { status: "failed"; error: unknown };

/** The queue ended before the write's fate was known: a stored row is still
 * delivered by a later session. */
export class QueueDisposedError extends Error {
  constructor() {
    super("op queue disposed");
  }
}

/** A reset of local data dropped the write, as its user asked: whoever waits
 * on it takes the change back and need not say so. */
export class WriteDiscardedError extends Error {
  constructor() {
    super("discarded by a reset of local data");
  }
}

// A write ticket's id, distinct from a page title so a map keyed by one can
// never be confused with a map keyed by the other (outlineSessions.ts keeps
// both: waiting/unresolvedWrites by ticket, capturedByTitle by title).
// Minted only here, off the plain nextTicket counter.
export type TicketId = string & { readonly __brand: "TicketId" };

export interface WriteTicket {
  id: TicketId;
  scope: readonly string[];
  /** Whether local storage took the write. "failed" does not mean dropped:
   * unless the replica rejected the op, the queue retains and delivers it. */
  settled: Promise<WriteOutcome>;
  /** Resolves only when this ticket's server POST is acknowledged or reaches a
   * terminal failure. Persistence settlement alone is not server causality. */
  delivered: Promise<DeliveryOutcome>;
}

export type { BarrierOwner, PoisonEvent };

/** What onDesync reports: the active outline must be repaired from the
 * server. `lane` says the queue paused the "lane" owner for it (a lane entry
 * the server rejected), which the repair resumes once stable; a local refusal
 * (over a text limit, or a replica-rejected op) paused nothing, so its repair
 * resumes nothing. */
export interface Desync {
  error: unknown;
  lane: boolean;
}

export interface PoisonMarkFailure {
  event: PoisonEvent;
  error: unknown;
}

export type DrainOutcome =
  | { status: "drained" }
  | { status: "blocked"; reason: QueueBlockReason; pending: number;
      error?: unknown };

/** A write as the queue holds it. */
export interface QueuedWrite {
  ticket: WriteTicket;
  ops: readonly BlockOp[];
}

/** What became of the claims of a put-back. "left": all are the caller's to
 * release, with every entry where it was. A replica that did not answer may
 * have stored some; the ids tell a later page load. `error` says why, but for
 * a disposed queue. */
export type PutBackOutcome =
  | { status: "left"; error?: unknown }
  | {
      /** "lane": there is no usable replica, so what may go without one waits
       * in the in-memory lane, and keeps its entry until it is delivered. */
      status: "stored" | "lane";
      /** One for each batch put back. */
      tickets: readonly WriteTicket[];
      /** Drafts linking to a title the server refuses. Their entries stay. */
      refused: readonly DraftEntry[];
      /** The claims only a page load with a replica may take, untouched. */
      left: readonly Claim[];
    };

export interface OpQueue {
  /** `takesIn`: the draft these ops were flushed from. The batch's entry in
   * `OpQueueDeps.unstored`, written before this returns, names it, and the
   * draft's goes then. When the batch's cannot be written, the draft's stands
   * in for it, provided it holds the text sent here. */
  enqueue(ops: BlockOp[], scope?: readonly string[], takesIn?: BatchId): WriteTicket;
  /** The stored batches an earlier page load left undelivered, oldest first,
   * each with a ticket that reports its delivery as `enqueue`'s does. They
   * name no scope, since a stored row does not keep one. Only for the
   * session's startup, before anything can drain: a batch delivered before
   * this reads is not in it. Empty when the replica cannot answer. */
  adoptLeftovers(): Promise<readonly QueuedWrite[]>;
  /** Put back what dead page loads kept, for the session's startup. It takes
   * its place among this page load's writes now and waits there for `claims`,
   * so an edit made meanwhile is stored behind it. Nothing `claims` waits for
   * may wait for a write to be stored (`settled`, a drain). Each entry goes
   * once its batch is stored, or for one in the lane once it is delivered or
   * refused. The caller releases the claims that are left. */
  putBack(claims: Promise<readonly Claim[]>): Promise<PutBackOutcome>;
  /** The same for a claim granted in mid-session. A stored row behind one put
   * back gets a new id, so it waits while "startup" or "poison" is held:
   * discovery and a repair know rows by id. It waits for "recovery" too, whose
   * lease shuts the replica to it. A claim that only a page load with a
   * replica may take is left as soon as this one is found to have none,
   * whatever is held. */
  putBackLate(claim: Claim): Promise<PutBackOutcome>;
  settled(): Promise<void>;
  drain(): Promise<DrainOutcome>;
  setOnline(online: boolean): void;
  /** Claim the recovery barrier for `owner`; delivery waits until every
   * owner has resumed. */
  pause(owner: BarrierOwner): void;
  /** Release `owner`'s claim, and only that one. */
  resume(owner: BarrierOwner): void;
  /** Whether `owner` holds the recovery barrier now. */
  holds(owner: BarrierOwner): boolean;
  /** resume released `owner`'s claim; holds(owner) is already false. Emitted
   * synchronously inside resume (see the header), and never for an owner
   * that held nothing. */
  onRelease(fn: (owner: BarrierOwner) => void): () => void;
  /** The barrier's holders changed, by a pause, a resume or a claim the
   * queue made itself; holds() already reads the new set. */
  onBarrier(fn: () => void): () => void;
  dispose(): void;
  /** The replica refused an op on its merits, an op is past a text limit, or
   * the server terminally rejected a lane entry: the active outline must be
   * repaired from the server. */
  onDesync(fn: (desync: Desync) => void): () => void;
  /** Every drain run's outcome, however it was started. */
  onDrain(fn: (outcome: DrainOutcome) => void): () => void;
  /** An ack named a skipped op -- the drain's, the lane's, a leased
   * batch's (deliverLeased), or the stored ack of a batch settleCommitted
   * settles -- so the active view is stale and must refetch. Never a
   * desync: the batch committed, so nothing here is retried or discarded. */
  onSkipped(fn: () => void): () => void;
  onPending(fn: (n: number) => void): () => void;
  /** Re-read the durable count and publish it through onPending. The ONLY way
   * for an outside caller to act on "the durable table may have changed
   * without this queue touching it" — a previous session's rows at mount, or a
   * write the offline shim enqueued inside the worker. A caller that reads the
   * replica itself and sets its own copy of the count silently disables the
   * re-emit suppression on that number (see emitPending). */
  refreshPending(): Promise<number>;
  /** Batches retained in the fallback lane — never a durable replica row,
   * which survives a reload fine: those a reload loses, then those with an
   * entry in `OpQueueDeps.unstored`. It is what the banners name, so it
   * leaves out a batch still waiting for the replica: every edit is one for
   * a moment. */
  onUnsentInMemory(fn: (lost: number, kept: number) => void): () => void;
  /** Whether a batch waits for the replica to store it (all of them, while
   * the replica is still opening), or is in the lane. False once each is
   * stored, delivered or refused. */
  waiting(): boolean;
  /** Whether a reload now would lose something of a batch that has no entry
   * in `OpQueueDeps.unstored`: the whole of one that is `waiting`, or the
   * place of a stored one that follows a lane entry, since that entry would
   * then be put back after it. This is the gate a beforeunload guard must
   * use: onPending also counts durable rows, and gating on it would
   * interrupt an ordinary offline reload that risks nothing. */
  atRisk(): boolean;
  /** Whether whatever waits, with an entry or without, is on its way to being
   * stored, so that a reload need not ask: the lane is empty, no recovery
   * holds the replica, and at most one batch waits, for no longer than an
   * ordinary write takes (KEEPS_UP_MS). That one has been sent, and
   * Chromium's worker stores it even as the page goes; WebKit's may not. A
   * second is sent only once the first has its reply, and the page does not
   * live that long. */
  keepsUp(): boolean;
  /** atRisk() changed. Emitted synchronously inside enqueue (see the
   * header). */
  onAtRisk(fn: () => void): () => void;
  /** One of this queue's own replica calls met a session-fatal error: the
   * replica is gone for the session. Emitted once, when the availability
   * latch sets, so the death is heard at the queue's first failed call
   * rather than at the next pull. */
  onUnavailable(fn: (error: SessionFatalError) => void): () => void;
  onPoisonMarkFailed(fn: (failure: PoisonMarkFailure) => void): () => void;
  onPoison(fn: (event: PoisonEvent) => void): () => void;
  /** Fires once per markRetainedPoison call in which intents existed and NONE
   * matched a durable row — the ownership claim this signals has nothing left
   * to repair, unlike onPoison's per-matched-intent report. Never fires for a
   * round with no retained intents. */
  onPoisonMarkUnmatched(fn: () => void): () => void;
  /** Retained mark intents, including reload fallback metadata. */
  poisonMarkIntents(): readonly PoisonEvent[];
  /** Retry only durable poison marking. Never performs an ops POST. */
  retryPoisonMarks(): Promise<readonly PoisonEvent[]>;
  /** Drop retained mark intents without marking them. The escape
   * from a profile whose replica can never open: needs no replica call. If
   * the replica later opens, the unmarked batch redelivers, the server
   * rejects it again, and the normal poison → repair flow handles it then. */
  discardPoisonIntents(): void;
  /** POST one batch a recovery lease holds (replicaSync's flush), after the
   * lane entries it follows, as the drain orders its own. Runs under the
   * caller's "recovery" claim, so the barrier is not consulted; `beforePost`
   * is, before each POST, a lane entry's or the batch's own, since a poison
   * claim can land while any of them is out. What it throws, this throws,
   * with the entries not yet posted left as they were. Returns the ack's
   * reading. On success it settles
   * no ticket and no lane mark: the recovery commit deletes the row, and the
   * drain or settleCommitted settles it as for any row deleted out of band. A
   * lane entry ahead that the server rejects outright is discarded, as the
   * drain discards one, and delivery goes on; one that fails otherwise stays
   * retained and this throws. A terminal rejection of the batch itself
   * claims `poison`, keeps the mark intent, fails its ticket, starts the
   * mark without awaiting it, and throws; any other failure of the batch's
   * POST throws. Throws once the queue is disposed. */
  deliverLeased(batch: PendingBatch, beforePost: () => void):
    Promise<OpsAckReading>;
  /** Durable batches the server holds that no ack of this queue's settled: a
   * sync payload named them as already applied and the replica dropped their
   * rows (replicaSync). Each delivery resolves "delivered" and its lane mark
   * goes, the backoff resets and the drain runs on, as on the drain's ack;
   * the durable count is re-read. A stored ack that skipped an op emits
   * onSkipped, once per call. A batch already settled, or never this
   * queue's, settles nothing. */
  settleCommitted(
    batches: readonly { batch_id: BatchId; skipped: readonly SkippedOp[] }[],
  ): void;
  /** Durable batches whose rows a committed reset dropped (replicaSync).
   * Each delivery fails with WriteDiscardedError, unless the server has the
   * batch: one it acked resolves "delivered", and one whose POST is still out
   * waits for that answer. */
  settleDiscarded(batches: readonly { batch_id: BatchId }[]): void;
}

/** Well over an ordinary write, which takes tens of milliseconds at most. */
const KEEPS_UP_MS = 100;

let nextTicket = 1;

function ticket(scope: readonly string[] | undefined,
                settled: Promise<WriteOutcome>,
                delivered: Promise<DeliveryOutcome>): WriteTicket {
  return {
    id: mintTicketId(nextTicket++),
    scope: scope ?? [], settled, delivered,
  };
}

/** Durable store for poison-mark intents (localStorage by default). */
export interface PoisonIntentStore {
  read(): PoisonEvent[];
  write(intents: readonly PoisonEvent[]): void;
}

/** Everything the queue otherwise takes from module state or the network, so
 * a harness can run several independent queues in one process. */
export interface OpQueueDeps {
  post?: (body: OpBatch) => Promise<OpsAck>;
  clientId?: ClientId;
  poisonStore?: PoisonIntentStore;
  newBatchId?: () => BatchId;
  /** Where each batch is kept until the replica or the server has it. Without
   * one, every batch counts as not kept. */
  unstored?: UnstoredStore;
}

const defaultPost = (body: OpBatch): Promise<OpsAck> =>
  apiPost("/api/ops", { body });

const defaultPoisonStore: PoisonIntentStore = {
  read: readPoisonMarkIntents, write: writePoisonMarkIntents,
};

export function createOpQueue(replica: Replica, deps: OpQueueDeps = {}): OpQueue {
  const post = deps.post ?? defaultPost;
  const queueClientId = deps.clientId ?? clientId;
  const poisonStore = deps.poisonStore ?? defaultPoisonStore;
  const newBatchId = deps.newBatchId ?? freshBatchId;
  const { unstored } = deps;
  const postOps = (ops: BlockOp[], batchId: BatchId,
                   seenSeq?: SyncSeq): Promise<OpsAck> =>
    post({
      client_id: queueClientId, batch_id: batchId, ops,
      ...(seenSeq !== undefined ? { seen_seq: seenSeq } : {}),
    });
  let poisonMarkIntents = poisonStore.read();
  // Connectivity + retry policy lives in the queueState core; this shell owns
  // the timer handle and dispatches events into it.
  let qstate = createQueueState(poisonMarkIntents.length > 0 ? ["poison"] : []);
  let pendingCount = 0;
  let persistChain = Promise.resolve();
  let drainRun: Promise<DrainOutcome> | null = null;
  let drainAgain = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const desync = listeners<Desync>();
  const drained = listeners<DrainOutcome>();
  const skipped = listeners<void>();
  const pending = listeners<number>();
  const unsentInMemory = listeners<{ lost: number; kept: number }>();
  const riskChanged = listeners<void>();
  const poisonMarkFailed = listeners<PoisonMarkFailure>();
  const poison = listeners<PoisonEvent>();
  const poisonMarkUnmatched = listeners<void>();
  const released = listeners<BarrierOwner>();
  const barrier = listeners<void>();
  const unavailable = listeners<SessionFatalError>();
  /** Told when a late put-back may need to wait no longer, and at the
   * queue's end. */
  const lateMayGo = listeners<void>();
  const deliveries = new Map<BatchId, (outcome: DeliveryOutcome) => void>();
  // What is known of a batch in `deliveries` whose row is or may be gone: the
  // server acked it, or a reset dropped it. An ack wins.
  const acked = new Set<BatchId>();
  const discarded = new Set<BatchId>();
  // Those in `deliveries` that putBack added.
  const broughtBack = new Set<BatchId>();
  /** Why the server refused each stored batch that it did. A refusal can come
   * while a put-back of the batch awaits the replica, before its ticket. */
  const refusals = new Map<BatchId, ApiError>();
  // The durable batch the drain is posting.
  let posting: BatchId | null = null;
  // The in-memory lane: enqueues whose ops could not be persisted locally (a
  // full disk, OPFS access-handle contention, an exhausted SAH pool),
  // retained in FIFO order and delivered by drain() under the same
  // connectivity/retry/recovery policy as durable rows — never POSTed from
  // enqueue(). Its ordering against durable batches lives in the outbox core;
  // each entry's delivery resolver lives beside it, keyed by batch id.
  let outbox = createOutbox();
  const laneResolvers = new Map<BatchId, (outcome: DeliveryOutcome) => void>();
  // Whether the replica can be used at all, DERIVED from this queue's own
  // failed RPCs and latched only on evidence that is itself permanent (the
  // worker's latched open, or a terminally failed RPC client — never a
  // timeout). The queue does not need telling by anyone: the single owner is
  // the worker, and this is a local cache of what it said. Nothing here lifts
  // the recovery barrier — that decision needs the stronger `unusable`
  // evidence and belongs to startup.
  let availability: ReplicaAvailability | null = null;
  const noteReplicaFailure = (error: unknown): void => {
    const fatal = asSessionFatal(error);
    if (availability === null && fatal !== null) {
      availability = availabilityOf(fatal);
      // An unreachable replica may have stored rows these batches build on.
      if (availability === "unusable") {
        unstored?.noReplica();
        lateMayGo.emit(undefined);
      }
      unavailable.emit(fatal);
    }
  };

  /** Durable rows plus retained in-memory entries: what the UI must show as
   * "changes pending", and what a blocked drain reports. */
  const totalPending = (): number => pendingCount + outbox.entries.length;
  // Every lane mutation site (append, shift-on-delivery, shift-on-4xx)
  // already calls emitPending() immediately after, so this is the one choke
  // point that keeps onUnsentInMemory in step with the lane without a second
  // call site to forget. dispose() never touches the lane's length —
  // it settles entries in place, deliberately keeping them in the pending
  // diagnostic — so it needs no emit here either.
  // Each emission costs every subscriber a re-render, and in the app that is
  // one per mounted outline, so a count that did not move is not
  // published: a flushed edit used to publish `unsentInMemory: 0` on both its
  // persist and its delivery. null = nothing published yet, so a subscriber
  // registered before the first emit still learns the starting value.
  //
  // INVARIANT: every writer of pendingCount publishes through here, via
  // setPendingCount below, and no subscriber may write its own copy of the
  // count from any other source (refreshPending is the door for an outside
  // "re-read the durable table" — see the sync session's startup).
  // Suppressing a repeat is only sound while this cache is what the
  // subscribers actually hold: a
  // second writer moves them without moving `lastPending`, and every later
  // emit of that same number is then dropped as a no-op, leaving the count
  // stuck until it happens to change again.
  let lastPending: number | null = null;
  let lastLost: number | null = null;
  let lastKept: number | null = null;
  // When each batch whose persist has not finished was enqueued, oldest first.
  const waitingSince: number[] = [];
  /** The batches with no entry that are waiting, in the lane, or
   * `storedBehindLane`. */
  const notKept = new Set<BatchId>();
  /** The stored batches that follow a lane entry. Each keeps its own entry
   * while it does: `follows` alone says which of the two goes first, and it
   * dies with the page. */
  const storedBehindLane = new Set<BatchId>();
  /** By batch of `notKept`, the draft whose entry stands in for its own. */
  const standIns = new Map<BatchId, { id: BatchId; uid: BlockUid; text: string }>();
  let lastAtRisk = false;
  const waiting = (): boolean =>
    waitingSince.length > 0 || outbox.entries.length > 0;
  const atRisk = (): boolean => notKept.size > 0;
  const emitAtRisk = (): void => {
    if (atRisk() === lastAtRisk) return;
    lastAtRisk = !lastAtRisk;
    riskChanged.emit(undefined);
  };
  const emitPending = (): void => {
    const total = totalPending();
    const lost = outbox.entries.filter((e) => notKept.has(e.batchId)).length;
    const kept = outbox.entries.length - lost;
    if (total !== lastPending) {
      lastPending = total;
      pending.emit(total);
    }
    if (lost !== lastLost || kept !== lastKept) {
      lastLost = lost;
      lastKept = kept;
      unsentInMemory.emit({ lost, kept });
    }
    emitAtRisk();
  };

  /** The one way to move the durable count: assignment and publication in a
   * single step, so no path can leave the two apart (see emitPending). */
  const setPendingCount = (n: number): void => {
    pendingCount = n;
    emitPending();
  };

  const dropStandIn = (batchId: BatchId): void => {
    const draft = standIns.get(batchId);
    if (draft === undefined) return;
    standIns.delete(batchId);
    unstored?.remove(draft.id);
  };

  /** `batchId` is safe or refused: a later page load need not put it back. */
  const dropCopy = (batchId: BatchId): void => {
    notKept.delete(batchId);
    unstored?.remove(batchId);
    dropStandIn(batchId);
  };

  /** Keep a new batch, and settle which drafts' entries it makes needless. A
   * draft is put back after every batch, so its text would win over any that
   * was typed later: one that holds less than was sent goes at once, and a
   * stand-in goes when a batch with an entry was typed over its text. */
  const keepCopy = (
    batchId: BatchId, ops: BlockOp[], takesIn: BatchId | undefined,
  ): void => {
    const kept = unstored?.putBatch(batchId, ops, takesIn ?? null) === true;
    if (!kept) notKept.add(batchId);
    const edits = ops.filter((op) => op.op === "update_text");
    if (takesIn !== undefined) {
      const held = kept ? null : unstored?.draft(takesIn);
      const text = wellFormed(held?.text ?? "");
      if (held && edits.some((e) => e.uid === held.uid && e.text === text)) {
        standIns.set(batchId, { id: takesIn, uid: held.uid, text });
      } else {
        unstored?.remove(takesIn);
      }
    }
    if (!kept) return;
    for (const [id, { uid, text }] of standIns) {
      if (edits.some((e) => e.uid === uid
          && e.base_text_hash === sha256Hex(text))) dropStandIn(id);
    }
  };

  /** The one way to move the lane and its marks, so that a stored batch's
   * entry goes with its mark, however the mark goes. */
  const setOutbox = (next: OutboxState): void => {
    outbox = next;
    for (const batchId of storedBehindLane) {
      if (outbox.follows.has(batchId)) continue;
      storedBehindLane.delete(batchId);
      dropCopy(batchId);
      emitAtRisk();
    }
  };

  /** Settle the lane entry `head` with `outcome`, shifting it out of the lane
   * only if it is still at the front (see settleHead: the drain and
   * deliverLaneAhead may race to settle the same head). Its resolver is
   * called at most once; a second settle finds none. */
  const settleLaneHead = (
    head: LaneEntry, outcome: DeliveryOutcome,
  ): void => {
    setOutbox(settleHead(outbox, head.batchId));
    dropCopy(head.batchId);
    const resolve = laneResolvers.get(head.batchId);
    laneResolvers.delete(head.batchId);
    resolve?.(outcome);
    emitPending();
  };

  /** Read a committed batch's ack — the one place the delivery sites (lane
   * head, durable batch, the lane ahead of a leased batch, the leased batch)
   * do so. Skipped ops are not a
   * rejection: the batch committed, so nothing is retried or discarded. The
   * skipped list is consulted regardless of `availability`: a replica-backed
   * tab's own feed tombstones the replica row, but no resync event follows
   * from that alone, so the view keeps the ghost until something else bumps
   * resync. The extra refetch is harmless when the feed also converges the
   * row. */
  const noteCommitted = (ack: OpsAck): OpsAckReading => {
    const reading = readOpsAck(ack);
    if (reading.skipped.length > 0) {
      skipped.emit(undefined);
    }
    return reading;
  };

  const finishDelivery = (batchId: BatchId, outcome: DeliveryOutcome): void => {
    acked.delete(batchId);
    discarded.delete(batchId);
    broughtBack.delete(batchId);
    const resolve = deliveries.get(batchId);
    if (!resolve) return;
    deliveries.delete(batchId);
    resolve(outcome);
  };

  /** Hear of the delivery of a stored batch, beside whoever does already. */
  const awaitDelivery = (batchId: BatchId): Promise<DeliveryOutcome> =>
    new Promise((resolve) => {
      const other = deliveries.get(batchId);
      deliveries.set(batchId, (outcome) => {
        other?.(outcome);
        resolve(outcome);
      });
    });

  /** The durable row of `batchId` is gone. Every way it can go but a
   * discard means that the server has the batch. */
  const finishGone = (batchId: BatchId): void => {
    setOutbox(forget(outbox, batchId));
    finishDelivery(batchId, discarded.has(batchId) && !acked.has(batchId)
      ? { status: "failed", error: new WriteDiscardedError() }
      : { status: "delivered" });
  };

  /** The durable queue was seen empty. A row can be deleted outside the drain
   * (a recovery's flush, a rebase settle), which leaves its ticket here. */
  const finishAllGone = (): void => {
    for (const batchId of [...deliveries.keys()]) finishGone(batchId);
    acked.clear();
  };

  const runEffects = (effects: readonly QueueEffect[]): void => {
    for (const eff of effects) {
      if (eff.type === "clear-timer") {
        if (retryTimer !== null) clearTimeout(retryTimer);
        retryTimer = null;
      } else if (eff.type === "start-timer") {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          dispatch({ type: "retry-fired" });
          void drain();
        }, eff.delayMs);
      } else {
        kick();
      }
    }
  };

  /** The first two know rows by id. A recovery holds the worker for as long
   * as its snapshot downloads, and a call made then would keep every edit
   * behind it waiting, then time out. */
  const lateMustWait = (): boolean => qstate.holders.has("startup")
    || qstate.holders.has("poison") || qstate.holders.has("recovery");

  const dispatch = (event: QueueEvent) => {
    const before = qstate.holders;
    const transition = transitionQueue(qstate, event);
    qstate = transition.state;
    runEffects(transition.effects);
    if (event.type === "resume" && before.has(event.owner)) {
      released.emit(event.owner);
    }
    if (transition.state.holders.size !== before.size) barrier.emit(undefined);
    if (qstate.disposed || !lateMustWait()) lateMayGo.emit(undefined);
    return transition;
  };

  const countPending = async (): Promise<number> => {
    // A replica whose availability is already known must not be asked: skip
    // the RPC rather than rediscovering it on every call via a rejected
    // promise.
    if (availability !== null) return pendingCount;
    try {
      setPendingCount(await replica.pendingCount());
    } catch (error: unknown) {
      // The last observed count is still the best terminal diagnostic.
      noteReplicaFailure(error);
    }
    return pendingCount;
  };

  const blocked = async (
    reason: QueueBlockReason,
    error?: unknown,
  ): Promise<DrainOutcome> => {
    await countPending();
    return {
      status: "blocked",
      reason,
      pending: totalPending(),
      ...(error === undefined ? {} : { error }),
    };
  };

  const failed = async (error: unknown): Promise<DrainOutcome> => {
    await countPending();
    const transition = dispatch({ type: "delivery-failed" });
    return {
      status: "blocked", reason: transition.blockedReason!,
      pending: totalPending(), error,
    };
  };

  /** Retain the mark intent so a reload, or an RPC failure right after this
   * call, still marks it. A mark RPC that throws leaves the row deliverable,
   * so an outside resume can hand the same batch out for a second rejection
   * — harmless here, since the only other effect a rejection drives, removing
   * the batch's `follows` mark, is an idempotent Map delete rather than the
   * decrement it used to be. */
  const rememberPoisonMark = (event: PoisonEvent): void => {
    poisonMarkIntents = withIntent(poisonMarkIntents, event);
    poisonStore.write(poisonMarkIntents);
  };

  const markRetainedPoison = async (): Promise<readonly PoisonEvent[]> => {
    if (qstate.disposed) throw new QueueDisposedError();
    const intents = [...poisonMarkIntents];
    if (intents.length === 0) return [];
    dispatch({ type: "pause", owner: "poison" });
    let result: { pending: number; matched: boolean } | null = null;
    const matchedIntents: PoisonEvent[] = [];
    for (const event of intents) {
      try {
        result = await replica.markPoisoned(event.id, JSON.stringify({
          status: event.status, message: event.message,
        }), event.batch_id);
        if (result.matched) matchedIntents.push(event);
      } catch (error: unknown) {
        // Same fact, learned from a different call. An unmarkable intent still
        // holds the gate: knowing the replica is gone does not make delivering
        // past a KNOWN-rejected batch safe.
        noteReplicaFailure(error);
        poisonMarkFailed.emit({ event, error });
        throw error;
      }
    }
    if (result !== null) setPendingCount(result.pending);
    // The database is now the durable source of truth. Removing fallback
    // metadata before publication is crash-safe: startup discovers the
    // poisoned database rows. If removal fails, marking is idempotent.
    // Only this call's intents go: another rejection may have added one while
    // these marks awaited, and that one is not marked yet.
    poisonMarkIntents = withoutIntents(poisonMarkIntents, intents);
    poisonStore.write(poisonMarkIntents);
    matchedIntents.forEach((event) => poison.emit(event));
    if (intents.length > 0 && matchedIntents.length === 0) {
      poisonMarkUnmatched.emit(undefined);
    }
    return matchedIntents;
  };

  /** A lane entry has no durable row to poison, so terminal means
   * discarded: drop exactly the rejected entry — the only discard this
   * queue makes on its own — hold later entries behind the recovery
   * barrier, and let the onDesync listener run the authoritative repair
   * that resumes it. */
  const discardRejectedLaneHead = (head: LaneEntry, error: ApiError): void => {
    dispatch({ type: "pause", owner: "lane" });
    settleLaneHead(head, { status: "failed", error });
    desync.emit({ error, lane: true });
  };

  /** Deliver every lane entry `batchId` follows, in order. An entry the
   * server rejects outright is discarded as the drain discards it, and
   * delivery goes on under the `lane` claim that discard takes (why that is
   * safe: docs/architecture/sync-recovery.md § The recovery barrier). Any
   * other error leaves the entry retained and throws, and so does one from
   * `beforePost`, asked before each POST. */
  const deliverLaneAhead = async (
    batchId: BatchId, beforePost: () => void,
  ): Promise<void> => {
    while (headPrecedes(outbox, batchId)) {
      beforePost();
      const head = laneHead(outbox)!;
      let ack: OpsAck;
      try {
        ack = await postOps(head.ops, head.batchId);
      } catch (error: unknown) {
        if (!isTerminalRejection(error)) throw error;
        discardRejectedLaneHead(head, error);
        continue;
      }
      noteCommitted(ack);
      settleLaneHead(head, { status: "delivered" });
    }
  };

  /** Deliver the retained head — the drain's own caller has already checked
   * headPrecedes, so this only posts and settles. Returns the outcome the
   * drain must report, or null to keep looping. */
  const deliverLaneHead = async (
    head: LaneEntry,
  ): Promise<DrainOutcome | null> => {
    let ack: OpsAck;
    try {
      ack = await postOps(head.ops, head.batchId);
    } catch (error: unknown) {
      if (isTerminalRejection(error)) {
        discardRejectedLaneHead(head, error);
        return blocked("recovering", error);
      }
      return failed(error);
    }
    noteCommitted(ack);
    settleLaneHead(head, { status: "delivered" });
    dispatch({ type: "batch-succeeded" });
    return null;
  };

  /** The synchronous half of a durable batch's rejection, shared by the
   * drain and a recovery's leased POST: everything but the mark itself. */
  const claimRejectedBatch = (batch: PendingBatch, error: ApiError): void => {
    const event: PoisonEvent = {
      id: batch.id,
      batch_id: batch.batch_id,
      ops: batch.ops,
      status: error.status,
      message: error.message,
    };
    // Claim the shared recovery barrier as soon as the server rejects
    // the batch. markPoisoned may wait behind a recovery lease whose
    // snapshot still says this row is valid; that lease reads this claim
    // (holds("poison")) before each POST, so it learns it is stale first.
    dispatch({ type: "pause", owner: "poison" });
    rememberPoisonMark(event);
    refusals.set(batch.batch_id, error);
    finishDelivery(batch.batch_id, { status: "failed", error });
    // Terminal for this batch: it is never POSTed again (the barrier holds
    // until the repair, and marking is retried, never delivery), so its
    // `follows` mark — if it had one at all — is removed here rather than
    // waiting for a deleteBatch that will never arrive.
    setOutbox(forget(outbox, batch.batch_id));
  };

  /** The server rejected a durable batch outright. Terminal for that batch:
   * it is poisoned rather than retried, and the recovery barrier holds until
   * an outside repair lifts it. */
  const rejectDurableBatch = async (
    batch: PendingBatch, error: ApiError,
  ): Promise<DrainOutcome> => {
    claimRejectedBatch(batch, error);
    try {
      await markRetainedPoison();
    } catch (rpcError: unknown) {
      return failed(rpcError);
    }
    return blocked("recovering");
  };

  const runDrain = async (): Promise<DrainOutcome> => {
    await settleAll();
    for (;;) {
      // Every way round this loop awaited something, so the barrier is asked
      // here for all of them. Before drainAgain is cleared: a kick that landed
      // meanwhile is drain()'s to answer once this run reports the block.
      const block = terminalReason(qstate);
      if (block !== null) return blocked(block);
      drainAgain = false;
      // The durable queue is unreachable in this session, so nothing durable
      // can be delivered and nothing durable can still stand ahead of a
      // retained entry FOR THIS SESSION.
      //
      // This does not hold across sessions: a later session with a working
      // replica replays the deferred durable rows, and by then they are
      // strictly behind the lane ops this session already delivered. That
      // ordering is defensible rather than merely accepted, because both
      // choke points stamp the guards: base_text_hash on update_text and
      // base_subtree_hash on delete. The durable row's hash was taken against
      // a tree that is now stale, so the server lands its texts under a
      // daily-note `[[conflict]]` header instead of silently overwriting or
      // deleting the newer lane op's work.
      //
      // pendingCount is deliberately NOT zeroed: durable rows persisted
      // before the replica died are genuinely undelivered and belong in the
      // pending diagnostic. Outstanding delivery promises are deliberately
      // left unsettled — dispose() is what settles them — because resolving
      // them "delivered" would be a lie and resolving them "failed" would
      // change what the outline session's replay does.
      if (availability !== null) {
        const head = laneHead(outbox);
        if (head === undefined) return { status: "drained" };
        const outcome = await deliverLaneHead(head);
        if (outcome !== null) return outcome;
        continue;
      }
      let batch;
      try {
        batch = await replica.nextBatch();
      } catch (error: unknown) {
        noteReplicaFailure(error);
        if (availability === null) return failed(error);
        continue;
      }
      // A barrier owner may have paused while the read waited on the worker
      // (a recovery's lease queues behind it): nothing posts past a pause.
      const readBlock = terminalReason(qstate);
      if (readBlock !== null) return blocked(readBlock);
      // The lane now needs this read before it can go out — a batch persisted
      // after the head is what used to let it overtake — so a
      // transient nextBatch() failure (caught above) delays the lane through
      // the normal backoff rather than losing it.
      if (headPrecedes(outbox, batch?.batch_id ?? null)) {
        const outcome = await deliverLaneHead(laneHead(outbox)!);
        if (outcome !== null) return outcome;
        continue;
      }
      if (batch === null) {
        finishAllGone();
        // Nothing durable is left, so no mark this queue holds can still be
        // waiting on a real predecessor: a batch flushed out-of-band (a
        // recovery lease, a rebase settle) never reaches deleteBatch or
        // rejectDurableBatch here to remove its own mark, and a stale one left
        // behind would hold the lane waiting on a batch_id that will never
        // return.
        setOutbox(clearMarks(outbox));
        // Published, not just assigned: an empty durable queue is exactly the
        // case where a stale over-count is cleared, and a banner still showing
        // the old number is the visible half of that.
        setPendingCount(0);
        if (outbox.entries.length > 0) continue;
        if (drainAgain) continue;
        return { status: "drained" };
      }
      let ack: OpsAck;
      posting = batch.batch_id;
      try {
        ack = await postOps(batch.ops, batch.batch_id, batch.seen_seq);
      } catch (error: unknown) {
        if (isTerminalRejection(error)) {
          return rejectDurableBatch(batch, error);
        }
        return failed(error);
      } finally {
        posting = null;
      }
      acked.add(batch.batch_id);
      const reading = noteCommitted(ack);
      let result;
      try {
        // The ack's seq lets a pull that snapshotted this batch as pending
        // accept a window that already carries it, instead of refetching
        // (the save's WS nudge and this ack race).
        result = await replica.deleteBatch(batch.id, batch.batch_id, reading.seq);
      } catch (error: unknown) {
        noteReplicaFailure(error);
        return failed(error);
      }
      finishDelivery(batch.batch_id, { status: "delivered" });
      // This batch is delivered, so its mark (if it had one — see outbox.ts)
      // no longer needs to hold any lane head behind it.
      setOutbox(forget(outbox, batch.batch_id));
      if (result.pending === 0) finishAllGone();
      setPendingCount(result.pending);
      dispatch({ type: "batch-succeeded" });
    }
  };

  const drain = (): Promise<DrainOutcome> => {
    if (drainRun) {
      drainAgain = true;
      return drainRun;
    }
    drainRun = runDrain()
      .catch(failed)
      .then((outcome) => {
        drained.emit(outcome);
        // A kick() landing after runDrain's own final drainAgain check
        // (which loops once more only while the queue still looks empty)
        // but before drainRun is cleared below would otherwise be dropped
        // silently: kick() only records it by setting drainAgain when
        // drainRun is still set, and nothing else re-checks that flag once
        // runDrain has returned. Re-check it here: this is the only place
        // that can still see a kick landing in that window.
        //
        // A blocked outcome is not automatically dead: the very event that
        // kicked may be what lifted the block (setOnline(true) racing a drain
        // concluding offline, resume() racing one concluding recovering), and
        // dropping the kick then leaves delivery waiting for whatever kicks
        // the queue next — the user's next edit, or another reconnect.
        // So redrain only once the queue is no longer terminally
        // blocked: a still-offline queue would just repeat the same block, and
        // a retryable outcome already owns an armed timer that must keep its
        // backoff rather than being pre-empted by an immediate retry.
        // Late callers sharing this promise still observe the blocked outcome
        // that was true when it settled, not the redrain's.
        const missedKick = drainAgain && (outcome.status === "drained"
          || (terminalReason(qstate) === null && !qstate.retryScheduled));
        drainAgain = false;
        drainRun = null;
        if (missedKick) kick();
        return outcome;
      });
    return drainRun;
  };

  const kick = (): void => {
    if (drainRun) {
      drainAgain = true;
      return;
    }
    void drain();
  };

  const settleAll = async (): Promise<void> => {
    for (;;) {
      const tail = persistChain;
      await tail;
      if (tail === persistChain) return;
    }
  };

  /** Runs `work` once every earlier write has its answer. Later ones wait for
   * it, and go on however it ends. */
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const run = persistChain.then(work, work);
    persistChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const putBackStored = async (
    claims: readonly Claim[],
  ): Promise<PutBackOutcome> => {
    const { plan } = planPutBack(claims.map((c) => c.entries), true);
    const ids = plan.batches.map((b) => b.batchId);
    // One refused and repaired before now is posted again, and answered anew.
    for (const id of ids) refusals.delete(id);
    const { pending: stored } = await replica.putBack(plan.batches);
    for (const id of [...ids, ...plan.drop]) dropCopy(id);
    if (qstate.disposed) return { status: "left" };
    const tickets = ids.map((id) => {
      broughtBack.add(id);
      return ticket(undefined, Promise.resolve({
        status: "persisted", pending: stored,
      }), awaitDelivery(id));
    });
    for (const id of ids) {
      const error = refusals.get(id);
      if (error !== undefined) finishDelivery(id, { status: "failed", error });
    }
    setPendingCount(stored);
    try {
      // One that the server had already was left out, and no drain would
      // meet it.
      const rows = new Set(
        (await replica.pendingBatches()).map((b) => b.batch_id));
      for (const id of ids) if (!rows.has(id)) finishGone(id);
    } catch (error: unknown) {
      noteReplicaFailure(error);
    }
    if (!qstate.disposed) kick();
    return { status: "stored", tickets, refused: plan.refused, left: [] };
  };

  /** Not proof that nothing was stored: the replica may have been lost after.
   * The ids then keep either copy from landing twice. */
  const putBackInLane = (
    claims: readonly Claim[], error: ReplicaUnusableError,
  ): PutBackOutcome => {
    const { plan, left } = planPutBack(claims.map((c) => c.entries), false);
    plan.drop.forEach(dropCopy);
    const tickets = plan.batches
      .filter(({ batchId }) => !laneResolvers.has(batchId))
      .map(({ batchId, ops }) => {
        setOutbox(append(outbox, batchId, ops));
        return ticket(undefined, Promise.resolve({ status: "failed", error }),
          new Promise((resolve) => { laneResolvers.set(batchId, resolve); }));
      });
    emitPending();
    kick();
    return { status: "lane", tickets, refused: plan.refused,
             left: left.map((at) => claims[at]) };
  };

  const putBackNow = async (
    claims: readonly Claim[],
  ): Promise<PutBackOutcome> => {
    if (qstate.disposed) return { status: "left" };
    if (claims.length === 0) {
      return { status: "stored", tickets: [], refused: [], left: [] };
    }
    try {
      return await putBackStored(claims);
    } catch (error: unknown) {
      noteReplicaFailure(error);
      if (qstate.disposed) return { status: "left" };
      return error instanceof ReplicaUnusableError
        ? putBackInLane(claims, error) : { status: "left", error };
    }
  };

  return {
    enqueue(sent, scope, takesIn) {
      // The queue's append is where every write of this tab enters sync, so
      // every copy a batch can have -- the durable row, the in-memory lane
      // entry and the entry in `unstored` -- holds the text the server will
      // store (replica/wellFormed).
      const ops = wellFormedOps(sent);
      if (ops.length === 0) {
        return ticket(scope, Promise.resolve({
          status: "persisted", pending: pendingCount,
        }), Promise.resolve({ status: "delivered" }));
      }
      let resolve!: (outcome: WriteOutcome) => void;
      const outcome = new Promise<WriteOutcome>((done) => { resolve = done; });
      let resolveDelivery!: (outcome: DeliveryOutcome) => void;
      const delivered = new Promise<DeliveryOutcome>((done) => {
        resolveDelivery = done;
      });
      const fail = (error: unknown): void => {
        resolve({ status: "failed", error });
        resolveDelivery({ status: "failed", error });
      };
      // The server's guard, judged before the replica's copy of it: a
      // session with no usable replica retains whatever its enqueue throws
      // and posts it, and the server's 400 would discard the batch's other
      // ops too. Every producer judges its own text first; this catches one
      // that does not.
      const overLimit = findOpTextLimitViolation(ops);
      if (overLimit !== null) {
        if (takesIn !== undefined) unstored?.remove(takesIn);
        const refuse = (): void => {
          if (qstate.disposed) {
            fail(new QueueDisposedError());
            return;
          }
          // Terminal like an op the replica rejects (below): the outline
          // already applied the ops, so only a desync repairs it.
          const error = new Error(
            `block ${overLimit.uid}: ${describeTextLimit(overLimit.violation)}`);
          fail(error);
          desync.emit({ error, lane: false });
        };
        persistChain = persistChain.then(refuse, refuse);
        return ticket(scope, outcome, delivered);
      }
      // Minted BEFORE the RPC so a lost reply cannot split the batch's
      // identity: if the worker persisted the row but the reply never
      // arrived (iOS suspending a PWA mid-RPC), the lane copy retained in
      // the catch below still carries the row's id, and whichever copy
      // delivers second lands on the server's applied_batches replay
      // instead of a create-collision 400. An entry put back by a later page
      // load is told from its row by the same id.
      const batchId = newBatchId();
      keepCopy(batchId, ops, takesIn);
      const persist = async (): Promise<void> => {
        if (qstate.disposed) {
          fail(new QueueDisposedError());
          return;
        }
        // Marked behind every lane entry appended before it, if any (see
        // markFollows), BEFORE the RPC: a reply that times out does not
        // stop the worker persisting the row later, and an unmarked row
        // counts as ahead of the whole lane.
        setOutbox(markFollows(outbox, batchId));
        // The mark ends with the page. This batch may have no copy to say
        // that it came after the lane's, so the replica is told: of the last
        // that has a copy, since no page load can put another back.
        const ahead = outbox.entries
          .filter((e) => !notKept.has(e.batchId)).at(-1);
        try {
          const result = await (ahead === undefined
            ? replica.enqueue(ops, batchId)
            : replica.enqueue(ops, batchId, ahead.batchId));
          if (outbox.follows.has(batchId)) storedBehindLane.add(batchId);
          else dropCopy(batchId);
          if (qstate.disposed) {
            resolveDelivery({
              status: "failed", error: new QueueDisposedError(),
            });
          } else {
            deliveries.set(batchId, resolveDelivery);
          }
          setPendingCount(result.pending);
          resolve({ status: "persisted", pending: pendingCount });
          if (!qstate.disposed) kick();
        } catch (error: unknown) {
          resolve({ status: "failed", error });
          const replicaError = error instanceof ReplicaError ? error : null;
          // The replica refused the OP, not the storing of it (unsupported
          // title syntax): the server would refuse it too, so retaining and
          // retrying can never help. The ONE case that still desyncs.
          if (replicaError?.rejected === true) {
            // Refused before anything was stored: no durable copy exists.
            setOutbox(forget(outbox, batchId));
            dropCopy(batchId);
            resolveDelivery({ status: "failed", error });
            desync.emit({ error, lane: false });
            return;
          }
          // Everything else means "could not persist locally right now", which
          // is NEVER a server rejection: the replica is a cache, not the
          // durability boundary. Firing onDesync would be the wrong answer,
          // because its authoritative repair would wipe the active outline to
          // the (edit-less) server state and detach the editor mid-keystroke.
          // So the ops are retained for ordered delivery by drain().
          //
          // Never classify by matching error MESSAGE text: any unlisted shape
          // — a wasm init failure, OPFS unavailable in private browsing, a
          // dead worker's RpcLifecycleError — must still be retained rather
          // than lost, and must not rebase the outline. The one-item
          // blocklist above (`rejected === true`) is the only case allowed
          // to bypass that.
          noteReplicaFailure(error);
          if (qstate.disposed) {
            resolveDelivery({
              status: "failed", error: new QueueDisposedError(),
            });
            return;
          }
          // Retain the ops in an ordered in-memory lane and let drain()
          // deliver them: that keeps offline state, backoff and the
          // recovery barrier in force, and keeps these ops behind the
          // durable batches that preceded them — by construction,
          // not by count (see append).
          setOutbox(append(outbox, batchId, ops));
          laneResolvers.set(batchId, resolveDelivery);
          emitPending();
          kick();
        }
      };
      const store = async (): Promise<void> => {
        try {
          await persist();
        } finally {
          waitingSince.shift();
          emitAtRisk();
        }
      };
      waitingSince.push(performance.now());
      emitAtRisk();
      persistChain = persistChain.then(store, store);
      return ticket(scope, outcome, delivered);
    },
    async adoptLeftovers() {
      let batches: readonly PendingBatch[];
      try {
        batches = await replica.pendingBatches();
      } catch (error: unknown) {
        noteReplicaFailure(error);
        return [];
      }
      if (qstate.disposed) return [];
      // A rejected batch is the poison repair's. One with a resolver is this
      // session's own, enqueued while the read was out.
      const rejected = new Set(poisonMarkIntents.map((e) => e.batch_id));
      return batches
        .filter(({ batch_id: id, poisoned }) => !poisoned && !rejected.has(id)
          && (!deliveries.has(id) || broughtBack.has(id))
          && !laneResolvers.has(id))
        .map(({ batch_id: id, ops }) => ({ ops, ticket: ticket(
          undefined,
          Promise.resolve({ status: "persisted", pending: pendingCount }),
          awaitDelivery(id)) }));
    },
    putBack: (claims) => inTurn(async () => putBackNow(await claims)),
    async putBackLate(claim) {
      for (;;) {
        if (availability === "unusable" && needsReplica(claim.entries)) {
          return { status: "lane", tickets: [], refused: [], left: [claim] };
        }
        if (lateMustWait() && !qstate.disposed) {
          await new Promise<void>((resolve) => {
            const off = lateMayGo.add(() => { off(); resolve(); });
          });
        }
        // An owner may claim the barrier before this turn comes, and the
        // edits behind must not wait for its release.
        const outcome = await inTurn(async () =>
          lateMustWait() && !qstate.disposed ? null : putBackNow([claim]));
        if (outcome !== null) return outcome;
      }
    },
    settled: settleAll,
    drain,
    setOnline(next) {
      dispatch({ type: "set-online", online: next });
    },
    pause(owner) {
      dispatch({ type: "pause", owner });
    },
    resume(owner) {
      dispatch({ type: "resume", owner });
    },
    holds: (owner) => qstate.holders.has(owner),
    onRelease: released.add,
    onBarrier: barrier.add,
    dispose() {
      if (qstate.disposed) return;
      dispatch({ type: "dispose" });
      const error = new QueueDisposedError();
      for (const batchId of [...deliveries.keys()]) {
        finishDelivery(batchId, { status: "failed", error });
      }
      // Settle every retained entry, but keep the lane populated: exactly like
      // the durable row a disposed queue still reports, these ops belong in the
      // terminal pending diagnostic. No new drain can start (runDrain
      // short-circuits on terminalReason), and if a POST already in flight
      // succeeds its settle finds no resolver left, so the entry stays failed.
      for (const resolve of laneResolvers.values()) {
        resolve({ status: "failed", error });
      }
      laneResolvers.clear();
    },
    onDesync: desync.add,
    onDrain: drained.add,
    onSkipped: skipped.add,
    onPending: pending.add,
    async refreshPending() {
      await countPending();
      return totalPending();
    },
    onUnsentInMemory: (fn) =>
      unsentInMemory.add(({ lost, kept }) => { fn(lost, kept); }),
    waiting,
    atRisk,
    keepsUp: () => outbox.entries.length === 0
      && !qstate.holders.has("recovery")
      && (waitingSince.length === 0 || (waitingSince.length === 1
        && performance.now() - waitingSince[0] < KEEPS_UP_MS)),
    onAtRisk: riskChanged.add,
    onUnavailable: unavailable.add,
    onPoisonMarkFailed: poisonMarkFailed.add,
    onPoison: poison.add,
    onPoisonMarkUnmatched: poisonMarkUnmatched.add,
    poisonMarkIntents: () => [...poisonMarkIntents],
    retryPoisonMarks: markRetainedPoison,
    discardPoisonIntents: () => {
      poisonMarkIntents = [];
      poisonStore.write(poisonMarkIntents);
    },
    settleCommitted(batches) {
      if (batches.length === 0) return;
      if (batches.some((b) => b.skipped.length > 0)) skipped.emit(undefined);
      for (const { batch_id: batchId } of batches) {
        finishDelivery(batchId, { status: "delivered" });
        setOutbox(forget(outbox, batchId));
      }
      void countPending();
      // As on a drain ack: the backoff resets, and the rows behind a dropped
      // head go out now rather than when the retry timer armed for that head
      // (its lost ack) fires.
      dispatch({ type: "batch-succeeded" });
      if (!qstate.disposed) kick();
    },
    settleDiscarded(batches) {
      for (const { batch_id: batchId } of batches) {
        setOutbox(forget(outbox, batchId));
        if (!deliveries.has(batchId)) continue;
        discarded.add(batchId);
        if (batchId !== posting) finishGone(batchId);
      }
    },
    async deliverLeased(batch, beforePost) {
      if (qstate.disposed) throw new QueueDisposedError();
      await deliverLaneAhead(batch.batch_id, beforePost);
      beforePost();
      if (qstate.disposed) throw new QueueDisposedError();
      let ack: OpsAck;
      try {
        ack = await postOps(batch.ops, batch.batch_id, batch.seen_seq);
      } catch (error: unknown) {
        if (isTerminalRejection(error)) {
          claimRejectedBatch(batch, error);
          // Not awaited: markPoisoned passes the replica's worker gate, which
          // the recovery's own lease holds, so the mark lands after the run
          // aborts. A mark failure is already reported by onPoisonMarkFailed.
          void markRetainedPoison().catch(() => undefined);
        }
        throw error;
      }
      acked.add(batch.batch_id);
      return noteCommitted(ack);
    },
  };
}
