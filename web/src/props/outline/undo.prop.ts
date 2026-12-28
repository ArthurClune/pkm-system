// pattern: Imperative Shell
// Undo and redo in a page that no outline shows, while this tab's own writes
// to it are waiting: each press sends one replay, of the edit it took and in
// the order of the presses ("order"), over the text that this tab's writes
// leave ("base"). It waits for no write but one that moves a block ("stuck"),
// and does wait for that ("early"). It takes back or makes again that edit's
// words and leaves every other as it is by then, whoever wrote it ("text"),
// and puts a moved block where it was or was put ("place"). If a word was
// changed again since, it sends nothing, says so ("notice") and leaves the
// history (undoRun.ts, with undoModel.ts for what may become of a text). It
// makes, takes out and puts back a whole block with those under it ("block").
// One that deletes has the server keep a copy when another device's words
// would go with it, and never of this tab's words alone ("copy"). So does one
// that writes over such words in a block which was moved to another page.
// No DOM and no server.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, runUndo, type Example } from "./undoRun";

captureFaultWarnings("undo");

/** About 15 seconds alone. */
const NUM_RUNS = 50_000;
const PROPERTY_LIMIT_MS = 60_000;

const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 180 unseeded runs, 2026-12-28.
  floors: {
    "a delete's redo takes another device's words": 0.0016,
    "a delete's redo takes nothing of another device's": 0.028,
    "a move delivered while the page is read": 0.059,
    "a move put on an answer that had it": 0.0076,
    "a move that the server has and has not said so": 0.032,
    "a new block's undo takes another device's words": 0.11,
    "a new block's undo takes nothing of another device's": 0.18,
    "a notice's Undo puts another device's word back": 0.03,
    "a step with only one of its words changed again": 0.028,
    "a text goes to a block on another page": 0.041,
    "a word cut here stays off, its return refused": 0.0013,
    "a write delivered while the page is read": 0.21,
    "a write made and delivered while the page is read": 0.091,
    "a write made while the page is read": 0.19,
    "a write refused while the page is read": 0.011,
    "an undo and its redo are both refused": 0.031,
    "and that after one beside another change": 0.033,
    "another device's words are under the block": 0.031,
    "another device's write": 0.34,
    "another pressed after one": 0.029,
    "made in a text with a word twice": 0.027,
    "made over a waiting write the server lacks": 0.24,
    "nothing to reverse": 0.019,
    "one that another device wrote in there": 0.0065,
    "pressed while a replay is out": 0.17,
    "redo beside another change": 0.0068,
    "redo of a word added or cut, beside another change": 0.0046,
    "redo puts back another device's words with a block": 0.01,
    "redo straight after one beside another change": 0.11,
    "the redo of a move": 0.012,
    "the redo of a step with one of its blocks gone": 0.04,
    "the redo of a word changed again since": 0.0027,
    "the redo of an edit is refused": 0.035,
    "the replica answers": 0.16,
    "the time to wait for a move runs out": 0.2,
    "the undo of a move": 0.11,
    "the undo of a step with one of its blocks gone": 0.042,
    "the undo of a word changed again since": 0.066,
    "the undo of an edit is refused": 0.052,
    "the words are as they were already": 0.014,
    "this tab's blocks are under it": 0.052,
    "undo beside another change": 0.14,
    "undo of a word added or cut, beside another change": 0.098,
    "undo puts back another device's words with a block": 0.0082,
    "undo straight after one beside another change": 0.074,
    "words that this tab had cut are in it": 0.06,
  },
};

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
    show: ([{ replica, steps }]) => `counterexample, ${
      replica ? "with a" : "no"} replica:\n${
      steps.map((s, i) => `  ${i} ${JSON.stringify(s)}`).join("\n")}`,
  });
});
