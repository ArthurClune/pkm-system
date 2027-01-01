import { describe, expect, test } from "vitest";
import type { BatchId, ClientId } from "../../api/brands";
import { conflictLane, conflictNoise, type ConflictNoiseRun, excusedBy, type LaneClient,
         overtookAtDeath, overwrittenTarget, textEditors } from "./conflictNoise";
import type { DeleteRecord, RenameRecord } from "./serverControl";
import { sha256Hex } from "../../replica/sha256";
import { batchIdOf, canonicalTitleOf, clientIdOf, seqOf, uidOf } from "../../test-helpers";

const id = (s: string): BatchId => batchIdOf(s);

const body = (ops: unknown[]): string => JSON.stringify({ client_id: "c", batch_id: "x", ops });

const setText = (rawUid: string): unknown =>
  ({ op: "update_text", uid: rawUid, text: "t" });

describe("overwrittenTarget", () => {
  test("names the block of an overwritten-by header, whatever names its page", () => {
    expect(overwrittenTarget("[[conflict]] [[Proptest]] — overwritten by ((pt_seed_1))"))
      .toBe("pt_seed_1");
    expect(overwrittenTarget("[[conflict]] `Second` — overwritten by ((pt_A_2))")).toBe("pt_A_2");
  });

  test("null for every other header", () => {
    for (const header of [
      "[[conflict]] `Second` — edit to a block the server no longer has",
      "[[conflict]] [[Proptest]] — deleted while edited elsewhere",
      "[[conflict]] [[Proptest]] — ((pt_seed_1))",
      // a page delete inlined the ref: the log, not the snapshot, keeps it
      "[[conflict]] Proptest — overwritten by seed 1",
    ]) {
      expect(overwrittenTarget(header)).toBeNull();
    }
  });
});

const at = (batch: string, ms = 0): ConflictNoiseRun["applied"][number] =>
  ({ batch_id: id(batch), applied_at: ms, head: seqOf(0) });

const run = (over: Partial<ConflictNoiseRun> = {}): ConflictNoiseRun => ({
  applied: [at("a1"), at("b1"), at("a2")],
  committedBy: new Map([
    ["A", new Map([[id("a1"), body([setText("pt_seed_1")])],
                   [id("a2"), body([setText("pt_seed_2"),
                                    { op: "create", uid: "pt_A_1", text: "x" }])]])],
    ["B", new Map([[id("b1"), body([setText("pt_seed_1"), { op: "delete", uid: "pt_seed_2" },
                                    { op: "move", uid: "pt_A_1" }])]])],
  ]),
  conflicts: [],
  lane: new Set(),
  renames: [],
  deletes: [],
  ...over,
});

const overwritten = (tag: string, batch = "a2"): ConflictNoiseRun["conflicts"][number] => ({
  header_uid: uidOf("tuid-h1"), batch_id: id(batch),
  text: `[[conflict]] [[Proptest]] — overwritten by ((${tag}))`,
});

describe("textEditors", () => {
  test("only creates and update_texts write a block's text", () => {
    const editors = textEditors(run());
    expect([...editors.get(uidOf("pt_seed_1")) ?? []].sort()).toEqual(["A", "B"]);
    expect([...editors.get(uidOf("pt_seed_2")) ?? []]).toEqual(["A"]);
    expect([...editors.get(uidOf("pt_A_1")) ?? []]).toEqual(["A"]);
  });

  test("a batch that never applied edits nothing", () => {
    const editors = textEditors(run({ applied: [at("a1")] }));
    expect([...editors.get(uidOf("pt_seed_1")) ?? []]).toEqual(["A"]);
  });
});

describe("conflictLane", () => {
  const [FIRST, SECOND] = ["load-1", "load-2"].map(clientIdOf);
  // A enqueued a1, a2, a3; a2's enqueue reply was lost.
  const enqueued = new Map([["A", [id("a1"), id("a2"), id("a3")]]]);
  const client = (over: Partial<LaneClient> = {}): LaneClient => ({
    name: "A", laneBatches: [], lostReplyBatches: [id("a2")], madeIn: () => FIRST,
    workerDeaths: [], ...over,
  });
  const died = (load: ClientId, ...ids: string[]): Partial<LaneClient> => ({
    workerDeaths: [{ load, undelivered: new Set(ids.map(id)) }] });
  const landed = (...ids: string[]): { batch_id: BatchId }[] =>
    ids.map((s) => ({ batch_id: id(s) }));

  test("holds a lost reply whose lane copy overtook a batch a death deferred", () => {
    const c = client(died(FIRST, "a1", "a2"));
    expect([...conflictLane([c], landed("a2", "a1", "a3"), enqueued)]).toEqual([id("a2")]);
  });

  test("not one whose lane copy went with an earlier page load", () => {
    const c = client(died(SECOND, "a1", "a2"));
    expect([...conflictLane([c], landed("a2", "a1", "a3"), enqueued)]).toEqual([]);
  });

  test("holds one that overtook an earlier page load's lane batch, a row since", () => {
    const c = client({ laneBatches: [id("a1")], ...died(SECOND, "a1", "a2"),
                       madeIn: (made) => made === id("a1") ? FIRST : SECOND });
    expect([...conflictLane([c], landed("a2", "a1", "a3"), enqueued)])
      .toEqual([id("a1"), id("a2")]);
  });

  test("not a lost reply that landed in order", () => {
    const c = client(died(FIRST, "a1", "a2"));
    expect([...conflictLane([c], landed("a1", "a2", "a3"), enqueued)]).toEqual([]);
  });

  test("not a lost reply that overtook a batch no death deferred", () => {
    expect([...conflictLane([client()], landed("a2", "a1", "a3"), enqueued)]).toEqual([]);
  });

  test("not a lost reply that landed only ahead of later batches", () => {
    const c = client(died(FIRST, "a3"));
    expect([...conflictLane([c], landed("a1", "a2", "a3"), enqueued)]).toEqual([]);
  });

  test("not a lost reply ahead of a deferred batch that was itself a lane batch", () => {
    const c = client({ laneBatches: [id("a1")], ...died(FIRST, "a1") });
    expect([...conflictLane([c], landed("a2", "a1", "a3"), enqueued)]).toEqual([id("a1")]);
  });

  test("a lane batch of an earlier page load, a row since, overtakes nothing", () => {
    const c = client({ lostReplyBatches: [], laneBatches: [id("a2")],
                       ...died(SECOND, "a1", "a2") });
    expect(overtookAtDeath(c, id("a1"), id("a2"))).toBe(false);
  });

  test("holds every lane batch, landed or not", () => {
    const c = client({ laneBatches: [id("a3")], lostReplyBatches: [] });
    expect([...conflictLane([c], landed("a1"), enqueued)]).toEqual([id("a3")]);
  });
});

describe("conflictNoise", () => {
  test("holds for a block two clients wrote", () => {
    expect(conflictNoise(run({ conflicts: [overwritten("pt_seed_1")] }))).toEqual([]);
  });

  test("an overwritten block only one client wrote is noise", () => {
    expect(conflictNoise(run({ conflicts: [overwritten("pt_seed_2")] }))).toEqual([
      "a2 overwrote pt_seed_2 as a conflict (header tuid-h1), but only A wrote its text"]);
  });

  describe("a lane write", () => {
    // A writes pt_seed_2 from its lane (a1), then durably twice (a2, a3).
    const laneRun = (conflictBatch: string, lane = [id("a1")]): ConflictNoiseRun => run({
      applied: [at("a1"), at("a2"), at("a3")],
      committedBy: new Map([["A", new Map([
        [id("a1"), body([setText("pt_seed_2")])], [id("a2"), body([setText("pt_seed_2")])],
        [id("a3"), body([setText("pt_seed_2")])]])]]),
      lane: new Set(lane),
      conflicts: [overwritten("pt_seed_2", conflictBatch)],
    });

    test("excuses its client's next durable write of the block", () => {
      expect(conflictNoise(laneRun("a2"))).toEqual([]);
    });

    test("excuses nothing after that write", () => {
      expect(conflictNoise(laneRun("a3"))).toEqual([
        "a3 overwrote pt_seed_2 as a conflict (header tuid-h1), but only A wrote its text"]);
    });

    test("excuses nothing without a lane batch", () => {
      expect(conflictNoise(laneRun("a2", []))).toHaveLength(1);
    });

    test("excuses nothing when the lane wrote another block", () => {
      const r = laneRun("a2");
      const committedBy = new Map([["A", new Map([...r.committedBy.get("A") ?? [],
                                                   [id("a1"), body([setText("pt_seed_1")])]])]]);
      expect(conflictNoise({ ...r, committedBy })).toHaveLength(1);
    });
  });

  describe("a rewrite whose record expired", () => {
    const DAY = 24 * 60 * 60 * 1000;
    // A links Second in pt_seed_2 (a1), the page goes, and A's next edit of
    // the block (a2) lands as a conflict.
    const deleted = (page: string, day: number, ord: number,
                     over: Partial<DeleteRecord> = {}): DeleteRecord => ({
      title: canonicalTitleOf(page), seq: seqOf(ord), after_batch_id: id("a1"), at: day * DAY, ord,
      uids: [], ...over,
    });
    const renamed = (from: string, day: number, ord: number): RenameRecord => ({
      old_title: canonicalTitleOf(from), new_title: canonicalTitleOf("Fourth"), seq: seqOf(ord),
      after_batch_id: id("a1"), at: day * DAY, ord,
    });
    const edited = (text: string, over: Partial<ConflictNoiseRun>): string[] =>
      conflictNoise(run({
        applied: [at("a1"), at("a2")],
        committedBy: new Map([["A", new Map([
          [id("a1"), body([{ op: "update_text", uid: "pt_seed_2", text }])],
          [id("a2"), body([setText("pt_seed_2")])]])]]),
        conflicts: [overwritten("pt_seed_2")], ...over,
      }));

    test("excuses an edit of a block that linked the deleted page", () => {
      expect(edited("[[Second]]", { deletes: [deleted("Second", 0, 1), deleted("Third", 31, 2)] }))
        .toEqual([]);
    });

    test("excuses one across a rename, pruned by a rename", () => {
      expect(edited("#Second", { renames: [renamed("Second", 0, 1), renamed("Third", 31, 2)] }))
        .toEqual([]);
    });

    test("excuses one that referred to a block of the deleted page", () => {
      expect(edited("((pt_sec_1))", { deletes: [
        deleted("Second", 0, 1, { uids: [uidOf("pt_sec_1")] }), deleted("Third", 31, 2)] }))
        .toEqual([]);
    });

    test("excuses nothing within the retention", () => {
      expect(edited("[[Second]]", { deletes: [deleted("Second", 0, 1), deleted("Third", 30, 2)] }))
        .toHaveLength(1);
    });

    test("excuses nothing when nothing pruned since", () => {
      expect(edited("[[Second]]", { deletes: [deleted("Second", 0, 1)] })).toHaveLength(1);
    });

    test("excuses nothing when the pruning followed the edit", () => {
      expect(edited("[[Second]]", { deletes: [
        deleted("Second", 0, 1), deleted("Third", 31, 2, { after_batch_id: id("a2") })] }))
        .toHaveLength(1);
    });

    // A writes pt_seed_2 again (a2) and then once more (a3), the conflict.
    const editedTwice = (second: string, day: number): string[] => edited("[[Second]]", {
      applied: [at("a1"), at("a2", day * DAY), at("a3", 31 * DAY)],
      committedBy: new Map([["A", new Map([
        [id("a1"), body([{ op: "update_text", uid: "pt_seed_2", text: "[[Second]]" }])],
        [id("a2"), body([{ op: "update_text", uid: "pt_seed_2", text: second }])],
        [id("a3"), body([setText("pt_seed_2")])]])]]),
      deletes: [deleted("Second", 0, 1),
                deleted("Third", 31, 2, { after_batch_id: day < 31 ? id("a2") : id("a1") })],
      conflicts: [overwritten("pt_seed_2", "a3")],
    });

    test("excuses nothing based on a text sent after the pruning", () => {
      expect(editedTwice("[[Second]] two", 31)).toHaveLength(1);
    });

    test("excuses nothing based on a text still within the retention", () => {
      expect(editedTwice("[[Second]] two", 20)).toHaveLength(1);
    });

    test("excuses one based on a text sent again, whose record keeps its age", () => {
      expect(editedTwice("[[Second]]", 20)).toEqual([]);
    });

    test("excuses nothing when the rewrite did not touch the block", () => {
      expect(edited("plain", { deletes: [deleted("Second", 0, 1), deleted("Third", 31, 2)] }))
        .toHaveLength(1);
    });
  });

  describe("one device's own edits", () => {
    // Second is renamed Third. A, which has not seen it, links Second in
    // pt_seed_2 (a1), then takes the link out (a2).
    const sent = (load: string, text: string, base?: string): string => JSON.stringify({
      client_id: load, batch_id: "x", seen_seq: 5, ops: [{
        op: "update_text", uid: "pt_seed_2", text,
        ...(base === undefined ? {} : { base_text_hash: sha256Hex(base) }) }] });
    const edits = (load: string, over: Partial<ConflictNoiseRun> = {}): ConflictNoiseRun => run({
      applied: [at("a1"), at("a2")],
      committedBy: new Map([["A", new Map([
        [id("a1"), sent("load-1", "[[Second]] one", "seed 2")],
        [id("a2"), sent(load, "one", "[[Second]] one")]])]]),
      renames: [{ old_title: canonicalTitleOf("Second"), new_title: canonicalTitleOf("Third"),
                  seq: seqOf(10), after_batch_id: null, at: 0, ord: 1 }],
      conflicts: [overwritten("pt_seed_2")], ...over,
    });

    test("a copy the contract has the server keep is no noise", () => {
      expect(conflictNoise(edits("load-2"))).toEqual([]);
      expect(excusedBy(edits("load-2"), "own edits")).toBe(1);
    });

    test("the same one page load sent is", () => {
      expect(conflictNoise(edits("load-1"))).toHaveLength(1);
      expect(excusedBy(edits("load-1"), "own edits")).toBe(0);
    });

    test("so is one at another edit than the contract's", () => {
      expect(conflictNoise(edits("load-2", { conflicts: [overwritten("pt_seed_2", "a1")] })))
        .toHaveLength(1);
    });
  });

  test("a header with no recorded batch is still judged", () => {
    expect(conflictNoise(run({ conflicts: [{ ...overwritten("pt_seed_2"), batch_id: null }] })))
      .toEqual(["an unrecorded batch overwrote pt_seed_2 as a conflict (header tuid-h1)," +
                " but only A wrote its text"]);
  });

  test("a block no client wrote is noise too", () => {
    expect(conflictNoise(run({ conflicts: [overwritten("pt_seed_3")] }))).toEqual([
      "a2 overwrote pt_seed_3 as a conflict (header tuid-h1), but no client wrote its text"]);
  });

  test("other headers are exempt", () => {
    expect(conflictNoise(run({ conflicts: [{
      header_uid: uidOf("tuid-h1"), batch_id: id("a2"),
      text: "[[conflict]] `Second` — edit to a block the server no longer has",
    }] }))).toEqual([]);
  });
});
