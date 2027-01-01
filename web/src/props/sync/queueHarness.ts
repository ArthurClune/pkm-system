// pattern: Imperative Shell
// The queue property's world: the real op queue, client runtime and outline
// repair, wired by hand as createSyncSession (sync/session.ts) wires them,
// around stand-ins the property steps one command at a time. A session
// would bring the real replicaSync, whose repair snapshot and recovery the
// stand-ins below replace so that a command can step them. Every stand-in
// is a part of the app's surroundings, never of the code under test:
//   worker    a FIFO of replica calls behind a gate, as the replica worker's
//             recovery gate runs them; a held gate keeps every later call
//             waiting, a timed-out enqueue's write included. A call times out
//             only after the drain's reads sent before it, as they share one
//             limit. It can die once, which fails every waiting call and
//             every later one
//   server    one POST in flight at a time, answered by a command; a batch
//             drawn bad is rejected with a 400 whenever it is posted
//   repairs   the poison repair's snapshot (replicaSync.rebaseAuthoritative)
//             and the outline repair's outline read each wait on a command
//   recovery  replicaSync's runRecovery: pause("recovery"), the lease's gate,
//             its preemptible flush through deliverLeased one row per
//             command, then a commit that deletes the rows it got acks for
//             (an abort, after a failed flush, keeps them), the gate and
//             resume("recovery"). It may instead end as Reset local data
//             does, whose commit drops every row. It starts only once
//             startup has let go, as replicaSync starts after the runtime's
//             startup
//   storage   the real store of text not yet stored, over storage that an
//             edit may be drawn to find full
//   past      what earlier page loads and other tabs kept, put back by the
//             real flow (queuePast.ts), when the example's first command
//             says so. This page load may then have no usable replica, and
//             startup may wait for the lock service: the runtime's startup
//             runs beside the commands until its poison discovery answers
//   marks     a bad batch's first mark fails, or finds no row (the
//             stand-in deletes it first, as a reset would have), as drawn;
//             the banner's Retry and Discard are commands too, offered
//             once a mark has failed, and Discard also while a repair
//             runs, which the runtime's rule covers
// The model (queueModel.ts) watches the same events and judges each POST as
// it starts. Retry timers are vitest's fake setTimeout, fired only by the
// retryTimer command, so an example replays from its seed.
import { vi } from "vitest";
import { ApiError } from "../../api/client";
import type { BatchId } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import type { OpBatch, OpsAck } from "../../api/payloads";
import { MAX_LINK_NESTING } from "../../grammar/textLimits";
import type { PendingBatch, Replica } from "../../replica/client";
import { ReplicaError, ReplicaUnusableError, RpcLifecycleError } from "../../replica/errors";
import { createClientRuntime } from "../../sync/clientRuntime";
import { createOutlineRepair } from "../../sync/outlineRepair";
import { memReplica, putBackInto } from "../../sync/memReplica";
import { createOpQueue, WriteDiscardedError, type DeliveryOutcome,
         type WriteTicket } from "../../sync/opQueue";
import { entryKey } from "../../sync/unstoredCore";
import { createUnstoredStore } from "../../sync/unstoredStore";
import { batchIdOf, clientIdOf, fakeUnstoredEnv, pendingRowIdOf, seqOf,
         uidOf } from "../../test-helpers";
import { behindProblems, claimProblems, copyProblems, deliveryProblems, followsLane, heardProblems, heldBy,
         holders, initialModel, keepsUpProblems, keptProblems, laneProblems, lockProblems,
         noteApplied, noteNoRow, notePoisonRelease, notePost, noteRead, noteRepairDelete, noteSafe,
         passedInLane, releaseProblems,
         ticketProblem, unloadProblems, waitingProblems, type BatchInfo, type Fate, type Mark,
         type Owner, type Persist, type Refusal } from "./queueModel";
import { createPast, type EditKind, type PastLoadDraw } from "./queuePast";

export type Respond = "ack" | "lostAck" | "netFail";

export type QueueCmd =
  | { t: "edit"; persist: Persist; refusal: Refusal; bad: boolean; mark: Mark;
      full: boolean }
  | { t: "respond"; kind: Respond }
  | { t: "offline" }
  | { t: "online" }
  | { t: "pauseStartup" }
  | { t: "resumeStartup" }
  | { t: "recoveryStart" }
  | { t: "recoveryEnd" }
  | { t: "resetEnd" }
  | { t: "holdGate" }
  | { t: "releaseGate" }
  | { t: "repair"; ok: boolean }
  | { t: "outlineStable" }
  | { t: "outlineFails" }
  | { t: "outlineDone" }
  | { t: "retryTimer" }
  | { t: "drain" }
  | { t: "retryMarks" }
  | { t: "discard" }
  | { t: "recoveryFlush" }
  | { t: "workerDies" }
  /** Only as the first command. `slow`: the locks do not answer yet. */
  | { t: "past"; loads: PastLoadDraw[]; unusable: boolean; slow: boolean }
  | { t: "slowLocks" }
  | { t: "answerLocks" }
  | { t: "tabEdit"; tab: number; kind: EditKind; bad: boolean }
  | { t: "tabDies"; tab: number; fate: Fate }
  | { t: "dismiss" };

const showLoad = ({ replica, sent, fate, edits }: PastLoadDraw): string =>
  `${replica ? "load" : "load without a replica"} [${edits.map((e) => e.kind +
    `${e.stored ? e.heard ? " heard" : " stored" : ""}${e.bad ? " bad" : ""}`).join(", ")}]` +
  `${sent > 0 ? ` sent ${sent}` : ""}${fate === "ok" ? "" : ` ${fate}`}`;

export const showCmd = (c: QueueCmd): string => {
  switch (c.t) {
    case "edit":
      return `edit(${c.persist}${c.refusal === "none" ? "" : `, ${c.refusal}`}` +
        `${c.bad ? ", bad" : ""}${c.bad && c.mark !== "ok" ? `, mark ${c.mark}` : ""}` +
        `${c.full ? ", storage full" : ""})`;
    case "respond": return `respond(${c.kind})`;
    case "repair": return `repair(${c.ok ? "ok" : "fails"})`;
    case "past":
      return `past(${c.loads.map(showLoad).join("; ") || "nothing"}` +
        `${c.unusable ? ", no usable replica" : ""}${c.slow ? ", slow locks" : ""})`;
    case "tabEdit": return `tabEdit(${c.tab}, ${c.kind}${c.bad ? ", bad" : ""})`;
    case "tabDies": return `tabDies(${c.tab}${c.fate === "ok" ? "" : `, ${c.fate}`})`;
    default: return c.t;
  }
};

/** Batch ids whose enqueue reply the worker will lose: a teeth mutant reads
 * it to drop exactly the marks the old code set only after the reply. */
export const lostReplyIds = new Set<BatchId>();

const NESTED = `${"[[".repeat(MAX_LINK_NESTING + 1)}x${"]]".repeat(MAX_LINK_NESTING + 1)}`;
const QUIESCE_ROUNDS = 60;
const OWNER = clientIdOf("queue-tab");

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

interface Read {
  onStable: () => void;
  resolve: () => void;
  reject: (error: unknown) => void;
  stable: boolean;
}

interface InFlight {
  batchId: BatchId;
  copy: "durable" | "lane";
  /** Posted by the recovery's leased flush. */
  leased: boolean;
  resolve: (ack: OpsAck) => void;
  reject: (error: unknown) => void;
}

/** Runs one example; returns what the model found wrong, empty when nothing. */
export async function runQueueExample(
  cmds: readonly QueueCmd[], tally: (key: string) => void,
  transcript: string[] = [],
): Promise<string[]> {
  // Off while quiescing, so the rates count what the commands reached.
  let counting = true;
  const count = (key: string): void => { if (counting) tally(key); };
  const model = initialModel();
  const first = cmds[0]?.t === "past" ? cmds[0] : null;
  const unusable = first?.unusable === true;
  model.dead = unusable;
  lostReplyIds.clear();
  const rows: PendingBatch[] = [];
  let nextRow = 1;
  const fifo: { run: () => void; die: () => void }[] = [];
  /** A call of this page load has been told that there is no replica. */
  let toldNoReplica = false;
  /** The drain's nextBatch calls that wait for the worker, each by what ends
   * the wait. */
  const reading = new Set<() => void>();
  let recoveryHold = false;
  let extraHold = false;
  const gateHeld = (): boolean => !model.dead && (recoveryHold || extraHold);
  const pump = (): void => {
    while (!gateHeld() && fifo.length > 0) {
      const call = fifo.shift()!;
      if (model.dead) call.die();
      else call.run();
    }
  };
  const work = <T>(fn: () => T, onDeath?: () => void,
                   onSent?: (reject: (error: unknown) => void) => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      onSent?.(reject);
      fifo.push({
        run: () => {
          try { resolve(fn()); } catch (error: unknown) { reject(error); }
        },
        die: () => {
          onDeath?.();
          toldNoReplica ||= unusable;
          reject(unusable ? new ReplicaUnusableError("no storage for a replica")
            : new RpcLifecycleError("worker-error", "replica worker failed"));
        },
      });
      pump();
    });
  const timedOut = (method: string): RpcLifecycleError =>
    new RpcLifecycleError("timeout", `replica RPC ${method} timed out`);
  /** The page gives up on a call that the worker still runs. Every queue call
   * has the same time limit, so it has given up on a read sent earlier too:
   * one answered after this would tell of a queue from before the call. */
  const loseReply = (method: string, answer: Promise<unknown>): Promise<never> => {
    answer.catch(() => undefined);
    if (reading.size > 0) count("lost reply: the drain's read has timed out before it");
    for (const giveUp of [...reading]) giveUp();
    return Promise.reject(timedOut(method));
  };
  const live = (): number => rows.filter((r) => !r.poisoned).length;
  /** Edits made while the gate was held: reach only. */
  const heldEdits = new Set<number>();
  // Lane entries not yet answered, by enqueue position: reach only.
  const laneWaiting = new Set<BatchId>();
  let lastHanded: BatchId | null = null;
  let repairFailed = false;
  /** Bad batches whose drawn mark fault has fired: only the first mark. */
  const markFaulted = new Set<BatchId>();
  /** A mark failed and neither Retry nor Discard has answered it: the
   * failed mark's banner, which offers both. */
  let markFailed = false;
  let repairRunning = false;
  /** The batch the leased flush is delivering, while deliverLeased runs. */
  let leasing: BatchId | null = null;
  /** This recovery's acked leased rows, and whether its flush failed. */
  const leaseAcked = new Set<BatchId>();
  let flushFailed = false;
  /** The running leased flush discarded a rejected lane entry ahead. */
  let laneAheadRejected = false;
  /** Startup, which runs beside the commands, still holds the barrier. */
  let startingUp = false;
  /** This page load's edits that have not been sent to the replica. */
  const unsentEdits = new Set<number>();
  /** Batches acked since the last window, which only a recovery's snapshot
   * stands for here: the replica does not store them again. */
  const ackedRows = new Set<BatchId>();
  /** The lane entry each row was stored behind, as the queue named it. */
  const follows = new Map<BatchId, BatchId>();
  /** What is wrong with what the queue has named so. */
  const misnamed: string[] = [];
  const nextRowId = (): PendingBatch["id"] => pendingRowIdOf(nextRow++);

  const handOut = (): PendingBatch | null => {
    const row = rows.find((r) => !r.poisoned) ?? null;
    lastHanded = row?.batch_id ?? null;
    if (row !== null && model.batches.get(row.batch_id)!.persist === "lostReply" &&
        [...laneWaiting].some((b) =>
          model.batches.get(b)!.idx < model.batches.get(row.batch_id)!.idx)) {
      count("lost reply: its row handed out behind a waiting lane entry");
    }
    if (row === null) return null;
    noteRead(model, row.batch_id);
    return { ...row };
  };

  const replica: Replica = {
    ...memReplica(),
    enqueue: (ops, batchId, ahead) => {
      const info = model.batches.get(batchId)!;
      model.sends += 1;
      info.sent = model.sends;
      unsentEdits.delete(info.idx);
      if (model.inLane.size > 0) model.followed.add(info.idx);
      if (ahead !== undefined) {
        count("behind: a batch names a lane entry");
        const last = [...model.inLane].at(-1);
        if (last !== undefined && model.noCopy.has(last)) {
          count("behind: a batch passes over a lane entry with no copy");
        }
      }
      misnamed.push(...behindProblems(model, batchId, ahead,
                                      new Set([...copies(), ...past.copies()])));
      const lost = info.persist === "lostReply" && info.refusal === "none";
      if (lost && gateHeld()) count("lost reply: the row persists after the timeout");
      if (lost && [...laneWaiting].some((b) => model.batches.get(b)!.idx < info.idx)) {
        count("lost reply: an earlier lane entry is waiting");
      }
      const stored = work(() => {
        if (heldEdits.delete(info.idx)) count("unload: a held batch leaves the gate");
        if (info.refusal === "replicaRejected") {
          noteSafe(model, info.idx, true);
          throw new ReplicaError("unsupported title", { rejected: true });
        }
        if (info.persist === "writeFails") throw new Error("SQLITE_IOERR: disk I/O error");
        rows.push({ id: nextRowId(), batch_id: batchId, ops, poisoned: false });
        if (ahead !== undefined) follows.set(batchId, ahead);
        // A lost reply's lane copy may have been answered first.
        if (!lost || model.tabOnly.has(info.idx)) noteSafe(model, info.idx, !lost);
        return { pending: live(), batchId };
      }, () => {
        heldEdits.delete(info.idx);
        // Nothing refused it here, so it goes to the server, which does.
        if (info.refusal === "replicaRejected") {
          info.refusal = "none";
          info.bad = true;
        }
      });
      if (!lost) return stored;
      return loseReply("enqueue", stored);
    },
    putBack: (batches) => {
      const call = past.calling(batches);
      const stored = work(() => {
        if (call?.fate === "writeFails") {
          call.failed();
          throw new Error("SQLITE_FULL: database or disk is full");
        }
        call?.stored();
        const before = new Map(rows.map((r) => [r.batch_id, r.id]));
        putBackInto(rows, batches, follows, ackedRows, nextRowId);
        if (inFlight.some((p) => rows.some((r) => r.batch_id === p.batchId &&
            before.get(r.batch_id) !== r.id))) {
          count("put back: the row being posted gets a new id");
        }
        return { pending: live() };
      }, () => {
        if (unusable) call?.unusable();
        else call?.failed();
      });
      if (call?.fate !== "lostReply" || model.dead) return stored;
      return loseReply("putBack", stored);
    },
    pendingBatches: () => work(() => rows.map((r) => ({ ...r }))),
    nextBatch: () => {
      let giveUp!: () => void;
      return work(() => reading.delete(giveUp) ? handOut() : null,
        () => { reading.delete(giveUp); },
        (reject) => {
          giveUp = () => {
            reading.delete(giveUp);
            reject(timedOut("nextBatch"));
          };
          reading.add(giveUp);
        });
    },
    deleteBatch: (id, batchId) => work(() => {
      const at = rows.findIndex((r) => r.id === id && r.batch_id === batchId);
      if (at !== -1) rows.splice(at, 1);
      if (at !== -1 && !model.poison.has(batchId)) ackedRows.add(batchId);
      if (model.poison.has(batchId)) {
        if (holders(model).length > 1) count("poison released, others held");
        if (model.releaseWithRepair) count("poison left to a repair released by it");
        noteRepairDelete(model, batchId);
      }
      return { pending: live() };
    }),
    markPoisoned: (id, _error, batchId) => {
      const drawn = model.batches.get(batchId)?.mark ?? "ok";
      const fault = drawn === "ok" || markFaulted.has(batchId) ? null : drawn;
      markFaulted.add(batchId);
      const where = repairRunning ? "during a repair" : "no repair running";
      return work(() => {
        if (fault === "fails") {
          count(`mark fails, ${where}`);
          throw new Error("SQLITE_BUSY: database is locked");
        }
        if (fault === "unmatched") {
          count(`mark finds no row, ${where}`);
          const at = rows.findIndex((r) => r.id === id && r.batch_id === batchId);
          if (at !== -1) rows.splice(at, 1);
        }
        const row = rows.find((r) => r.id === id && r.batch_id === batchId);
        if (row) row.poisoned = true;
        else noteNoRow(model, batchId);
        return { pending: live(), matched: row !== undefined };
      });
    },
    pendingCount: () => work(live),
    poisonedBatches: () => {
      // Startup's last call before it lets the barrier go.
      const answered = (): void => {
        if (startingUp) model.startup = false;
        startingUp = false;
      };
      return work(() => {
        answered();
        return rows.filter((r) => r.poisoned).map((r) => ({
          id: r.id, batch_id: r.batch_id, ops: r.ops, status: 400, message: "bad batch",
        }));
      }, answered);
    },
  };

  /** Answered oldest first. Only a leased POST may overlap another. */
  const inFlight: InFlight[] = [];
  const post = (body: OpBatch): Promise<OpsAck> => {
    const leased = leasing !== null;
    // A leased POST is the leased row or a lane entry ahead of it, whatever
    // row the drain last read.
    const copy = (leased ? body.batch_id === leasing : body.batch_id === lastHanded)
      ? "durable" : "lane";
    if (!leased) lastHanded = null;
    if (!leased && inFlight.some((p) => !p.leased)) {
      model.violations.push(`two POSTs at once: ${body.batch_id}`);
    }
    if (leased && inFlight.length > 0) count("leased POST beside another");
    if (leased && body.batch_id === leasing && laneAheadRejected) {
      count("leased batch posted after a rejected lane entry");
    }
    if (!leased && copy === "durable") {
      const read = model.readAt.get(body.batch_id)!;
      if ([...model.batches.values()].some((b) => (b.past?.queuedAt ?? 0) > read)) {
        count("put back: between the drain's read and its POST");
      }
    }
    notePost(model, body.batch_id, copy, leased);
    return new Promise<OpsAck>((resolve, reject) => {
      inFlight.push({ batchId: body.batch_id, copy, leased, resolve, reject });
    });
  };

  const env = fakeUnstoredEnv();
  const copies = (): Set<BatchId> => new Set([...model.batches.keys()]
    .filter((id) => env.storage.getItem(entryKey(OWNER, id)) !== null));

  const pending: { minted: BatchInfo[] } = { minted: [] };
  const store = createUnstoredStore(env.tab(OWNER));
  const queue = createOpQueue(replica, {
    post,
    unstored: store,
    poisonStore: { read: () => [], write: () => undefined },
    newBatchId: () => {
      const info = pending.minted.shift()!;
      const id = batchIdOf(`q-${info.idx}`);
      model.batches.set(id, info);
      if (info.persist === "lostReply" && info.refusal === "none") lostReplyIds.add(id);
      return id;
    },
  });
  let unsent = 0;
  let laneTold = { lost: 0, kept: 0 };
  queue.onUnsentInMemory((lost, kept) => {
    unsent = lost + kept;
    laneTold = { lost, kept };
  });
  // As useUnloadGuard hears it: asked only when the queue says it changed.
  let asks = queue.atRisk();
  queue.onAtRisk(() => { asks = queue.atRisk(); });
  // As the session's banner hears it.
  let heard = heldBy(queue.holds);
  queue.onBarrier(() => { heard = heldBy(queue.holds); });

  const rebases: { resolve: () => void; reject: (e: unknown) => void }[] = [];
  const runtime = createClientRuntime({
    queue, replica,
    replicaSync: {
      start: async () => true,
      rebaseAuthoritative: () => new Promise<void>((resolve, reject) => {
        rebases.push({ resolve, reject });
      }),
      noteUnavailable: () => undefined,
    },
    onSyncEvent: (e) => {
      if (e.type === "repair-started") repairRunning = true;
      if (e.type === "repair-succeeded" || e.type === "repair-failed") repairRunning = false;
    },
  });
  queue.onPoisonMarkFailed(() => { markFailed = true; });
  // The queue's report that a marking round matched nothing.
  queue.onPoisonMarkUnmatched(() => {
    count(repairRunning ? "unmatched round during a repair" : "unmatched round, no repair");
    notePoisonRelease(model, repairRunning);
  });
  const reads: Read[] = [];
  const outline = createOutlineRepair({
    repairSessions: (onStable) => new Promise<void>((resolve, reject) => {
      reads.push({ onStable, resolve, reject, stable: false });
    }),
    onEvent: () => undefined,
    resume: () => queue.resume("lane"),
    isMounted: () => true,
  });
  queue.onDesync((desync) => {
    count(desync.lane ? "desync: lane rejection" : "desync: local refusal");
    void outline.run(desync.error, desync);
  });

  const outcomes: { info: BatchInfo; id: BatchId | null;
                    outcome: DeliveryOutcome | null }[] = [];
  /** The outcome to come of a ticket for `id`, which another load made. */
  const heardBy = (id: BatchId, ticket: WriteTicket): (typeof outcomes)[number] => {
    const entry = { info: model.batches.get(id)!, id, outcome: null as DeliveryOutcome | null };
    void ticket.delivered.then((o) => { entry.outcome = o; });
    return entry;
  };
  let online = true;
  let edits = 0;
  let ended = false;
  const past = await createPast({
    env, owner: OWNER, store, model, rows, nextRowId, count,
    posting: () => inFlight.map((p) => p.batchId),
    onTicket: (id, ticket) => { outcomes.push(heardBy(id, ticket)); },
    live: () => !ended, toldNoReplica: () => toldNoReplica,
  }, first?.loads ?? [], unusable);
  const flow = past.flowFor(queue, () => Promise.resolve());

  /** Stored batches already counted beside the lane: reach only. */
  const besideLane = new Set<BatchId>();
  /** What is wrong now of the batches that wait, and of their copies. */
  const waitProblems = (): string[] => {
    const now = copies();
    const stored = new Set(rows.map((r) => r.batch_id));
    for (const id of stored) {
      const info = model.batches.get(id)!;
      if (info.past || model.inLane.size === 0 || besideLane.has(id)) continue;
      besideLane.add(id);
      const has = now.has(id);
      if (!followsLane(model, info)) {
        if (!model.followed.has(info.idx) && !model.inLane.has(info.idx) && !has) {
          count("copy: a batch stored before the lane filled has none");
        }
      } else if (model.inLane.has(info.idx)) {
        if (has) count("copy: a lost reply behind the lane has one, its row stored");
      } else {
        count(has ? "copy: a stored batch keeps its own behind the lane"
          : "unload: a stored batch with no copy behind the lane");
      }
    }
    return [...unloadProblems(model, asks, stored), ...waitingProblems(model, queue.waiting()),
            ...copyProblems(model, now, stored), ...laneProblems(model, laneTold),
            ...misnamed,
            ...pastProblems()];
  };
  /** What is wrong now of what other page loads kept. */
  const pastProblems = (): string[] => [
    ...keptProblems(model, past.copies()), ...lockProblems(model, past.held()),
    ...past.askedInVain().map((l) => `lock: load ${l.at}'s is asked for, with no replica`),
    ...(gateHeld() || past.startupWaits() || unsentEdits.size === 0 ? []
      : [`typing: edit ${[...unsentEdits].join(", ")} waits to be stored`]),
  ];

  const released = (owner: Owner): void => {
    if (holders(model).some((o) => o !== owner)) count(`${owner} released, others held`);
  };

  /** Runs one command; false when its precondition does not hold. */
  const step = (c: QueueCmd): boolean => {
    switch (c.t) {
      case "edit": {
        edits += 1;
        const info: BatchInfo = {
          idx: edits, persist: c.persist, refusal: c.refusal, bad: c.bad, mark: c.mark,
          full: c.full,
        };
        const uid = uidOf(`tuid-q${edits}`);
        const ops: BlockOp[] = c.refusal === "overLimit"
          ? [{ op: "update_text", uid, text: NESTED }]
          : [{ op: "delete", uid }];
        if (c.refusal !== "overLimit") {
          pending.minted.push(info);
          model.tabOnly.add(edits);
          unsentEdits.add(edits);
          if (past.startupWaits()) count("put back: an edit waits for startup's claims");
          if (c.full) model.noCopy.add(edits);
          if (gateHeld()) {
            heldEdits.add(edits);
            count("unload: an edit waits for the replica");
            if (c.full) count("unload: an edit with no copy waits for the replica");
          }
        }
        const entry = {
          info, id: c.refusal === "overLimit" ? null : batchIdOf(`q-${edits}`),
          outcome: null as DeliveryOutcome | null,
        };
        outcomes.push(entry);
        env.full = c.full;
        const ticket = queue.enqueue(ops);
        env.full = false;
        void ticket.delivered.then((o) => { entry.outcome = o; });
        void ticket.settled.then((o) => {
          if (o.status !== "failed" || info.refusal !== "none") return;
          model.inLane.add(info.idx);
          count(`copy: a lane entry has ${info.full ? "none" : "one"}`);
        });
        if (c.persist !== "ok" && c.refusal === "none") {
          void ticket.settled.then(() => {
            if (info.persist !== "ok") laneWaiting.add(batchIdOf(`q-${info.idx}`));
          });
        }
        return true;
      }
      case "respond": {
        const p = inFlight.shift();
        if (p === undefined) return false;
        const info = model.batches.get(p.batchId)!;
        if (info.bad) {
          if (!p.leased && leasing !== null) {
            count("durable rejection while a leased flush runs");
          }
          count(`${p.leased ? "leased " : ""}${p.copy} batch rejected`);
          if (p.copy === "durable") {
            model.poison.add(p.batchId);
          } else {
            if (reads.some((r) => r.stable)) {
              count("lane rejected after an outline repair's onStable");
            }
            if (p.leased) laneAheadRejected = true;
            laneWaiting.delete(p.batchId);
            model.inLane.delete(info.idx);
            noteSafe(model, info.idx, true);
            model.lane = true;
          }
          p.reject(new ApiError(400, "/api/ops", "bad batch"));
          return true;
        }
        count(`respond ${c.kind} (${p.leased ? "leased " : ""}${p.copy})`);
        if (c.kind === "netFail") {
          p.reject(new ApiError(503, "/api/ops"));
          return true;
        }
        if (passedInLane(model, p.batchId)) {
          // Most come as the example settles, when `count` is off.
          tally("order, passed over: a late put-back goes ahead of an edit in the lane");
        }
        noteApplied(model, p.batchId);
        if (p.copy === "lane") {
          laneWaiting.delete(p.batchId);
          if (c.kind === "ack") model.inLane.delete(info.idx);
          noteSafe(model, info.idx, c.kind === "ack");
        }
        if (c.kind === "ack") model.acked.add(p.batchId);
        if (c.kind === "ack") p.resolve({ ok: true, ts: 1, applied: 1, seq: seqOf(1) });
        else p.reject(new TypeError("network error"));
        return true;
      }
      case "offline":
        if (!online) return false;
        online = false;
        model.offline = true;
        queue.setOnline(false);
        return true;
      case "online":
        if (online) return false;
        online = true;
        model.offline = false;
        queue.setOnline(true);
        // reconnectFlow.begin's first step.
        void (async () => {
          await runtime.retryFailedRepair();
          await outline.retryFailed();
        })();
        return true;
      case "pauseStartup":
        if (model.startup) return false;
        model.startup = true;
        queue.pause("startup");
        return true;
      case "resumeStartup":
        if (!model.startup || startingUp) return false;
        released("startup");
        model.startup = false;
        queue.resume("startup");
        return true;
      case "recoveryStart":
        if (model.recovery || model.dead || startingUp) return false;
        if (inFlight.some((p) => p.copy === "lane")) count("recovery started over a lane POST");
        model.recovery = true;
        queue.pause("recovery");
        recoveryHold = true;
        leaseAcked.clear();
        flushFailed = false;
        return true;
      case "recoveryFlush": {
        if (!model.recovery || model.startup || leasing !== null || flushFailed) return false;
        const row = rows.find((r) => !r.poisoned && !leaseAcked.has(r.batch_id));
        if (row === undefined) return false;
        // replicaSync's preemptible flush: a poison claim abandons it.
        const beforePost = (): void => {
          if (queue.holds("poison")) throw new Error("poison preempted the flush");
        };
        try {
          beforePost();
        } catch {
          count("leased flush preempted before its batch");
          flushFailed = true;
          return true;
        }
        const idx = model.batches.get(row.batch_id)!.idx;
        const laneAhead = (): boolean =>
          [...laneWaiting].some((b) => model.batches.get(b)!.idx < idx);
        if (laneAhead()) count("leased flush with a lane entry ahead");
        leasing = row.batch_id;
        laneAheadRejected = false;
        void queue.deliverLeased({ ...row }, beforePost).then(() => {
          leaseAcked.add(row.batch_id);
        }, (error: unknown) => {
          const preempted = error instanceof Error &&
            error.message === "poison preempted the flush";
          if (!preempted) count("leased flush failed");
          else if (laneAhead()) count("leased flush preempted between lane entries");
          else count("leased flush preempted after its lane ahead");
          flushFailed = true;
        }).finally(() => { leasing = null; });
        return true;
      }
      case "recoveryEnd": {
        if (!model.recovery || leasing !== null) return false;
        if (model.lane) count("recovery ended while lane held");
        released("recovery");
        // The commit deletes the rows its flush got acks for; an abort keeps
        // every row, and so does a dead worker.
        const committed = flushFailed || model.dead ? [] : [...leaseAcked];
        if (committed.length > 0) count("recovery committed leased acks");
        for (const id of committed) {
          const at = rows.findIndex((r) => r.batch_id === id);
          if (at !== -1) rows.splice(at, 1);
        }
        if (!flushFailed) ackedRows.clear();
        recoveryHold = false;
        pump();
        model.recovery = false;
        queue.resume("recovery");
        queue.settleCommitted(committed.map((batch_id) => ({ batch_id, skipped: [] })));
        return true;
      }
      case "resetEnd": {
        // A reset is refused while poison is held, and one that a poison
        // claim meets does not commit.
        if (!model.recovery || model.dead || leasing !== null || flushFailed ||
            model.poison.size > 0) return false;
        released("recovery");
        ackedRows.clear();
        const dropped = rows.splice(0).map(({ batch_id }) => ({ batch_id }));
        for (const { batch_id: id } of dropped) {
          // Its lane copy is not stored, so no reset reaches it.
          if (model.batches.get(id)!.persist === "lostReply") continue;
          model.discarded.add(id);
          if (model.acked.has(id)) count("reset drops a row already acked");
          else if (inFlight.some((p) => p.batchId === id)) {
            count("reset drops a row still being sent");
          } else count("reset discards a stored batch");
        }
        queue.settleDiscarded(dropped);
        recoveryHold = false;
        pump();
        model.recovery = false;
        queue.resume("recovery");
        return true;
      }
      case "retryMarks":
        if (!markFailed) return false;
        markFailed = false;
        void runtime.runRetry({ kind: "retry-poison-marks", continueStartup: false });
        return true;
      case "discard":
        if (!markFailed && !repairRunning) return false;
        count(`discard${markFailed ? " of a failed mark" : ""}, ${
          repairRunning ? "during a repair" : "no repair running"}`);
        markFailed = false;
        notePoisonRelease(model, repairRunning);
        void runtime.discardPoisonIntents();
        return true;
      case "holdGate":
        if (extraHold) return false;
        extraHold = true;
        return true;
      case "releaseGate":
        if (!extraHold) return false;
        extraHold = false;
        pump();
        return true;
      case "repair": {
        const r = rebases.shift();
        if (r === undefined) return false;
        count(c.ok && !model.dead ? "poison repair succeeds" : "poison repair fails");
        repairFailed = !c.ok || model.dead;
        if (c.ok && !model.dead) r.resolve();
        else r.reject(new TypeError("snapshot fetch failed"));
        return true;
      }
      case "outlineStable": {
        const r = reads.find((x) => !x.stable);
        if (r === undefined) return false;
        if (model.lane) {
          released("lane");
          count("outline stable: lane owed");
          model.lane = false;
        } else if (model.poison.size > 0 && repairFailed) {
          count("outline stable: nothing owed, poison repair failed");
        } else {
          count("outline stable: nothing owed");
        }
        r.stable = true;
        r.onStable();
        return true;
      }
      case "outlineFails": {
        const at = reads.findIndex((x) => !x.stable);
        if (at === -1) return false;
        count("outline repair fails");
        const [r] = reads.splice(at, 1);
        r.reject(new TypeError("fetch failed"));
        return true;
      }
      case "outlineDone": {
        const at = reads.findIndex((x) => x.stable);
        if (at === -1) return false;
        const [r] = reads.splice(at, 1);
        r.resolve();
        return true;
      }
      case "workerDies": {
        if (model.dead || startingUp) return false;
        const blocker = holders(model).length > 0 ? "an owner holds"
          : model.offline ? "offline" : null;
        if (reading.size > 0 && blocker !== null && unsent > 0) {
          count(`worker dies under the drain's read, the lane waiting: ${blocker}`);
        }
        model.dead = true;
        // Whatever was handed out has been posted by now, or never will be.
        lastHanded = null;
        pump();
        return true;
      }
      case "retryTimer":
        if (past.startupWaits()) count("put back: startup stops waiting");
        past.limitPassed();
        vi.advanceTimersByTime(10_000);
        return true;
      case "past":
        return true;
      case "slowLocks":
        return past.slowLocks();
      case "answerLocks":
        return past.answerLocks();
      case "tabEdit":
        return past.tabEdit(c.tab, c.kind, c.bad);
      case "tabDies":
        return past.tabDies(c.tab, c.fate);
      case "dismiss":
        return past.dismiss();
      case "drain":
        void queue.drain();
        return true;
    }
  };

  const findings: string[] = [];
  try {
    if (first === null) {
      await runtime.startup();
    } else {
      env.slow = first.slow;
      const putBack = flow.begin();
      model.startup = true;
      startingUp = true;
      // As the session's startup reads the queue, once the text is back.
      const readQueue = async (): Promise<void> => {
        for (const { ticket, ops } of await queue.adoptLeftovers()) {
          const left = rows.find((r) => JSON.stringify(r.ops) === JSON.stringify(ops));
          if (left === undefined) model.violations.push("put back: told of a row not there");
          else outcomes.push(heardBy(left.batch_id, ticket));
        }
      };
      if (putBack === null) void readQueue();
      void runtime.startup(putBack === null ? undefined : async () => {
        await putBack();
        void readQueue();
      });
    }
    queue.setOnline(true);
    await settle();
    for (const c of cmds) {
      const ran = step(c);
      count(ran ? showCmd(c).replace(/\(.*/, "") : `${c.t} skipped`);
      if (ran) transcript.push(showCmd(c));
      await settle();
      for (const problem of [...claimProblems(model, queue.holds),
                             ...heardProblems(heard, queue.holds),
                             ...waitProblems(),
                             ...keepsUpProblems(model, queue.keepsUp())]) {
        if (!model.violations.includes(problem)) model.violations.push(problem);
      }
    }
    // Quiesce: every hold lets go, every request is answered as the server
    // and the network would answer it once healthy.
    counting = false;
    let quiet = false;
    for (let round = 0; round < QUIESCE_ROUNDS && !quiet; round += 1) {
      // Its answers come before the timers below pass startup's limit.
      if (step({ t: "answerLocks" })) await settle();
      if (model.startup) step({ t: "resumeStartup" });
      if (model.recovery) step({ t: "recoveryEnd" });
      if (extraHold) step({ t: "releaseGate" });
      if (!online) step({ t: "online" });
      if (inFlight.length > 0) step({ t: "respond", kind: "ack" });
      step({ t: "retryMarks" });
      if (rebases.length > 0) step({ t: "repair", ok: true });
      if (!step({ t: "outlineStable" })) step({ t: "outlineDone" });
      void runtime.retryFailedRepair().then(() => outline.retryFailed());
      vi.advanceTimersByTime(10_000);
      void queue.drain();
      await settle();
      // With the worker dead no repair succeeds, and poison may stay held.
      quiet = model.dead
        ? inFlight.length === 0 && reads.length === 0 &&
          holders(model).every((o) => o === "poison") &&
          (unsent === 0 || model.poison.size > 0)
        : inFlight.length === 0 && rebases.length === 0 && reads.length === 0 &&
          rows.length === 0 && unsent === 0 && holders(model).length === 0 &&
          outcomes.every((o) => o.outcome !== null || o.info.refusal === "overLimit");
      quiet &&= holders(model).length > 0 || past.unclaimed().length === 0;
    }
    if (!quiet) {
      findings.push(`not quiescent after ${QUIESCE_ROUNDS} rounds: ` +
        `in flight ${inFlight.map((p) => p.batchId).join(" ") || "none"}, ` +
        `rebases ${rebases.length}, reads ${reads.length}, rows ${rows.length}, ` +
        `lane ${unsent}, held by the model ${holders(model).join(", ") || "none"}`);
      findings.push(...past.unclaimed().map((l) => `put back: load ${l.at} never is`));
    }
    const next = await past.notTakenNext();
    if (next.left > 0) tally("the next page load is given what was left");
    findings.push(...next.missed
      .map((l) => `lock: the next page load is not given what load ${l.at} kept`));
    findings.push(...releaseProblems(model, queue.holds));
    findings.push(...waitProblems());
    findings.push(...deliveryProblems(model, new Set(rows.map((r) => r.batch_id))));
    for (const { info, id, outcome } of outcomes) {
      if (outcome === null) continue;
      const problem = ticketProblem(model, id, info,
        outcome.status === "delivered" ? "delivered"
          : outcome.error instanceof WriteDiscardedError ? "discarded" : "failed");
      if (problem !== null) findings.push(problem);
    }
  } finally {
    ended = true;
    flow.dispose();
    queue.dispose();
    runtime.dispose();
  }
  await settle();
  for (const load of past.held()) {
    findings.push(`lock: the lock of load ${load.at} is held past the end`);
  }
  return [...model.violations, ...findings];
}
