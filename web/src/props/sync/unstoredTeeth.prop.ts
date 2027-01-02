// pattern: Imperative Shell
// The unstored-text property's teeth: each mutant puts one bug into how text
// is kept or put back, and the property must fail on a rule that exists to
// catch it (unstoredHarness.ts lists the rules).
//   at the end always    a missing batch goes behind the stored row that
//                        follows it (order)
//   replica unasked      a missing batch is placed by the kept list alone,
//                        whatever the replica stored behind it (order)
//   acked unheard        a batch the server has acked is taken out of the list
//                        before the order is worked out (order)
//   rows not waited for  a window takes every batch it names off the queue,
//                        its rows come or not (hidden)
//   worker's position    a batch put back is stored as made at the replica's
//                        own cursor (as kept)
//   hashes filled        a missing base hash is taken from the replica's text
//                        (as kept)
//   first op only        a batch of several ops goes back with its first (as
//                        typed)
//   other text           a draft goes back with another text (as typed)
//   no position          a batch goes back as made at no known position (as
//                        typed)
//   stand-in stays       a draft whose copy stands in for its batch's is not
//                        forgotten once the batch is safe (once)
//   live tab's taken     a lock is taken for granted whoever holds it (taken)
//   replica's in lane    without a replica, the entries of a page load that
//                        had one go to the lane (lane)
//   draft sent twice     a draft goes back beside the batch that took it in
//                        (once)
//   refused unshown      a refused draft's copy goes with its claim (shown)
//   kept nowhere         the store says it kept a batch it did not (copy)
//   late unclaimed       nobody hears of a tab that closes (left)
//   late unheeding       a late put-back asks nobody who holds the queue
//                        (hold)
//   outstays             a claimed entry is never removed (device)
//   closed reopened      a draft from before the page lost its lock is kept
//                        again under its id, which the server may have
//                        answered (as typed)
//   risk untold          the queue says that nothing is at risk (asked)
// Fixed examples show how far the order rule lets a batch with no copy land
// after one taken from its page, with one more mutant:
//   first one left       a late claim leaves the page load's first entry
// One more shows a window that has the rows of one batch it names, and not
// those of a later one built on it, with its own mutant:
//   only the last        a window puts back only the last batch it names
//                        (hidden)
// The last four show a line under a block that a named batch deletes. One that
// another device had moved out may go until its row comes. One that an earlier
// named batch moves out may not, which has its own mutant:
//   in reverse           a window puts back the batches it names last one
//                        first (hidden)
// Nor may one that this browser moved out by a batch it has an answer for, or
// that an earlier window named, with one mutant for both:
//   answered forgotten   a window takes off what the server has answered, and
//                        whose rows are still to come (hidden)
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { ReplicaDb } from "../../replica/db";
import type { BatchId } from "../../api/brands";
import type { PutBackBatch } from "../../replica/client";
import { type DraftText, entryKey, parseEntry, serialiseEntry } from "../../sync/unstoredCore";
import { batchIdOf } from "../../test-helpers";
import { expectMutantsCaught } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { EDIT_TARGETS, type OpDraft } from "./arbitraries";
import { connectServer } from "./serverControl";
import { unstoredCommands } from "./unstoredCommands";
import { DELETED_BY_NAMED, KEPT_BY_OWN, shortenClaimLimit, unstoredExamples, type UnstoredExamples }
  from "./unstoredHarness";

captureFaultWarnings("unstored text teeth");

const mutants = vi.hoisted(() => ({
  armed: null as "atTheEnd" | "replicaUnasked" | "ackedUnheard" | "rowsNotWaitedFor"
    | "workersPosition" | "hashesFilled" | "liveTaken" | "replicaInLane"
    | "draftTwice" | "refusedUnshown" | "keptNowhere" | "lateUnclaimed" | "lateUnheeding"
    | "outstays" | "closedReopened" | "riskUntold" | "firstOneLeft"
    | "onlyTheLast" | "inReverse" | "answeredForgotten"
    | "firstOpOnly" | "otherText" | "noPosition" | "standInStays" | null,
  /** The next read of the queue is the one that `inReverse` turns round. */
  reverseNext: false,
  /** The next rewind is the one that `answeredForgotten` takes too far. */
  forgetNext: false,
}));

vi.mock("../../replica/putBackOrder", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../replica/putBackOrder")>();
  const atTheEnd: typeof real.queueFromFirstMissing = (rows, batches, _, acked) => batches
    .filter((b) => !acked.has(b.batchId) && !rows.some((r) => r.batch_id === b.batchId))
    .map((batch) => ({ batch }));
  return {
    ...real,
    queueFromFirstMissing: (...args: Parameters<typeof real.queueFromFirstMissing>) => {
      if (mutants.armed === "atTheEnd") return atTheEnd(...args);
      const [rows, batches, follows, acked] = args;
      if (mutants.armed === "ackedUnheard") {
        return real.queueFromFirstMissing(
          rows, batches.filter((b) => !acked.has(b.batchId)), follows, acked);
      }
      return real.queueFromFirstMissing(
        rows, batches, mutants.armed === "replicaUnasked" ? new Map() : follows, acked);
    },
  };
});

vi.mock("../../replica/ackedRows", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../replica/ackedRows")>();
  return {
    ...real,
    appliedPendingRows: (
      ...[rows, applied, droppable, since]: Parameters<typeof real.appliedPendingRows>
    ) => {
      const { dropped, toReplay } = real.appliedPendingRows(
        rows, applied, droppable, mutants.armed === "rowsNotWaitedFor" ? undefined : since);
      mutants.reverseNext = mutants.armed === "inReverse" && toReplay.size > 0;
      mutants.forgetNext = mutants.armed === "answeredForgotten" && toReplay.size > 0;
      return { dropped, toReplay: mutants.armed === "onlyTheLast"
        ? new Set([...toReplay].slice(-1)) : toReplay };
    },
  };
});

vi.mock("../../replica/rewind", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../replica/rewind")>();
  return {
    ...real,
    rewind: (...[db, scope]: Parameters<typeof real.rewind>) => {
      const forget = mutants.forgetNext;
      mutants.forgetNext = false;
      return real.rewind(db, forget ? "all" : scope);
    },
  };
});

vi.mock("../../replica/queue", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../replica/queue")>();
  return {
    ...real,
    allBatches: (db: ReplicaDb) => {
      const batches = real.allBatches(db);
      if (!mutants.reverseNext) return batches;
      mutants.reverseNext = false;
      return batches.reverse();
    },
  };
});

vi.mock("../../replica/putBack", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../replica/putBack")>();
  const { getMeta } = await import("../../replica/meta");
  const { sha256Hex } = await import("../../replica/sha256");
  const { seqOf } = await import("../../test-helpers");
  const changed = (db: ReplicaDb, batch: PutBackBatch): PutBackBatch => {
    if (mutants.armed === "workersPosition") {
      return { ...batch, seen: { cursor: seqOf(Number(getMeta(db, "cursor"))),
                                 generation: getMeta(db, "generation") ?? "" } };
    }
    if (mutants.armed !== "hashesFilled") return batch;
    return { ...batch, ops: batch.ops.map((op) => {
      if (op.op !== "update_text" || op.base_text_hash) return op;
      const text = db.select("SELECT text FROM blocks WHERE uid = ?", ["text"], [op.uid])
        .at(0)?.text;
      return text === undefined ? op : { ...op, base_text_hash: sha256Hex(text) };
    }) };
  };
  return {
    ...real,
    putBackBatches: (...[db, batches, nowMs]: Parameters<typeof real.putBackBatches>) => {
      real.putBackBatches(db, batches.map((b) => changed(db, b)), nowMs);
    },
  };
});

vi.mock("../../sync/unstoredCore", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/unstoredCore")>();
  return {
    ...real,
    planPutBack: (...[claims, hasReplica]: Parameters<typeof real.planPutBack>) => {
      const held = mutants.armed !== "draftTwice" ? claims : claims.map((entries) =>
        entries.map((e) => e.kind === "batch" ? { ...e, takesIn: null } : e));
      const { plan, left } = real.planPutBack(
        held, hasReplica || mutants.armed === "replicaInLane");
      const lossy = (b: PutBackBatch): PutBackBatch =>
        mutants.armed === "firstOpOnly" ? { ...b, ops: b.ops.slice(0, 1) }
          : mutants.armed === "noPosition" ? { ...b, seen: null }
          : mutants.armed === "otherText" && b.draft ? { ...b, ops: b.ops.map((op) =>
            op.op === "update_text" ? { ...op, text: `${op.text}!` } : op) }
          : b;
      if (mutants.armed !== "refusedUnshown") {
        return { plan: { ...plan, batches: plan.batches.map(lossy) }, left };
      }
      return { left, plan: { ...plan, refused: [],
                             drop: [...plan.drop, ...plan.refused.map((d) => d.id)] } };
    },
  };
});

vi.mock("../../sync/unstoredStore", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/unstoredStore")>();
  return {
    ...real,
    createUnstoredStore: (deps: Parameters<typeof real.createUnstoredStore>[0]) => {
      const store = real.createUnstoredStore(mutants.armed !== "liveTaken" ? deps : {
        ...deps,
        locks: { request: (name, options, callback) =>
          name.endsWith(deps.owner) ? deps.locks!.request(name, options, callback)
            : Promise.resolve(callback({ name, mode: "exclusive" })) },
      });
      /** Writes the draft's entry if a new one could be written now. */
      const writeAnyway = (id: BatchId, draft: DraftText): boolean => {
        const probe = batchIdOf(`probe-${id}`);
        if (!store.putBatch(probe, [{ op: "delete", uid: draft.uid }], null)) return false;
        const base = parseEntry(deps.storage!.getItem(entryKey(deps.owner, probe)))!;
        store.remove(probe);
        const { order, replica, seen } = base;
        deps.storage!.setItem(entryKey(deps.owner, id), serialiseEntry({
          kind: "draft", id, order, replica, seen, ...draft }));
        return true;
      };
      const own = new Set<string>();
      const standIns = new Set<string>();
      return {
        ...store,
        putBatch: (id, ops, takesIn) => {
          own.add(id);
          if (mutants.armed === "keptNowhere") return true;
          const kept = store.putBatch(id, ops, takesIn);
          const held = takesIn === null ? null : store.draft(takesIn);
          if (!kept && takesIn !== null &&
              ops.some((op) => op.op === "update_text" && op.text === held?.text)) {
            standIns.add(takesIn);
          }
          return kept;
        },
        putDraft: (id, draft) => {
          own.add(id);
          if (store.putDraft(id, draft)) return true;
          return mutants.armed === "closedReopened" && writeAnyway(id, draft);
        },
        remove: (id) => {
          if (mutants.armed === "standInStays" && standIns.has(id)) return;
          if (mutants.armed !== "outstays" || own.has(id)) store.remove(id);
        },
        onLaterClaim: (fn) =>
          mutants.armed === "lateUnclaimed" ? () => undefined
            : mutants.armed !== "firstOneLeft" ? store.onLaterClaim(fn)
            : store.onLaterClaim((claim) => {
              claim.leave(claim.entries[0].id);
              fn({ ...claim, entries: claim.entries.slice(1) });
            }),
      } satisfies typeof store;
    },
  };
});

vi.mock("../../sync/opQueue", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/opQueue")>();
  return {
    ...real,
    createOpQueue: (...args: Parameters<typeof real.createOpQueue>) => {
      const queue = real.createOpQueue(...args);
      return {
        ...queue,
        atRisk: () => mutants.armed !== "riskUntold" && queue.atRisk(),
        putBackLate: (claim) => mutants.armed === "lateUnheeding"
          ? queue.putBack(Promise.resolve([claim])) : queue.putBackLate(claim),
      } satisfies typeof queue;
    },
  };
});

let examples: UnstoredExamples;
let restoreTimers = (): void => undefined;
beforeAll(async () => {
  examples = unstoredExamples(await connectServer());
  restoreTimers = shortenClaimLimit();
});
afterAll(() => { restoreTimers(); });

const typing = (target: number): OpDraft => ({
  kind: "update_text", target, parent: null, page: null, order: 0, text: "typed",
  collapsed: false });

/** N makes two edits that do not reach the server, and A takes the later. */
const takenFromAPage = async (
  how: { full: boolean; armed: typeof mutants.armed },
): Promise<{ findings: string[]; leftOut: number }> => {
  let leftOut = 0;
  mutants.armed = how.armed;
  try {
    const { findings } = await examples.run([
      { t: "edit", tab: 1, full: how.full, drafts: [typing(0)] },
      { t: "lockLost", target: 2, text: "", later: "", drafts: [typing(1)],
        full: false, end: "goes on", landsFirst: true },
    ], (key) => { if (key.startsWith("left out of the order rule: a batch")) leftOut += 1; });
    return { findings, leftOut };
  } finally {
    mutants.armed = null;
  }
};

test("a batch with no copy may land after one taken from its page", async () => {
  expect(await takenFromAPage({ full: true, armed: null }))
    .toEqual({ findings: [], leftOut: 1 });
});

test.each([
  ["that has a copy", { full: false, armed: "firstOneLeft" }],
  ["whose page had its lock then", { full: true, armed: "liveTaken" }],
] as const)("but not one %s", async (_which, how) => {
  const { findings, leftOut } = await takenFromAPage(how);
  expect(findings).toContain("order: batch-N-2 landed before batch-N-1");
  expect(leftOut).toBe(0);
});

/** N makes a line and dies, then one under it and dies. The server has both.
 * A has them behind an edit of its own, and its window ends at the first. */
const lineUnderALine = async (armed: typeof mutants.armed): Promise<string[]> => {
  const making = (parent: number | null): OpDraft => ({
    ...typing(0), kind: "create", parent, order: 60 });
  mutants.armed = armed;
  try {
    return (await examples.run([{
      t: "shortWindows", other: [typing(1)], first: [typing(0)], second: [making(null)],
      then: { third: [making(EDIT_TARGETS.length)], changes: 4 },
    }])).findings;
  } finally {
    mutants.armed = null;
  }
};

test("a window with the rows of one batch it names keeps what a later one built on it",
     async () => {
  expect(await lineUnderALine(null)).toEqual([]);
  expect(await lineUnderALine("onlyTheLast")).toEqual([
    'hidden: a window took "typed" off pt_N_2, which the server has']);
});

/** A shows the line OUT under BLOCK, and has an edit of its own at the head
 * of its queue. Its windows hold one change, and the first names `second` and
 * `third`, which N made. */
const lineMovedOut = async (
  how: { other: OpDraft; own?: readonly OpDraft[]; first: OpDraft; second: OpDraft; third: OpDraft;
         midway?: true },
  armed: typeof mutants.armed = null,
): Promise<{ findings: string[]; passedOver: number; askedFor: number }> => {
  let [passedOver, askedFor] = [0, 0];
  mutants.armed = armed;
  try {
    const { findings } = await examples.run([
      { t: "otherEdit", drafts: [{ ...typing(OUT), kind: "move", parent: BLOCK }] },
      { t: "pull", tab: 0 },
      { t: "shortWindows", other: [how.other], first: [how.first], second: [how.second],
        ...(how.own === undefined ? {} : { own: [...how.own] }),
        then: { third: [how.third], changes: 1, ...(how.midway ? { midway: true } : {}) } },
    ], (key) => {
      if (key === DELETED_BY_NAMED) passedOver += 1;
      if (key === KEPT_BY_OWN) askedFor += 1;
    });
    return { findings, passedOver, askedFor };
  } finally {
    mutants.armed = null;
  }
};
const [OUT, BLOCK] = [2, 3];
const movesOut: OpDraft = { ...typing(OUT), kind: "move" };
const deletes: OpDraft = { ...typing(BLOCK), kind: "delete" };

test("a line that another device moved out of a block may go with it until its row comes",
     async () => {
  expect(await lineMovedOut({ other: movesOut, first: movesOut, second: deletes,
                              third: typing(0) }))
    .toEqual({ findings: [], passedOver: 1, askedFor: 0 });
});

test("but not one that an earlier batch the window names moved out", async () => {
  const how = { other: typing(1), first: typing(0), second: movesOut, third: deletes };
  expect(await lineMovedOut(how)).toEqual({ findings: [], passedOver: 0, askedFor: 0 });
  expect((await lineMovedOut(how, "inReverse")).findings[0])
    .toMatch(/^hidden: a window took .* off pt_seed_3, which the server has$/);
});

test.each([
  ["had an answer for", { own: [typing(1), movesOut], other: typing(1), first: typing(0),
                          second: deletes, third: typing(0) }],
  ["saw an earlier window name", { other: typing(1), first: typing(0), second: movesOut,
                                   third: deletes, midway: true }],
] as const)("nor one that this browser moved out by a batch it %s", async (_which, how) => {
  expect(await lineMovedOut(how)).toEqual({ findings: [], passedOver: 0, askedFor: 1 });
  expect((await lineMovedOut(how, "answeredForgotten")).findings[0])
    .toMatch(/^hidden: a window took .* off pt_seed_3, which the server has$/);
});

const mutant = (name: typeof mutants.armed, ...catches: string[]) => ({
  catches,
  arm: () => { mutants.armed = name; },
  disarm: async () => {
    mutants.armed = null;
    await examples.stop();
  },
});

expectMutantsCaught({
  suite: "unstored text property",
  mutants: {
    "a batch put back at the end always": mutant("atTheEnd", "order"),
    "a batch put back with the replica's record unread": mutant("replicaUnasked", "order"),
    "a batch put back with an acked one left out": mutant("ackedUnheard", "order"),
    "a window that takes off what it has no rows of": mutant("rowsNotWaitedFor", "hidden"),
    "a batch put back at the worker's own position": mutant("workersPosition", "as kept"),
    "a missing hash filled in": mutant("hashesFilled", "as kept"),
    "a batch put back with its first op alone": mutant("firstOpOnly", "as typed"),
    "a draft put back with another text": mutant("otherText", "as typed"),
    "a batch put back with no position": mutant("noPosition", "as typed"),
    "a stand-in kept once its batch is safe": mutant("standInStays", "once"),
    "a live tab's entries claimed": mutant("liveTaken", "taken"),
    "a replica's entries put in a lane": mutant("replicaInLane", "lane"),
    "a draft put back beside the batch that names it": mutant("draftTwice", "once"),
    "a refused draft dropped unshown": mutant("refusedUnshown", "shown"),
    "a batch said to be kept that is not": mutant("keptNowhere", "copy"),
    "a tab that closes and is not claimed": mutant("lateUnclaimed", "left"),
    "a late put-back that asks nobody": mutant("lateUnheeding", "hold"),
    "an entry put back and not removed": mutant("outstays", "device", "left"),
    "a draft kept again under an id already sent": mutant("closedReopened", "as typed"),
    "text at risk that nobody is told of": mutant("riskUntold", "asked"),
  },
  arbs: [unstoredCommands],
  problems: async (_mutant, cmds) => (await examples.run(cmds)).findings,
  numRuns: 1_500, limitMs: 150_000,
});
