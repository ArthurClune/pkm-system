// pattern: Functional Core
// The "conflict noise" invariant. A hashed update_text whose base no longer
// matches the block keeps the text it overwrote in a copy on the daily note
// (a `conflict` outcome of `ops_core.plan_op`). That is the server's answer
// to two devices editing one block concurrently; a device's own edit chain
// must never meet it, whatever renames, deletes and faults ran in between. So
// every such copy must be of a block whose text at least two clients wrote.
// Each copy is judged by the edit that left it, since a block's copies of one
// day share a header and a batch may edit a block twice. Other copies (a
// missing block's edit, a diverged delete, a stuck move) are not about
// concurrent edits and are exempt.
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
// edit missed. A stale edit follows the recorded rename or page
// delete only while that record lasts (contracts/write-path.md
// § Conflicts); past the retention it meets the ordinary conflict path.
// CrossMidnight can move the clock that far while an edit is on its way.
//
// Nor is one that a device's own edits leave where the server cannot tell a
// link the device takes out from one typed since (ownCopies.ts).
import type { BatchId, BlockUid, CanonicalTitle, ClientId } from "../../api/brands";
import { extractRefs } from "../../grammar/refs";
import { type BlockWrite, blockWrites, ownCopies } from "./ownCopies";
import { pageEvents, RECORD_RETENTION_MS } from "./pageEvents";
import type { AppliedRecord, CopyRecord, DeleteRecord, RenameRecord } from "./serverControl";

export interface ConflictNoiseRun {
  /** applied_batches in commit order, each with the clock it ran at. */
  applied: readonly AppliedRecord[];
  /** Client name -> the request bodies its transport committed, by batch. */
  committedBy: ReadonlyMap<string, ReadonlyMap<BatchId, string>>;
  /** Batches sent from a client's in-memory lane after a failed local write. */
  lane: ReadonlySet<BatchId>;
  /** Every copy the server kept, in commit order. */
  copies: readonly CopyRecord[];
  /** Every page rename and delete, each in commit order. */
  renames: readonly RenameRecord[];
  deletes: readonly DeleteRecord[];
}

/** A text an applied batch wrote in a block, by a create or an update_text. */
interface TextWrite extends BlockWrite { client: string }

/** Each block's text writes, in commit order. */
export function textWrites(run: Pick<ConflictNoiseRun, "applied" | "committedBy">):
    Map<BlockUid, TextWrite[]> {
  const writes = new Map<BlockUid, TextWrite[]>();
  for (const { batch_id } of run.applied) {
    for (const [client, committed] of run.committedBy) {
      for (const { uid, write } of blockWrites(batch_id, committed.get(batch_id) ?? "{}")) {
        writes.set(uid, [...writes.get(uid) ?? [], { ...write, client }]);
      }
    }
  }
  return writes;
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

/** Whether `edit` is its client's first durable write of the block after a
 * lane batch of that client wrote it: the one conflict a lane causes. */
function laneCaused(writes: readonly TextWrite[], lane: ReadonlySet<BatchId>,
                    edit: TextWrite): boolean {
  const before = writes.slice(0, writes.indexOf(edit)).filter((w) => w.client === edit.client);
  const last = before.at(-1);
  return !lane.has(edit.batch) && last !== undefined && lane.has(last.batch);
}

/** Whether the server may have forgotten, by the time `edit` applied, a
 * rename or page delete that rewrote its block: one that touched something a
 * text sent for the block names, with a later rename or delete run past the
 * retention, both ahead of the edit. The pruning must also be that long
 * after the text the edit is based on first landed. A record that replays
 * from a text is no older than that, and a text sent again gets no new
 * record, so its first landing counts. */
function rewriteExpired(run: ConflictNoiseRun, writes: readonly TextWrite[],
                        edit: TextWrite): boolean {
  const at = new Map(run.applied.map((r, i) => [r.batch_id, i]));
  const landed = at.get(edit.batch) ?? -1;
  const ahead = (e: RenameRecord | DeleteRecord): boolean =>
    e.after_batch_id === null || (at.get(e.after_batch_id) ?? landed) < landed;
  const sent = writes.slice(0, writes.indexOf(edit)).map(({ text, batch }) =>
    ({ text, ms: run.applied[at.get(batch) ?? landed].applied_at }));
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

type Excuse = "two editors" | "lane" | "expired" | "own edits";

interface Judged {
  copy: CopyRecord;
  /** Who wrote the block's text. */
  who: string[];
  /** Why the copy is no noise, null where it is. */
  excuse: Excuse | null;
  /** Its batch writes the block's text more than once. */
  rewritten: boolean;
}

/** Each copy the run kept of a text that an edit overwrote. */
export function judgedCopies(run: ConflictNoiseRun): Judged[] {
  const writes = textWrites(run);
  return run.copies.filter((copy) => copy.why === "overwritten").map((copy) => {
    const all = writes.get(copy.block) ?? [];
    const who = [...new Set(all.map((w) => w.client))].sort();
    const edit = all.find((w) => w.batch === copy.batch_id && w.op === copy.op);
    const excuse = who.length >= 2 ? "two editors"
      : edit === undefined ? null
        : laneCaused(all, run.lane, edit) ? "lane"
          : rewriteExpired(run, all, edit) ? "expired"
            : ownCopies(all, pageEvents(run.renames, run.deletes), run.applied).has(edit)
              ? "own edits" : null;
    const rewritten = all.filter((w) => w.batch === copy.batch_id).length > 1;
    return { copy, who, excuse, rewritten };
  });
}

/** How many such copies nothing but `excuse` allows, for the tally. */
export const excusedBy = (run: ConflictNoiseRun, excuse: Excuse): number =>
  judgedCopies(run).filter((c) => c.excuse === excuse).length;

/** One finding per copy of an overwritten text in a block that fewer than two
 * clients wrote, unless a lane write of its client caused it, the rewrite its
 * edit missed had expired, or the contract has the client's own edits leave
 * it. */
export function conflictNoise(run: ConflictNoiseRun): string[] {
  return judgedCopies(run).filter((c) => c.excuse === null).map(({ copy: c, who }) =>
    `op ${c.op} of ${c.batch_id} overwrote ${c.block} as a conflict` +
    ` (copy ${c.uid}, under ${c.new_header ? "a new" : "an older"} header),` +
    ` but ${who.length === 0 ? "no client" : `only ${who[0]}`} wrote its text`);
}
