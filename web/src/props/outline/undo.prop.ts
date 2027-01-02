// pattern: Imperative Shell
// Undo and redo in a page that an outline shows, or none does, or one did a
// moment ago, while this tab's own writes to it are waiting: each press sends
// one replay, of the edit it took and in the order of the presses ("order"),
// over the text that this tab's writes leave ("base"). Where it reads the page
// it waits for no write but one that moves a block ("stuck"), and does wait for
// that ("early"). It takes back or makes again that edit's
// words and leaves every other as it is by then, whoever wrote it ("text"),
// and puts a moved block where it was or was put ("place"). If a word was
// changed again since, it sends nothing, says so ("notice") and leaves the
// history (undoRun.ts, with undoModel.ts for what may become of a text). It
// makes, takes out and puts back a whole block with those under it ("block").
// One that deletes has the server keep a copy when another device's words
// would go with it, and never of this tab's words alone ("copy"). So does one
// that writes over such words in a block which was moved to another page.
// Another device can rename the page at any time: what is read, sent and said
// from then on names its new title ("title").
// While a session holds the page a replay goes by that and reads nothing, and
// the session has what this tab and, in an open outline, other devices wrote
// to it ("shown"). A write that the server refuses has it read again.
// No DOM and no server.
import { expect, test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, runUndo, type Example, type Step } from "./undoRun";

captureFaultWarnings("undo");

/** About 25 seconds alone. */
const NUM_RUNS = 50_000;
const PROPERTY_LIMIT_MS = 60_000;

const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 180 unseeded runs, 2026-12-28, and over
  // 31 for those of blocks deleted and put back. Over 18 on 2027-01-01 for
  // those of a page renamed, and over 44 for those of a word put back here.
  // Over 34 on 2027-01-02, once an outline could be open, for those that only
  // it or a refusal reaches, and for those that it made rarer.
  floors: {
    "a create is refused": 0.041,
    "a delete is refused": 0.012,
    "a delete's redo takes a word put back here": 0.013,
    "a delete's redo takes another device's words": 0.032,
    "a delete's redo takes nothing of another device's": 0.053,
    "a move delivered while the page is read": 0.029,
    "a move is refused": 0.012,
    "a move put on an answer that had it": 0.0026,
    "a move that the server has and has not said so": 0.012,
    "a new block's undo takes another device's words": 0.11,
    "a new block's undo takes nothing of another device's": 0.18,
    "a notice's Undo puts another device's word back": 0.03,
    "a redo found them there, moved to another page": 0.020,
    "a replay on a page just left, with a write out": 0.016,
    "a replay on an open outline": 0.19,
    "a step with only one of its words changed again": 0.020,
    "a text goes to a block on another page": 0.031,
    "a word cut here stays off, its return refused": 0.0013,
    "a write delivered while the page is read": 0.10,
    "a write made and delivered while the page is read": 0.057,
    "a write made while the page is read": 0.10,
    "a write refused while the page is read": 0.0057,
    "an undo and its redo are both refused": 0.031,
    "and that after one beside another change": 0.024,
    "another device's batch comes to an open outline": 0.11,
    "another device's words are under the block": 0.076,
    "another device's write": 0.34,
    "another pressed after one": 0.012,
    "made in a text with a word twice": 0.019,
    "made over a waiting write the server lacks": 0.12,
    "nothing to reverse": 0.016,
    "one beside another, on an open outline": 0.030,
    "one put back here, its block written in since": 0.0086,
    "one that another device wrote in there": 0.0047,
    "pressed while a replay is out": 0.089,
    "redo beside another change": 0.0068,
    "redo of a word added or cut, beside another change": 0.0046,
    "redo puts back another device's words with a block": 0.042,
    "redo straight after one beside another change": 0.076,
    "renamed while a write waits": 0.054,
    "renamed while the page is read": 0.0062,
    "the redo of a move": 0.0095,
    "the redo of a step with one of its blocks gone": 0.030,
    "the redo of a word changed again since": 0.0027,
    "the redo of an edit is refused": 0.035,
    "the redo of an edit made under another title": 0.0073,
    "the replica answers": 0.086,
    "the time to wait for a move runs out": 0.097,
    "the undo of a move": 0.095,
    "the undo of a step with one of its blocks gone": 0.031,
    "the undo of a word changed again since": 0.051,
    "the undo of an edit is refused": 0.052,
    "the undo of an edit made under another title": 0.022,
    "the words are as they were already": 0.011,
    "this tab's blocks are under it": 0.055,
    "undo beside another change": 0.097,
    "undo of a word added or cut, beside another change": 0.069,
    "undo puts back another device's words with a block": 0.049,
    "undo straight after one beside another change": 0.054,
    "words that this tab had cut are in it": 0.06,
  },
};

const step = (t: string, extra: object = {}) => ({ t, ...extra }) as Step;
const TAKEN = [step("deliver"), step("deliver")];
const pressed = (t: "undo" | "redo", ...meanwhile: Step[]): Step[] =>
  [step(t), step("limit"), step("answer", { late: true }), ...meanwhile,
   ...TAKEN];
const newest = { block: 0, at: 0, stored: true };
/** A new block deleted and put back, in which another device then writes. */
const written = [step("make", newest), ...TAKEN, step("remove", newest),
  ...TAKEN, ...pressed("undo"), step("other", { ...newest, how: "swap" })];

// Too rare to be drawn in most runs: the last redo takes a word of another
// device's that is only there because this tab put it back. They run first: a
// property cut off by its time limit leaves an example running.
test.each([
  ["another device deleted it before",
   pressed("undo", step("gone", newest))],
  ["this tab had cut it, and its return was refused",
   [step("write", { ...newest, how: "cut" }), ...TAKEN,
    step("unwrite", newest), ...pressed("undo", step("refuse"))]],
])("a redone delete owes no copy of a word: %s", async (_, between) => {
  for (const replica of [false, true]) {
    const { problems, reached } = await runUndo({ replica,
      steps: [...written, ...between, ...pressed("redo"), ...pressed("redo")] });
    expect(problems).toEqual([]);
    expect(reached)
      .toContain("redo puts back another device's words with a block");
    expect(reached)
      .toContain("a delete's redo takes nothing of another device's");
  }
});

// A word of another device's that this tab cut and put back itself: its user
// had it on screen both times.
const cutHere = { ...newest, at: 1, how: "swap" };
const theirWord = [step("make", newest), ...TAKEN, step("other", cutHere)];
const cutAndGone = [...theirWord, step("write", cutHere),
  step("remove", newest)];
const unwrite = step("unwrite", newest);
test.each([
  ["a notice's Undo put it back while the redo waited", [false],
   [...cutAndGone, step("undo"), step("redo"), ...TAKEN,
    step("answer", { late: true }), unwrite]],
  ["a notice's Undo put it back before the redo", [false, true],
   [...cutAndGone, ...TAKEN, ...pressed("undo"), unwrite, ...TAKEN,
    ...pressed("redo")]],
  ["an undo put it back, and the redo of that was refused", [false, true],
   [...theirWord, step("edit", { ...cutHere, with: null }), ...TAKEN,
    step("remove", newest), ...TAKEN, ...pressed("undo"), ...pressed("undo"),
    ...pressed("redo", step("refuse")), ...pressed("redo")]],
])("a redone delete owes no copy of a word cut here: %s",
   async (_, replicas, steps) => {
  for (const replica of replicas) {
    const { problems, reached } = await runUndo({ replica, steps });
    expect(problems).toEqual([]);
    expect(reached).toContain("a delete's redo takes a word put back here");
  }
});

test("undo property", async () => {
  const tally: Tally = new Map();
  await checkGateProperty({
    suite: "undo property", file: "outline/undo.prop.ts",
    arbs: [exampleArb],
    predicate: async (example: Example) => {
      const { problems, reached } = await runUndo(example);
      for (const label of reached) bump(tally, label);
      if (problems.length > 0) throw new Error(problems.join("\n"));
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS, tally, reach: REACH,
    show: ([{ replica, open, lags, steps }]) => `counterexample, ${
      replica ? "with a" : "no"} replica, ${open ? "the" : "no"} outline open${
      lags ? ", batches late" : ""}:\n${
      steps.map((s, i) => `  ${i} ${JSON.stringify(s)}`).join("\n")}`,
  });
});
