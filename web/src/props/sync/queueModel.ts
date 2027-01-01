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
//                         leaves it to the running repair's end otherwise. Of
//                         several, one whose mark finds no row has nothing to
//                         repair, and the rest hold it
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
//   copy      (contracts/sync-recovery.md § The copy on the device)
//             after every command settles, a batch the storage had room for
//             has its copy while it is only in this tab or in the lane, and
//             once stored while an earlier lane entry is unanswered. It has
//             none once it is refused or answered, or stored with the lane
//             empty then or now, and one the storage had no room for never
//             has any
//   lane      the banners are told how many lane entries have a copy, and
//             how many have none
//   behind    (contracts/sync-recovery.md § Putting it back) a batch sent to
//             the replica names the last lane entry that has a copy, and
//             none that has no copy
//
// What earlier page loads kept (contracts/sync-recovery.md § Putting it
// back). A load is dead at the start, or a tab that dies later; each edit of
// it has a copy, a row in the replica, or both, and the server may have the
// first few already.
//   order     what one call puts back is applied in the order it was made,
//             drafts last, with the rows of the same loads. All of it goes
//             before this page load's edits when its lock was free in time, and
//             before the edits that follow the call when it came late. A late
//             one goes behind the edits made before the call, unless a row
//             is known to come after it. Beside an edit whose write failed,
//             which waits in the lane, either order will do, and is counted:
//             a row stored with no lane entry named ahead of it goes ahead of
//             the lane (§ The in-memory fallback lane). So will either order
//             for a row that the drain had read before the call, which it then
//             posts
//   delivery  once quiescent, a row or a batch put back is applied unless the
//             server refuses it. A draft that a batch took in, one with
//             nothing to send, one whose title is refused, and whatever was
//             not put back are not
//   kept      a copy stays as it was while its page load lives, while its
//             claim waits, and for good when the put-back fails or is not
//             this page load's to make (no usable replica here, one there).
//             It goes once its batch is stored, or answered from the lane; a
//             refused draft's goes when the notice is dismissed
//   lock      this page holds a dead load's lock only while something of it
//             is still waiting, in the lane or in a notice, and none once it
//             ends. Once it knows that it has no replica it neither holds nor
//             waits for the lock of a load that had one and kept something.
//             The next page load that has one is given what this one left,
//             while this one lives
//   put back  each call holds what the claims hold: every batch and unnamed
//             draft, in the order above, of dead loads alone, each with its
//             ops, a draft's being the edit its flush would have made, and
//             the position it was made at. No claim is left with no call but
//             one that this page load knows it has no replica for, and each
//             of the rest comes to a call
//   hold      no late put-back is sent while startup, poison or a recovery
//             holds the barrier
//   typing    with the replica's gate open, no edit waits to be sent to it
//             but for startup's claims, and for those two seconds at most
import type { BatchId } from "../../api/brands";

export type Owner = "startup" | "poison" | "recovery" | "lane";

export type Persist = "ok" | "writeFails" | "lostReply";
export type Refusal = "none" | "overLimit" | "replicaRejected";
/** How a bad batch's first durable mark goes: as usual, failing, or
 * finding its row already gone. */
export type Mark = "ok" | "fails" | "unmatched";

/** How a call that puts batches back goes: as an enqueue does. */
export type Fate = Persist;

/** What an entry an earlier page load kept holds: a batch, a draft that a
 * kept batch took in, a draft of its own, one whose title is refused, or one
 * with nothing to send. */
export type PastKind = "batch" | "taken" | "draft" | "refused" | "nothing";

/** "waiting": its tab lives, or its lock or its turn has not come. "left":
 * put back never, its copies as they were. */
export type LoadState = "waiting" | "stored" | "lane" | "left";

/** An earlier page load. */
export interface PastLoad {
  /** The order the loads were made in. */
  at: number;
  /** It had a usable replica. */
  replica: boolean;
  fate: Fate;
  dead: boolean;
  /** Dead at the start, its lock's answer in time for startup. */
  inTime: boolean;
  state: LoadState;
}

/** What is known of a batch or draft that an earlier page load made. */
export interface PastInfo {
  load: PastLoad;
  kind: PastKind;
  /** It left a copy. */
  copied: boolean;
  /** Its row was in the replica at the start. */
  row: boolean;
  /** The server applied it before the start, the ack lost. */
  applied: boolean;
  /** When it was in this page load's queue, on the model's clock; null while
   * it is not. */
  queuedAt: number | null;
  /** It was put back late, not applied by then, with no row and none known to
   * come after it. */
  behindEarlier: boolean;
  /** Its copy's notice was dismissed. */
  dismissed: boolean;
}

export interface BatchInfo {
  /** Position in enqueue order. An earlier page load's are below 0, in the
   * order they were made. */
  idx: number;
  /** Its place among the calls to the replica, once it was in one. */
  sent?: number;
  past?: PastInfo;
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
  /** Ticks once for each row the drain reads, each POST and each batch put
   * back. */
  clock: number;
  /** Calls so far that store an edit in the replica or put batches back. */
  sends: number;
  /** When the drain last read each stored batch, to post it. */
  readAt: Map<BatchId, number>;
  /** When each batch was last posted; for the drain's stored rows, read. */
  postedAt: Map<BatchId, number>;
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
    batches: new Map(), applied: [], clock: 0, sends: 0, readAt: new Map(), postedAt: new Map(),
    acked: new Set(), discarded: new Set(), violations: [],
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
  m.clock += 1;
  const read = leased || copy !== "durable" ? undefined : m.readAt.get(batchId);
  m.postedAt.set(batchId, read ?? m.clock);
}

/** The drain reads `batchId`'s row, and posts it unless something holds the
 * queue by then. */
export function noteRead(m: QueueModel, batchId: BatchId): void {
  m.clock += 1;
  m.readAt.set(batchId, m.clock);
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

/** `batchId`'s mark found no row. Alone, it waits for its round's end
 * (notePoisonRelease). */
export function noteNoRow(m: QueueModel, batchId: BatchId): void {
  if (m.poison.size > 1) m.poison.delete(batchId);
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

/** Where a batch goes among those one call puts back. */
const placeOf = ({ idx, past }: BatchInfo): [number, number, number] =>
  [past?.kind === "draft" ? 1 : 0, past?.load.at ?? 0, idx];

/** `infos` in the order one call puts them back. */
export function inPlace(infos: readonly BatchInfo[]): BatchInfo[] {
  return [...infos].sort((a, b) => {
    const [x, y] = [placeOf(a), placeOf(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  });
}

const sentFirst = (a: BatchInfo, b: BatchInfo): boolean =>
  a.sent !== undefined && b.sent !== undefined && a.sent < b.sent;

/** An edit the replica did not store goes from the lane. */
const waitsInLane = (info: BatchInfo): boolean => info.persist === "writeFails";

/** Whether `batchId`, now applied, was passed as it waited in the lane by a
 * late put-back made after it. */
export function passedInLane(m: QueueModel, batchId: BatchId): boolean {
  const info = m.batches.get(batchId);
  return info !== undefined && !info.past && waitsInLane(info) &&
    !m.applied.includes(batchId) && m.applied.some((id) => {
      const late = m.batches.get(id);
      return late?.past?.behindEarlier === true && sentFirst(info, late);
    });
}

/** Whether the server must apply `a` before `b`, both being in the queue. */
export function goesBefore(a: BatchInfo, b: BatchInfo): boolean {
  if (a.past && b.past) {
    const together = a.past.load === b.past.load
      || (a.sent !== undefined && a.sent === b.sent);
    return together && inPlace([a, b])[0] === a;
  }
  if (b.past) return b.past.behindEarlier && !waitsInLane(a) && sentFirst(a, b);
  if (!a.past) return a.idx < b.idx;
  return a.past.row || a.past.load.inTime
    || sentFirst(a, b);
}

/** The server applies `batchId` (first time or replay). */
export function noteApplied(m: QueueModel, batchId: BatchId): void {
  if (m.applied.includes(batchId)) return;
  const info = m.batches.get(batchId);
  if (info === undefined) {
    m.violations.push(`order: unknown batch ${batchId} applied`);
    return;
  }
  const later = m.applied.filter((id) => {
    const b = m.batches.get(id);
    return b !== undefined && !b.past?.applied && goesBefore(info, b)
      && (m.postedAt.get(id) ?? 0) > (info.past?.queuedAt ?? 0);
  });
  if (later.length > 0) {
    m.violations.push(`order: ${batchId} applied after later ${later.join(", ")}`);
  }
  m.applied.push(batchId);
}

/** Whether the server accepts this batch when posted. */
export function accepted(info: BatchInfo): boolean {
  if (info.past && (info.past.applied || !toSend(info))) return info.past.applied;
  return !info.bad && info.refusal === "none";
}

/** Whether what an earlier page load made holds anything to send. */
export function toSend({ past }: BatchInfo): boolean {
  return past?.kind === "batch" || past?.kind === "draft";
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
  return [...m.batches].filter(([, info]) => !info.past).flatMap(([id, info]) => {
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

/** After a command settles: which copies of earlier page loads are there. */
export function keptProblems(m: QueueModel, copies: ReadonlySet<BatchId>): string[] {
  return [...m.batches].flatMap(([id, { idx, past }]) => {
    if (!past?.copied) return [];
    const { state } = past.load;
    const untouched = state === "waiting" || state === "left";
    const want = untouched || (past.kind === "refused" ? !past.dismissed
      : state === "lane" && m.inLane.has(idx));
    if (want === copies.has(id)) return [];
    return [`kept: ${past.kind} ${id} of a load ${state} ${want ? "is gone" : "is still there"}`];
  });
}

/** After a command settles: the loads whose lock this page holds. */
export function lockProblems(m: QueueModel, held: ReadonlySet<PastLoad>): string[] {
  const inUse = new Set([...m.batches.values()].flatMap(({ idx, past }) =>
    past && (past.load.state === "waiting" || m.inLane.has(idx)
      || (past.kind === "refused" && past.load.state !== "left" && !past.dismissed))
      ? [past.load] : []));
  return [...held].filter((load) => !inUse.has(load))
    .map((load) => `lock: the lock of load ${load.at} is held, ${load.state}`);
}

/** Whether only a page load with a replica may put back what `load` kept. */
export const needsReplica = (load: PastLoad): boolean => load.replica;

/** As the batch `id` is sent to the replica, `ahead` said to be before it. An
 * entry that the lane took or lost this moment may be named or not. */
export function behindProblems(m: QueueModel, id: BatchId, ahead: BatchId | undefined,
                               copies: ReadonlySet<BatchId>): string[] {
  if (ahead !== undefined && !copies.has(ahead)) {
    return [`behind: ${id} is said to follow ${ahead}, which has no copy`];
  }
  const at = new Map([...m.batches].map(([batch, info]) => [info.idx, batch]));
  const last = [...m.inLane].map((idx) => at.get(idx)!).filter((b) => copies.has(b)).at(-1);
  const known = ahead === undefined || m.inLane.has(m.batches.get(ahead)!.idx);
  return last === undefined || last === ahead || !known ? []
    : [`behind: ${id} is said to follow ${ahead ?? "nothing"}, with ${last} in the lane`];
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
    (m.poison.size > 0 || (stored.has(id) && (info.persist === "ok" || info.past !== undefined)));
  for (const [id, info] of m.batches) {
    const applied = m.applied.includes(id);
    if (info.past && info.past.queuedAt === null) {
      if (applied && !info.past.applied) problems.push(`delivery: ${id} applied, never put back`);
      continue;
    }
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
