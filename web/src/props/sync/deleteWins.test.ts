import { describe, expect, test } from "vitest";
import type { BatchId, SyncSeq } from "../../api/brands";
import { BEYOND_ANY_SEQ, deleteWins, type DeleteWinsRun, lentNamers, openAged,
         replaySeenSeq, staleNamers, withSeenSeq } from "./deleteWins";
import { journalMarks } from "./pageEvents";
import type { AppliedRecord, DeleteRecord, RenameRecord } from "./serverControl";
import { sha256Hex } from "../../replica/sha256";
import { batchIdOf, canonicalTitleOf, pageIdOf, seqOf, uidOf } from "../../test-helpers";

const DAY = 24 * 60 * 60 * 1000;

describe("replaySeenSeq", () => {
  // Faulted deletes at seqs 20 and 30; the replay made them at 18 and 27.
  const faulted = [20, 30];
  const replayed = [18, 27];

  test("before every delete maps to 0", () => {
    expect(replaySeenSeq(19, faulted, replayed, 40)).toBe(0);
  });

  test("maps to the replay's seq of the last delete it had passed", () => {
    expect(replaySeenSeq(20, faulted, replayed, 40)).toBe(18);
    expect(replaySeenSeq(29, faulted, replayed, 40)).toBe(18);
    expect(replaySeenSeq(30, faulted, replayed, 40)).toBe(27);
    expect(replaySeenSeq(40, faulted, replayed, 40)).toBe(27);
  });

  test("no deletes maps everything in the journal to 0", () => {
    expect(replaySeenSeq(12, [], [], 40)).toBe(0);
  });

  test("beyond the faulted journal maps beyond the replay's", () => {
    expect(replaySeenSeq(41, faulted, replayed, 40)).toBe(BEYOND_ANY_SEQ);
  });

  test("a mark out of order stops it, so a wrong seq is never passed over", () => {
    expect(replaySeenSeq(40, [20, 1030, 30], [18, 27, 28], 40)).toBe(18);
  });

  test("a later batch that begins at the same head need not be made yet", () => {
    // The batch at the first 30 wrote no row, so the next began at 30 too.
    expect(replaySeenSeq(30, [20, 30, 30], [18, 27], 40)).toBe(27);
  });

  test("null when the replay has not made a delete the batch had passed", () => {
    expect(replaySeenSeq(30, faulted, [18], 40)).toBeNull();
  });
});

describe("withSeenSeq", () => {
  test("a body without seen_seq is returned as it is", () => {
    const body = '{"client_id":"c","batch_id":"b","ops":[]}';
    expect(withSeenSeq(body, () => 99)).toBe(body);
  });

  test("rewrites seen_seq and keeps the rest", () => {
    const out = withSeenSeq('{"client_id":"c","batch_id":"b","ops":[],"seen_seq":20}',
                            (seen) => seen - 2);
    expect(JSON.parse(out ?? "")).toEqual(
      { client_id: "c", batch_id: "b", ops: [], seen_seq: 18 });
  });

  test("null when the mapping has none", () => {
    expect(withSeenSeq('{"ops":[],"seen_seq":20}', () => null)).toBeNull();
  });
});

const id = (s: string): BatchId => batchIdOf(s);

const at = (batch: string, head: number): AppliedRecord =>
  ({ batch_id: id(batch), applied_at: 1000, head: seqOf(head) });

const body = (ops: unknown[], seen?: number): string =>
  JSON.stringify({ client_id: "c", batch_id: "x", ops,
                   ...(seen === undefined ? {} : { seen_seq: seen }) });

const createOn = (titleText: string, text = "plain"): unknown =>
  ({ op: "create", uid: "pt_A_1", page_title: titleText, parent_uid: null, order_idx: 0, text });

const del = (over: Partial<DeleteRecord> = {}): DeleteRecord => ({
  title: canonicalTitleOf("Second"), seq: seqOf(20), after_batch_id: id("b1"), at: 1000, ord: 1,
  uids: [uidOf("pt_sec_1")], ...over,
});

const rename = (over: Partial<RenameRecord> = {}): RenameRecord => ({
  old_title: canonicalTitleOf("Third"), new_title: canonicalTitleOf("Second"), seq: seqOf(25),
  after_batch_id: id("b2"), at: 1000, ord: 2,
  ...over,
});

type Pages = [number, string][];
const snap = (pages: Pages, blocks: [string, number][] = []): DeleteWinsRun["snapshot"] => ({
  pages: pages.map(([pid, titleText]) => (
    { id: pageIdOf(pid), title: canonicalTitleOf(titleText) })),
  blocks: blocks.map(([tag, pid]) => ({ uid: uidOf(tag), page_id: pageIdOf(pid) })),
});

/** b1 lands, Second is deleted after it at seq 20, then b2 (whose body is
 * given) lands; Second exists at quiescence unless `pages` says otherwise. */
const run = (b2: string, over: Partial<DeleteWinsRun> = {}): DeleteWinsRun => ({
  applied: [at("b1", 5), at("b2", 30)],
  committed: new Map([[id("b1"), body([])], [id("b2"), b2]]),
  renames: [],
  deletes: [del()],
  snapshot: snap([[1, "Proptest"], [2, "Second"]]),
  ...over,
});

describe("journalMarks", () => {
  /** b1, a rename, b2, b3, a rename and b4, as one device's edits and
   * another's made them, with each row's seq `less` that. */
  const marks = (less: number): number[] => {
    const at = (n: number): SyncSeq => seqOf(n - less);
    return journalMarks(
      [["b1", 21], ["b2", 25], ["b3", 27], ["b4", 30]].map(([batch, head]) =>
        ({ batch_id: id(String(batch)), head: at(Number(head)) })),
      [rename({ seq: at(30), ord: 2, after_batch_id: id("b3") })],
      [del({ seq: at(24), ord: 1, after_batch_id: id("b1") })]);
  };
  const [faulted, replayed] = [marks(0), marks(10)];

  test("a batch's head comes before the events that followed it", () => {
    expect(faulted).toEqual([21, 24, 25, 27, 30, 30]);
  });

  test("events before the first batch, or none, come first", () => {
    expect(journalMarks([{ batch_id: id("b1"), head: seqOf(9) }],
                        [rename({ seq: seqOf(7), after_batch_id: null })], []))
      .toEqual([7, 9]);
    expect(journalMarks([], [rename({ seq: seqOf(7), after_batch_id: null })], []))
      .toEqual([7]);
  });

  test("a seen_seq keeps its side of each batch and each event", () => {
    const passed = (seen: number, seqs: readonly number[]): boolean[] =>
      seqs.map((at) => at <= seen);
    for (let seen = 0; seen <= 34; seen += 1) {
      const inReplay = replaySeenSeq(seen, faulted, replayed, 34);
      expect(passed(inReplay ?? NaN, replayed)).toEqual(passed(seen, faulted));
    }
  });

  test("one that had seen b2 write is not sent as if it had not", () => {
    // Else b4, which writes again the text b2 left, reads as older than b2,
    // and b2's device conflicts with it.
    expect(replaySeenSeq(27, faulted, replayed, 34)).toBe(17);
  });
});

describe("deleteWins", () => {
  test("holds when the deleted page stays gone", () => {
    expect(deleteWins(run(body([createOn("Second")], 10),
                          { snapshot: snap([[1, "Proptest"]]) }))).toEqual([]);
  });

  test("a block the deleted page held, alive anywhere, is a finding", () => {
    const findings = deleteWins(run(body([]), {
      snapshot: snap([[1, "Proptest"]], [["pt_sec_1", 1]]) }));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/pt_sec_1 .*Second.*Proptest/);
  });

  test("a stale top-level create re-creating the page is a finding", () => {
    const findings = deleteWins(run(body([createOn("Second")], 10)));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/Second .*exists.*b2/s);
  });

  test("a stale link re-creating the page is a finding", () => {
    const ops = [{ op: "update_text", uid: "pt_seed_1", text: "left [[Second]]" },
                 { op: "create", uid: "pt_A_2", page_title: "Proptest", parent_uid: null,
                   order_idx: 5, text: "right [[Second]]" }];
    expect(deleteWins(run(body(ops, 19)))).toHaveLength(1);
  });

  test("a stale tag re-creating the page is a finding", () => {
    const ops = [{ op: "update_text", uid: "pt_seed_1", text: "#Second" }];
    expect(deleteWins(run(body(ops, 19)))).toHaveLength(1);
  });

  test("a stale leading attribute re-creating the page is a finding", () => {
    const ops = [{ op: "update_text", uid: "pt_seed_1", text: "Second:: note" }];
    expect(deleteWins(run(body(ops, 19)))).toHaveLength(1);
    expect(staleNamers(run(body(ops, 19)))).toEqual([id("b2")]);
  });

  test("a fenced attribute names nothing", () => {
    const ops = [{ op: "update_text", uid: "pt_seed_1", text: "`Second`:: note" }];
    expect(staleNamers(run(body(ops, 19)))).toEqual([]);
  });

  test("a leading attribute from a fresh batch justifies the page", () => {
    const ops = [{ op: "update_text", uid: "pt_seed_1", text: "Second:: note" }];
    expect(deleteWins(run(body(ops, 20)))).toEqual([]);
  });

  test("nothing naming the page after the delete is a finding", () => {
    expect(deleteWins(run(body([])))).toHaveLength(1);
  });

  test("a batch before the delete does not justify the page", () => {
    const r = run(body([]), {
      committed: new Map([[id("b1"), body([createOn("Second")])], [id("b2"), body([])]]) });
    expect(deleteWins(r)).toHaveLength(1);
  });

  test("a batch that had seen the delete may re-create the page", () => {
    expect(deleteWins(run(body([createOn("Second")], 20)))).toEqual([]);
    expect(deleteWins(run(body([{ op: "update_text", uid: "pt_seed_1",
                                  text: "[[Second]]" }], 25)))).toEqual([]);
  });

  test("a batch without seen_seq may re-create the page", () => {
    expect(deleteWins(run(body([createOn("Second")])))).toEqual([]);
  });

  test("a top-level move naming the page from a fresh batch justifies it", () => {
    const move = { op: "move", uid: "pt_seed_1", parent_uid: null, order_idx: 0,
                   page_title: "Second" };
    expect(deleteWins(run(body([move], 20)))).toEqual([]);
  });

  test("a later rename onto the title justifies it", () => {
    expect(deleteWins(run(body([]), { renames: [rename()] }))).toEqual([]);
  });

  test("a rename onto the title before the delete does not", () => {
    expect(deleteWins(run(body([]), { renames: [rename({ ord: 0, after_batch_id: null })] })))
      .toHaveLength(1);
  });

  test("only the title's last delete counts", () => {
    // Deleted after b1, re-created by b2 (fresh), deleted again after b2:
    // b2 no longer justifies a page that exists at quiescence.
    const r = run(body([createOn("Second")], 20), {
      deletes: [del(), del({ seq: seqOf(30), after_batch_id: id("b2"), ord: 2, uids: [] })] });
    expect(deleteWins(r)).toHaveLength(1);
  });

  test("a stale batch may re-create the page once a later delete may have pruned its row", () => {
    const r = run(body([createOn("Second")], 10), {
      deletes: [del(), del({ title: canonicalTitleOf("Third"), seq: seqOf(22), after_batch_id: id("b1"), ord: 2,
                             at: 1000 + 31 * DAY, uids: [] })] });
    expect(deleteWins(r)).toEqual([]);
  });

  test("a batch clock past the retention window prunes nothing, so the delete is still checked", () => {
    const r = run(body([createOn("Second")], 10), {
      applied: [at("b1", 5), { ...at("b2", 30), applied_at: 1000 + 31 * DAY }] });
    expect(deleteWins(r)).toHaveLength(1);
  });

  test("a rename clock past the retention window prunes nothing either", () => {
    const r = run(body([createOn("Second")], 10), {
      renames: [rename({ old_title: canonicalTitleOf("Fourth"),
                         new_title: canonicalTitleOf("Fifth"), at: 1000 + 31 * DAY,
                         after_batch_id: id("b1") })] });
    expect(deleteWins(r)).toHaveLength(1);
  });

  describe("a title lent to the page deleted", () => {
    // Third is renamed to Second at 15 and deleted under that name at 20. b2
    // names Second.
    const lent = (seen: number, over: Partial<DeleteWinsRun> = {}): DeleteWinsRun =>
      run(body([createOn("Second")], seen), {
        renames: [rename({ seq: seqOf(15), ord: 1, after_batch_id: null })],
        deletes: [del({ ord: 2 })], ...over });
    const earlier = (named: string): DeleteRecord =>
      del({ title: canonicalTitleOf(named), seq: seqOf(12), ord: 0, after_batch_id: null });

    test("a batch that had seen neither may make the page", () => {
      expect(deleteWins(lent(10))).toEqual([]);
      expect(lentNamers(lent(10))).toEqual([id("b2")]);
    });

    test("one that had seen the rename may not", () => {
      expect(deleteWins(lent(15))).toHaveLength(1);
      expect(lentNamers(lent(15))).toEqual([]);
    });

    test("one from before an earlier delete of the title may not", () => {
      const r = lent(10, { deletes: [earlier("Second"), del({ ord: 2 })] });
      expect(deleteWins(r)).toHaveLength(1);
      expect(lentNamers(r)).toEqual([]);
    });

    test("an earlier delete of another title is no matter", () => {
      expect(deleteWins(lent(10, { deletes: [earlier("Fourth"), del({ ord: 2 })] })))
        .toEqual([]);
    });

    test("one from before a page of the title was renamed away may not", () => {
      const away = rename({ old_title: canonicalTitleOf("Second"),
                            new_title: canonicalTitleOf("Fourth"),
                            seq: seqOf(12), ord: 0, after_batch_id: null });
      expect(deleteWins(lent(10, { renames: [away, ...lent(10).renames] }))).toHaveLength(1);
    });

    test("a rename the server has forgotten lends nothing", () => {
      const later = rename({ old_title: canonicalTitleOf("Fourth"),
                             new_title: canonicalTitleOf("Fifth"),
                             seq: seqOf(22), ord: 3, after_batch_id: id("b1"),
                             at: 1000 + 31 * DAY });
      expect(deleteWins(lent(10, { renames: [...lent(10).renames, later] }))).toHaveLength(1);
    });

    test("an earlier delete the server has forgotten hides no rename", () => {
      const long = 1000 + 31 * DAY;
      const r = lent(10, {
        renames: [rename({ seq: seqOf(15), ord: 1, after_batch_id: null, at: long })],
        deletes: [earlier("Second"), del({ ord: 2, at: long })] });
      expect(deleteWins(r)).toEqual([]);
    });
  });

  describe("an edit hashed on an older text", () => {
    // b1 links Second, which is deleted at 20. Third takes its title at 25
    // and is deleted at 30. b2's device had synced at 22.
    const text = "[[Second]] a";
    const link = (over: object = {}): string => body(
      [{ op: "update_text", uid: "pt_seed_1", text: "[[Second]] b",
         base_text_hash: sha256Hex(text), ...over }], 22);
    const r = (b2: string, blocks: [string, number][] = [["pt_seed_1", 1]],
               first = text, later: DeleteRecord[] = []): DeleteWinsRun => run(b2, {
      committed: new Map([
        [id("b1"), body([{ op: "update_text", uid: "pt_seed_1", text: first }], 5)],
        [id("b2"), b2]]),
      renames: [rename({ after_batch_id: id("b1") })],
      deletes: [del(), del({ seq: seqOf(30), ord: 3, uids: [] }), ...later],
      snapshot: snap([[1, "Proptest"], [2, "Second"]], blocks) });

    test("is as old as that text, not as its sync", () => {
      expect(deleteWins(r(link()))).toHaveLength(1);
      expect(lentNamers(r(link()))).toEqual([]);
    });

    test("one with no hash is as old as its sync", () => {
      expect(deleteWins(r(link({ base_text_hash: undefined })))).toEqual([]);
      expect(lentNamers(r(link({ base_text_hash: undefined })))).toEqual([id("b2")]);
    });

    test("so is one of a block that a page deleted later took with it", () => {
      const gone = (after: string, uid = uidOf("pt_seed_1")): DeleteRecord => del({
        title: canonicalTitleOf("Gamma"), seq: seqOf(40), ord: 4, after_batch_id: id(after),
        uids: [uid] });
      expect(deleteWins(r(link(), [], text, [gone("b2")]))).toHaveLength(1);
      // gone by then, its text was parked
      expect(deleteWins(r(link(), [], text, [gone("b1")]))).toEqual([]);
      expect(deleteWins(r(link(), [], text, [gone("b2", uidOf("pt_seed_2"))]))).toEqual([]);
    });

    test("one of a block gone some other way may have been parked, as of its sync", () => {
      expect(deleteWins(r(link(), []))).toEqual([]);
    });

    test("or of a block whose text a deleted block's went into", () => {
      const ref = `${text} ((pt_sec_1))`;
      const after = r(link({ base_text_hash: sha256Hex(ref) }), undefined, ref);
      expect(deleteWins(after)).toEqual([]);
      expect(openAged(after)).toEqual([id("b2")]);
      // the ((ref)) comes with the edit itself
      const own = r(link({ text: "[[Second]] b ((pt_sec_1))" }));
      expect(deleteWins(own)).toEqual([]);
      expect(openAged(own)).toEqual([id("b2")]);
    });

    test("but not by a ((ref)) written after it", () => {
      const later = r(body([
        { op: "update_text", uid: "pt_seed_1", text: "[[Second]] b",
          base_text_hash: sha256Hex(text) },
        { op: "update_text", uid: "pt_seed_1", text: "((pt_sec_1))",
          base_text_hash: sha256Hex("[[Second]] b") }], 22));
      expect(deleteWins(later)).toHaveLength(1);
      expect(openAged(later)).toEqual([]);
    });
  });

  describe("a title that a link of another one is followed to", () => {
    // Second becomes Fourth at 15, which is deleted at 20.
    const moved = (b2: string, over: Partial<DeleteWinsRun> = {}): DeleteWinsRun => run(b2, {
      renames: [rename({ old_title: canonicalTitleOf("Second"),
                         new_title: canonicalTitleOf("Fourth"), seq: seqOf(15), ord: 0,
                         after_batch_id: id("b1") })],
      deletes: [del({ title: canonicalTitleOf("Fourth") })],
      snapshot: snap([[1, "Proptest"], [2, "Fourth"]], [["pt_seed_1", 1]]), ...over });

    test("is no reason for the page while the delete counts", () => {
      expect(deleteWins(moved(body([createOn("Second")], 10)))).toHaveLength(1);
    });

    // A delete 31 days on, which makes the server forget Fourth's.
    const forgotten = [
      del({ title: canonicalTitleOf("Fourth") }),
      del({ title: canonicalTitleOf("Third"), seq: seqOf(22), ord: 2, at: 1000 + 31 * DAY,
            uids: [] })];

    test("but is once a later delete has made the server forget it", () => {
      expect(deleteWins(moved(body([createOn("Second")], 10), { deletes: forgotten })))
        .toEqual([]);
    });

    test("or where an edit with no seen_seq reaches the rename alone", () => {
      const text = "[[Second]] a";
      const b2 = (named: string): string => body([
        { op: "update_text", uid: "pt_seed_1", text: named, base_text_hash: sha256Hex(text) }]);
      const turns = (named: string): DeleteWinsRun => moved(b2(named), {
        // b3 types over the link, between the rename and the delete
        applied: [at("b1", 1), at("b3", 16), at("b2", 20)],
        committed: new Map([
          [id("b1"), body([{ op: "update_text", uid: "pt_seed_1", text }], 1)],
          [id("b3"), body([{ op: "update_text", uid: "pt_seed_1", text: "z",
                             base_text_hash: sha256Hex("[[Fourth]] a") }], 16)],
          [id("b2"), b2(named)]]),
        deletes: [del({ title: canonicalTitleOf("Fourth"), after_batch_id: id("b3") })] });
      expect(deleteWins(turns("[[Second]] b"))).toEqual([]);
      expect(deleteWins(turns("[[Third]] b"))).toHaveLength(1);
      // no matter that the block is gone by the end
      const gone = (named: string): DeleteWinsRun =>
        ({ ...turns(named), snapshot: snap([[1, "Proptest"], [2, "Fourth"]]) });
      expect(deleteWins(gone("[[Second]] b"))).toEqual([]);
      expect(deleteWins(gone("[[Third]] b"))).toHaveLength(1);
    });

    test("but not where an edit with no hash had synced since the rename", () => {
      const b2 = body([{ op: "update_text", uid: "pt_seed_1", text: "[[Second]] b" }], 16);
      expect(deleteWins(moved(b2, { deletes: forgotten }))).toHaveLength(1);
    });

    test("nor by an age that neither its block nor its sync gives it", () => {
      const b2 = body([{ op: "update_text", uid: "pt_seed_1", text: "[[Second]] b",
                         base_text_hash: sha256Hex("elsewhere") }]);
      expect(deleteWins(moved(b2, { snapshot: snap([[1, "Proptest"], [2, "Fourth"]]) })))
        .toHaveLength(1);
    });
  });

  test("reports every violation", () => {
    const r = run(body([createOn("Second"), createOn("Third")], 10), {
      deletes: [del(), del({ title: canonicalTitleOf("Third"), seq: seqOf(22), ord: 2, uids: [uidOf("pt_A_9")] })],
      snapshot: snap([[1, "Proptest"], [2, "Second"], [3, "Third"]], [["pt_A_9", 3]]),
    });
    expect(deleteWins(r)).toHaveLength(3);
  });
});

describe("staleNamers", () => {
  test("the batches after a delete that name its title while stale for it", () => {
    expect(staleNamers(run(body([createOn("Second")], 10)))).toEqual([id("b2")]);
    expect(staleNamers(run(body([createOn("Second")], 20)))).toEqual([]);
    expect(staleNamers(run(body([createOn("Third")], 10)))).toEqual([]);
    expect(staleNamers(run(body([createOn("Second")])))).toEqual([]);
  });
});
