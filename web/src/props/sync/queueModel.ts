// pattern: Functional Core
// The queue property's model, from contracts/sync-recovery.md § The
// recovery barrier, § A batch the server rejects and § The in-memory
// fallback lane, never from opQueue: who holds the barrier, which batches
// the server has applied, and what each POST may be.
//   barrier   no POST starts while any owner holds the barrier, except a
//             recovery's own leased POSTs (the leased batch, and the lane
//             entries it follows, posted ahead of it), which only a poison
//             claim stops; the lane's claim does not
//             (contracts/sync-recovery.md § The recovery barrier). In the
//             app no recovery runs under startup's, which this property's
//             pauseStartup can still draw:
//               startup   between the property's pause and resume
//               recovery  between a recovery's start and end
//               poison    from a durable rejection until the repair deletes
//                         the row; a discard or a marking round that finds no
//                         row releases it at once when no repair runs, and
//                         leaves it to the running repair's end otherwise
//               lane      from a lane entry's rejection until the next
//                         outline repair turns stable
//             A rejection claims its owner whichever POST met it: the
//             drain's, or a leased flush's, the lane entries ahead of its
//             batch included (contracts/sync-recovery.md § A batch the
//             server rejects).
//   offline   no POST of the drain's starts while the socket is down
//   order     the server applies this client's batches in enqueue order,
//             lane and durable copies alike
//   delivery  once quiescent, every batch the server accepts is applied,
//             and no other batch is. Once the replica's worker has died,
//             a stored batch with no lane copy waits for a later session,
//             and so does the lane while a rejected batch, which only the
//             worker can repair, still holds poison
//   discard   a reset drops the stored batches. One that the server never
//             applied is not delivered, and its ticket says that it was
//             discarded; one whose ack this tab heard is delivered. One that
//             the server applied with its ack lost may go either way
//   claim     after every command settles, the queue holds every owner the
//             model holds; it may hold one longer (it releases poison after
//             the repair's delete loop, the model at the delete)
//   heard     after every command settles, whoever listens for the barrier's
//             changes last heard the owners that the queue holds now
//   release   once quiescent, the queue holds no owner; a run cut off before
//             quiescence names each owner the queue holds and the model
//             does not
//   unload    after every command settles, a reload asks first while a
//             batch with no copy on the device is only in this tab, or is
//             stored behind an unanswered lane entry, since its place goes
//             with the page. It asks nothing once each such batch is stored
//             with the lane empty, delivered or refused. A stored row whose
//             reply was lost may go either way until its lane copy is
//             answered, and one that followed the lane until the lane
//             empties. The queue keeps up when no
//             batch waits and no recovery holds the replica, and not while
//             one does or two batches wait
//   waiting   the queue says that a batch waits while one is only in this
//             tab, copy or not, with the same either-way for a lost reply
//   copy      after every command settles, a batch the storage had room for
//             has its copy while it is only in this tab or in the lane, and
//             once stored while an earlier lane entry is unanswered. It has
//             none once it is refused or answered, or stored with the lane
//             empty then or now, and one the storage had no room for never
//             has any
//   lane      the banners are told how many lane entries have a copy, and
//             how many have none
import type { BatchId } from "../../api/brands";

export type Owner = "startup" | "poison" | "recovery" | "lane";

export type Persist = "ok" | "writeFails" | "lostReply";
export type Refusal = "none" | "overLimit" | "replicaRejected";
/** How a bad batch's first durable mark goes: as usual, failing, or
 * finding its row already gone. */
export type Mark = "ok" | "fails" | "unmatched";

export interface BatchInfo {
  /** Position in enqueue order. */
  idx: number;
  persist: Persist;
  refusal: Refusal;
  /** The server rejects this batch whenever it is posted. */
  bad: boolean;
  mark: Mark;
  /** The device's storage has no room as this edit is made. */
  full: boolean;
}

export interface QueueModel {
  startup: boolean;
  recovery: boolean;
  /** Rejected durable rows whose poison claim is still open. */
  poison: Set<BatchId>;
  /** A discard or an unmatched round came while a repair ran: the claim
   * goes when that repair (or a later one) deletes its row. */
  releaseWithRepair: boolean;
  lane: boolean;
  offline: boolean;
  /** The replica's worker died: no replica call answers again. */
  dead: boolean;
  /** Edits, by enqueue position, that exist only in this tab, but for a copy
   * on the device. */
  tabOnly: Set<number>;
  /** Edits that the storage had no room to copy. */
  noCopy: Set<number>;
  /** Edits the queue holds in its lane, not answered yet. */
  inLane: Set<number>;
  /** Edits sent to the replica while the lane held an earlier one. */
  followed: Set<number>;
  /** Edits safe by now that the queue was never told are. */
  untold: Set<number>;
  batches: Map<BatchId, BatchInfo>;
  /** First applications, in server order. */
  applied: BatchId[];
  /** Batches whose ack this tab heard. */
  acked: Set<BatchId>;
  /** Batches whose stored row a reset dropped, with no lane copy to send. */
  discarded: Set<BatchId>;
  violations: string[];
}

export function initialModel(): QueueModel {
  return {
    startup: false, recovery: false, poison: new Set(), releaseWithRepair: false,
    lane: false, offline: false, dead: false, tabOnly: new Set(), untold: new Set(),
    noCopy: new Set(), inLane: new Set(), followed: new Set(),
    batches: new Map(), applied: [], acked: new Set(), discarded: new Set(), violations: [],
  };
}

export function holders(m: QueueModel): Owner[] {
  const out: Owner[] = [];
  if (m.startup) out.push("startup");
  if (m.poison.size > 0) out.push("poison");
  if (m.recovery) out.push("recovery");
  if (m.lane) out.push("lane");
  return out;
}

/** A POST is starting: the barrier must be clear, and for a POST the
 * recovery's lease makes, clear of poison. */
export function notePost(m: QueueModel, batchId: BatchId, copy: string,
                         leased = false): void {
  const held = holders(m).filter((o) => !leased || o === "poison");
  if (held.length > 0) {
    m.violations.push(`barrier: ${leased ? "leased " : ""}${copy} ${batchId}` +
                      ` posted while ${held.join(", ")} held`);
  }
  if (m.offline && !leased) {
    m.violations.push(`offline: ${copy} ${batchId} posted`);
  }
}

/** A repair deleted `batchId`'s row: that claim goes, and with it any the
 * repair was left to release. */
export function noteRepairDelete(m: QueueModel, batchId: BatchId): void {
  m.poison.delete(batchId);
  if (m.releaseWithRepair) {
    m.poison.clear();
    m.releaseWithRepair = false;
  }
}

/** A discard of the retained mark intents, or a marking round that matched
 * no row: the poison claim goes now, unless a repair runs. */
export function notePoisonRelease(m: QueueModel, repairRunning: boolean): void {
  if (repairRunning) {
    if (m.poison.size > 0) m.releaseWithRepair = true;
    return;
  }
  m.poison.clear();
  m.releaseWithRepair = false;
}

/** The server applies `batchId` (first time or replay). */
export function noteApplied(m: QueueModel, batchId: BatchId): void {
  if (m.applied.includes(batchId)) return;
  const info = m.batches.get(batchId);
  if (info === undefined) {
    m.violations.push(`order: unknown batch ${batchId} applied`);
    return;
  }
  const later = m.applied.filter((b) => (m.batches.get(b)?.idx ?? -1) > info.idx);
  if (later.length > 0) {
    m.violations.push(`order: ${batchId} applied after later ${later.join(", ")}`);
  }
  m.applied.push(batchId);
}

/** Whether the server accepts this batch when posted. */
export function accepted(info: BatchInfo): boolean {
  return !info.bad && info.refusal === "none";
}

const OWNERS: readonly Owner[] = ["startup", "poison", "recovery", "lane"];

/** After a command settles: every owner the model holds, the queue holds. */
export function claimProblems(m: QueueModel, holds: (o: Owner) => boolean): string[] {
  return holders(m).filter((o) => !holds(o))
    .map((o) => `claim: the model holds ${o}, the queue does not`);
}

/** The owners `holds` answers for, by name. */
export function heldBy(holds: (o: Owner) => boolean): string {
  return OWNERS.filter(holds).join(", ") || "none";
}

/** After a command settles: `heard` is what the queue held when it last said
 * that its holders had changed. */
export function heardProblems(heard: string, holds: (o: Owner) => boolean): string[] {
  const now = heldBy(holds);
  return now === heard ? []
    : [`heard: the queue holds ${now}, and its listener last heard ${heard}`];
}

/** Edit `idx` is stored, delivered or refused. `told`: the queue heard. */
export function noteSafe(m: QueueModel, idx: number, told: boolean): void {
  m.tabOnly.delete(idx);
  if (told) m.untold.delete(idx);
  else m.untold.add(idx);
}

/** Whether `info`'s batch, its row stored, goes behind an unanswered lane
 * entry. */
export function followsLane(m: QueueModel, info: BatchInfo): boolean {
  return m.followed.has(info.idx) && [...m.inLane].some((idx) => idx < info.idx);
}

/** Whether the queue may still take it to: it may wait for the lane to empty,
 * later entries included. */
const mayFollowLane = (m: QueueModel, info: BatchInfo): boolean =>
  m.followed.has(info.idx) && m.inLane.size > 0;

/** After a command settles: whether a reload would ask. `stored`: the
 * batches whose durable row is there. */
export function unloadProblems(m: QueueModel, asks: boolean,
                               stored: ReadonlySet<BatchId>): string[] {
  const bare = [...m.batches].filter(([, info]) => m.noCopy.has(info.idx));
  const lost = bare.filter(([id, info]) => m.tabOnly.has(info.idx) ||
    (stored.has(id) && followsLane(m, info))).map(([id]) => id);
  if (!asks && lost.length > 0) {
    return [`unload: a reload loses ${lost.join(", ")} or its place, and asks nothing`];
  }
  if (asks && lost.length === 0 && !bare.some(([id, info]) => m.untold.has(info.idx) ||
      (stored.has(id) && mayFollowLane(m, info)))) {
    return ["unload: a reload asks with nothing to lose"];
  }
  return [];
}

/** After a command settles: whether the queue says that a batch waits. */
export function waitingProblems(m: QueueModel, waiting: boolean): string[] {
  if (!waiting && m.tabOnly.size > 0) {
    return [`waiting: edit ${[...m.tabOnly].join(", ")} waits, and the queue says none does`];
  }
  if (waiting && m.tabOnly.size === 0 && m.untold.size === 0) {
    return ["waiting: the queue says a batch waits, and none does"];
  }
  return [];
}

/** After a command settles: which batches have a copy on the device.
 * `stored`: those whose durable row is there. */
export function copyProblems(m: QueueModel, copies: ReadonlySet<BatchId>,
                             stored: ReadonlySet<BatchId>): string[] {
  return [...m.batches].flatMap(([id, info]) => {
    const { idx } = info;
    const has = copies.has(id);
    if (m.noCopy.has(idx)) return has ? [`copy: ${id} has one, with the storage full`] : [];
    if (m.tabOnly.has(idx)) return has ? [] : [`copy: ${id} only in this tab, and has none`];
    if (m.inLane.has(idx)) return has ? [] : [`copy: ${id} in the lane, and has none`];
    if (stored.has(id) && followsLane(m, info)) {
      return has ? [] : [`copy: ${id} stored behind a lane entry, and has none`];
    }
    const may = stored.has(id) && mayFollowLane(m, info);
    return has && !may ? [`copy: ${id} needs none, and has one`] : [];
  });
}

/** After a command settles: what the banners were last told of the lane. */
export function laneProblems(m: QueueModel, told: { lost: number; kept: number }): string[] {
  const lost = [...m.inLane].filter((idx) => m.noCopy.has(idx)).length;
  const kept = m.inLane.size - lost;
  return told.lost === lost && told.kept === kept ? []
    : [`lane: ${lost} without a copy and ${kept} with one, told ${told.lost} and ${told.kept}`];
}

/** After a command settles: whether the queue may say it keeps up. One
 * batch at risk may go either way: that turns on how long it has waited. */
export function keepsUpProblems(m: QueueModel, keepsUp: boolean): string[] {
  if (keepsUp && m.recovery) return ["unload: keeps up while a recovery holds the replica"];
  if (keepsUp && m.tabOnly.size > 1) {
    return [`unload: keeps up with edits ${[...m.tabOnly].join(", ")} waiting`];
  }
  if (!keepsUp && !m.recovery && m.tabOnly.size === 0 && m.untold.size === 0) {
    return ["unload: does not keep up with nothing to lose"];
  }
  return [];
}

/** After quiescing: the queue holds no owner the model has let go. */
export function releaseProblems(m: QueueModel, holds: (o: Owner) => boolean): string[] {
  const model = holders(m);
  return OWNERS.filter((o) => holds(o) && !model.includes(o))
    .map((o) => `release: ${o} still held by the queue`);
}

/** Once quiescent: what was applied matches what the server accepts.
 * `stored`: the batches whose durable row is still there. */
export function deliveryProblems(m: QueueModel, stored: ReadonlySet<BatchId>): string[] {
  const problems: string[] = [];
  const later = (id: BatchId, info: BatchInfo): boolean => m.dead &&
    (m.poison.size > 0 || (stored.has(id) && info.persist === "ok"));
  for (const [id, info] of m.batches) {
    const applied = m.applied.includes(id);
    const dropped = later(id, info) || m.discarded.has(id);
    if (accepted(info) && !applied && !dropped) problems.push(`delivery: ${id} never applied`);
    if (!accepted(info) && applied) problems.push(`delivery: refused ${id} applied`);
  }
  return problems;
}

/** What a settled ticket says of its batch. */
export type Said = "delivered" | "discarded" | "failed";

/** Whether `said` is wrong of `id`, or null. A batch refused before it was
 * minted an id has none. */
export function ticketProblem(m: QueueModel, id: BatchId | null, info: BatchInfo,
                              said: Said): string | null {
  const wrong = (want: string): string =>
    `edit ${info.idx}'s ticket ${said}, want ${want}`;
  if (id !== null && m.discarded.has(id) && !m.acked.has(id)) {
    if (!m.applied.includes(id) && said === "delivered") {
      return `discard: ${wrong("discarded")}`;
    }
    // A bad batch may have been rejected before the reset, or after it.
    return said === "failed" && accepted(info) ? `discard: ${wrong("discarded")}` : null;
  }
  const want = accepted(info) ? "delivered" : "failed";
  return said === want ? null
    : `${said === "discarded" ? "discard" : "delivery"}: ${wrong(want)}`;
}
