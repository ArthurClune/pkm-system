// pattern: Functional Core
// The "conflict noise" invariant. A hashed update_text whose base no longer
// matches the block lands the text it overwrote under a daily-note header
// `[[conflict]] … — overwritten by ((uid))` (a `conflict` outcome of
// `ops_core.plan_op`). That is the server's
// answer to two devices editing one block concurrently; a device's own edit
// chain must never meet it, whatever renames, deletes and faults ran in
// between. So every such header must be about a block whose text at least
// two clients wrote. Other headers (a missing block's edit, a diverged
// delete, a stuck move) are not about concurrent edits and are exempt.
//
// One single-client conflict is allowed: the one a lane write causes. When
// a client's local write fails (writeFails), the in-memory lane sends the
// ops as they were made, without the base_text_hash the replica stamps, and
// the replica never applies them. So the client's next durable write of
// that block is hashed against the text before the lane write and lands a
// conflict; opQueue's drain names that conflict as the lane's guard against
// a durable row overwriting the lane's newer text. A worker death does the
// same from the other side: the drain then sends only the lane, so a dead
// worker's writes and a lost reply's lane copy land ahead of the durable
// rows the death left, which the next life sends hashed against older text
// (conflictLane). Only that write is excused: its ack and echo bring the
// server's text back to the replica, so a later conflict on the block by
// the same client is noise again.
//
// A conflict is also allowed once the server has forgotten the rewrite the
// edit missed. A stale edit replays through the recorded rename or page
// delete only while that record lasts (contracts/write-path.md
// § Conflicts); past the retention it meets the ordinary conflict path.
// CrossMidnight can move the clock that far while an edit is on its way.
//
// Nor is one that a device's own edits leave where the server cannot tell a
// link the device takes out from one typed since (ownCopies.ts).
import type { BatchId, BlockUid, CanonicalTitle, ClientId, Sha256Hex } from "../../api/brands";
import { extractRefs } from "../../grammar/refs";
import { clientIdOf, shaOf, uidOf } from "../../test-helpers";
import { type BlockWrite, ownCopies } from "./ownCopies";
import { pageEvents, RECORD_RETENTION_MS } from "./pageEvents";
import type { ConflictRecord, DeleteRecord, RenameRecord } from "./serverControl";
import { record } from "./wire";

const OVERWRITTEN = / — overwritten by \(\(([^()\s]+)\)\)$/;

/** The block an overwritten-by header is about, or null for any
 * other header. */
export function overwrittenTarget(header: string): BlockUid | null {
  const target = OVERWRITTEN.exec(header)?.[1];
  return target === undefined ? null : uidOf(target);
}

export interface ConflictNoiseRun {
  /** applied_batches in commit order, each with the clock it ran at. */
  applied: readonly { batch_id: BatchId; applied_at: number }[];
  /** Client name -> the request bodies its transport committed, by batch. */
  committedBy: ReadonlyMap<string, ReadonlyMap<BatchId, string>>;
  /** Batches sent from a client's in-memory lane after a failed local write. */
  lane: ReadonlySet<BatchId>;
  /** Every conflict header the run wrote, in commit order. */
  conflicts: readonly ConflictRecord[];
  /** Every page rename and delete, each in commit order. */
  renames: readonly RenameRecord[];
  deletes: readonly DeleteRecord[];
}

/** One applied batch's text writes: its client, the page load that sent it,
 * its seen_seq and, for each uid it created or update_text'ed, the texts it
 * sent, each with the hash of the text it was made on. */
interface TextWrite {
  batch: BatchId;
  client: string;
  load: ClientId;
  seen?: number;
  texts: Map<BlockUid, { text: string; base?: Sha256Hex }[]>;
}

function textWrites(run: Pick<ConflictNoiseRun, "applied" | "committedBy">): TextWrite[] {
  return run.applied.flatMap(({ batch_id }) => [...run.committedBy].flatMap(([client, committed]) => {
    const body = committed.get(batch_id);
    if (body === undefined) return [];
    const parsed = record(JSON.parse(body), "committed body");
    const ops: unknown[] = Array.isArray(parsed.ops) ? parsed.ops : [];
    const texts: TextWrite["texts"] = new Map();
    for (const raw of ops) {
      const op = record(raw, "committed op");
      if ((op.op !== "create" && op.op !== "update_text") || typeof op.uid !== "string" ||
          typeof op.text !== "string") continue;
      const uid = uidOf(op.uid);
      texts.set(uid, [...texts.get(uid) ?? [], {
        text: op.text,
        ...(typeof op.base_text_hash === "string" ? { base: shaOf(op.base_text_hash) } : {}) }]);
    }
    return [{ batch: batch_id, client, load: clientIdOf(String(parsed.client_id)), texts,
              ...(typeof parsed.seen_seq === "number" ? { seen: parsed.seen_seq } : {}) }];
  }));
}

/** Per block uid, the clients whose applied batches wrote its text (a
 * create or an update_text of it). */
export function textEditors(run: Pick<ConflictNoiseRun, "applied" | "committedBy">):
    Map<BlockUid, Set<string>> {
  const editors = new Map<BlockUid, Set<string>>();
  for (const w of textWrites(run)) {
    for (const uid of w.texts.keys()) editors.set(uid, (editors.get(uid) ?? new Set()).add(w.client));
  }
  return editors;
}

/** What conflictLane reads of a client. */
export interface LaneClient {
  name: string;
  /** Sent from memory after a failed local write or a dead worker's. */
  laneBatches: readonly BatchId[];
  /** A lane copy and a durable row each, under one batch id. */
  lostReplyBatches: readonly BatchId[];
  /** The page load that made a batch. */
  madeIn(id: BatchId): ClientId | undefined;
  /** The page loads whose worker died, with what was not yet committed. */
  workerDeaths: readonly { load: ClientId; undelivered: ReadonlySet<BatchId> }[];
}

/** Whether a worker death put lane batch `later` ahead of the row of `earlier`
 * (contracts/sync-recovery.md § A local write fails). The lane goes with its
 * page, so a batch is in it only in the page load that made it. After a reload
 * it is a row like any other: stored though its reply was lost, or put back. */
export const overtookAtDeath = (
  c: Pick<LaneClient, "laneBatches" | "lostReplyBatches" | "madeIn" | "workerDeaths">,
  earlier: BatchId, later: BatchId,
): boolean => c.workerDeaths.some(({ load, undelivered }) => {
  const inLane = (id: BatchId): boolean =>
    c.madeIn(id) === load && (c.laneBatches.includes(id) || c.lostReplyBatches.includes(id));
  return undelivered.has(earlier) && !inLane(earlier) && inLane(later);
});

/** The batches the lane exemption covers: every client's lane batches, and
 * each lost reply whose lane copy landed ahead of an earlier batch of its
 * client that a worker death left undelivered. Once a death latches, the
 * drain sends only the lane and the durable rows wait for the next life
 * (contracts/sync-recovery.md § A local write fails), so that copy
 * overtook them unhashed, as a lane batch does. A lost reply whose durable
 * row went out in order is no lane write. `enqueued` is each client's
 * batches in enqueue order. */
export function conflictLane(clients: readonly LaneClient[],
                             applied: readonly { batch_id: BatchId }[],
                             enqueued: ReadonlyMap<string, readonly BatchId[]>): Set<BatchId> {
  const at = new Map(applied.map((r, i) => [r.batch_id, i]));
  return new Set(clients.flatMap((c) => {
    const ids = enqueued.get(c.name) ?? [];
    const overtook = (lost: BatchId): boolean => {
      const landedAt = at.get(lost);
      const rank = ids.indexOf(lost);
      return landedAt !== undefined && rank >= 0 && ids.slice(0, rank).some((id) =>
        overtookAtDeath(c, id, lost) && (at.get(id) ?? -1) > landedAt);
    };
    return [...c.laneBatches, ...c.lostReplyBatches.filter(overtook)];
  }));
}

/** Whether `batch` is its client's first durable write of `uid` after a
 * lane batch of that client wrote it: the one conflict a lane causes. */
function laneCaused(writes: readonly TextWrite[], lane: ReadonlySet<BatchId>,
                    batch: BatchId, uid: BlockUid): boolean {
  const client = writes.find((w) => w.batch === batch)?.client;
  let afterLane = false;
  for (const w of writes) {
    if (w.client !== client || !w.texts.has(uid)) continue;
    if (lane.has(w.batch)) {
      afterLane = true;
      continue;
    }
    if (w.batch === batch) return afterLane;
    afterLane = false;
  }
  return false;
}

/** Whether the server may have forgotten, by the time `batch` applied, a
 * rename or page delete that rewrote `uid`: one that touched something a
 * text sent for the block names, with a later rename or delete run past the
 * retention, both ahead of `batch`. The pruning must also be that long
 * after the text the edit is based on first landed. A record that replays
 * from a text is no older than that, and a text sent again gets no new
 * record, so its first landing counts. */
function rewriteExpired(run: ConflictNoiseRun, writes: readonly TextWrite[],
                        batch: BatchId, uid: BlockUid): boolean {
  const at = new Map(run.applied.map((r, i) => [r.batch_id, i]));
  const landed = at.get(batch) ?? -1;
  const ahead = (e: RenameRecord | DeleteRecord): boolean =>
    e.after_batch_id === null || (at.get(e.after_batch_id) ?? landed) < landed;
  const sent = writes.flatMap((w) => {
    const row = at.get(w.batch) ?? landed;
    return row < landed ? (w.texts.get(uid) ?? [])
      .map(({ text }) => ({ text, ms: run.applied[row].applied_at })) : [];
  });
  const base = sent.at(-1)?.text;
  const basedAt = sent.find((s) => s.text === base)?.ms ?? Infinity;
  const refs = sent.map((s) => extractRefs(s.text));
  const linked = (title: CanonicalTitle): boolean =>
    refs.some((r) => r.refs.some((ref) => ref.title === title));
  const rewrites = [
    ...run.renames.filter((r) => linked(r.old_title)),
    ...run.deletes.filter((d) => linked(d.title) ||
      refs.some((r) => r.block_refs.some((ref) => d.uids.includes(ref)))),
  ];
  const pruners = [...run.renames, ...run.deletes]
    .filter((p) => ahead(p) && p.at > basedAt + RECORD_RETENTION_MS);
  return rewrites.some((r) => pruners.some((p) =>
    p.ord > r.ord && p.at > r.at + RECORD_RETENTION_MS));
}

/** Whether the contract has the server keep a copy where `batch` edits
 * `uid`, a block that only one device writes. */
function ownEditsCopy(run: ConflictNoiseRun, writes: readonly TextWrite[],
                      batch: BatchId, uid: BlockUid): boolean {
  const mine = writes.flatMap(({ texts, ...w }): BlockWrite[] =>
    (texts.get(uid) ?? []).map((sent) => ({ ...w, ...sent })));
  return ownCopies(mine, pageEvents(run.renames, run.deletes), run.applied).has(batch);
}

type Excuse = "two editors" | "lane" | "expired" | "own edits";

/** Each overwritten header of the run, the block it is about, who wrote that
 * block's text, and why it is no noise, null where it is. */
function judged(run: ConflictNoiseRun):
    { conflict: ConflictRecord; target: BlockUid; who: string[]; excuse: Excuse | null }[] {
  const writes = textWrites(run);
  const editors = textEditors(run);
  return run.conflicts.flatMap((conflict) => {
    const target = overwrittenTarget(conflict.text);
    if (target === null) return [];
    const who = [...(editors.get(target) ?? [])].sort();
    const batch = conflict.batch_id;
    const excuse = who.length >= 2 ? "two editors"
      : batch === null ? null
        : laneCaused(writes, run.lane, batch, target) ? "lane"
          : rewriteExpired(run, writes, batch, target) ? "expired"
            : ownEditsCopy(run, writes, batch, target) ? "own edits" : null;
    return [{ conflict, target, who, excuse }];
  });
}

/** How many overwritten headers of the run nothing but `excuse` allows, for
 * the tally. */
export const excusedBy = (run: ConflictNoiseRun, excuse: Excuse): number =>
  judged(run).filter((c) => c.excuse === excuse).length;

/** One finding per overwritten header about a block fewer than two clients
 * wrote, unless a lane write of its client caused it, the rewrite its edit
 * missed had expired, or the contract has the client's own edits leave it. */
export function conflictNoise(run: ConflictNoiseRun): string[] {
  return judged(run).filter((c) => c.excuse === null).map(({ conflict: c, target, who }) =>
    `${c.batch_id ?? "an unrecorded batch"} overwrote ${target} as a conflict` +
    ` (header ${c.header_uid}),` +
    ` but ${who.length === 0 ? "no client" : `only ${who[0]}`} wrote its text`);
}
