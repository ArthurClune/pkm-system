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
  // Floors: half the lowest share over 34 unseeded runs, 2026-12-28.
  floors: {
    "a delete's redo takes another device's words": 0.0018,
    "a delete's redo takes nothing of another device's": 0.031,
    "a move delivered while the page is read": 0.059,
    "a move put on an answer that had it": 0.013,
    "a move that the server has and has not said so": 0.041,
    "a new block's undo takes another device's words": 0.11,
    "a new block's undo takes nothing of another device's": 0.2,
    "a notice's Undo puts another device's word back": 0.03,
    "a step with only one of its words changed again": 0.015,
    "a text goes to a block on another page": 0.042,
    "a write delivered while the page is read": 0.17,
    "a write made and delivered while the page is read": 0.061,
    "a write made while the page is read": 0.2,
    "a write refused while the page is read": 0.0049,
    "another device's words are under the block": 0.032,
    "another device's write": 0.3,
    "another pressed after one": 0.017,
    "made in a text with a word twice": 0.012,
    "made over a waiting write the server lacks": 0.24,
    "nothing to reverse": 0.0062,
    "one that another device wrote in there": 0.0062,
    "pressed while a replay is out": 0.17,
    "redo beside another change": 0.021,
    "redo of a word added or cut, beside another change": 0.013,
    "redo puts back another device's words with a block": 0.011,
    "redo straight after one beside another change": 0.032,
    "the redo of a move": 0.016,
    "the redo of a word changed again since": 0.00087,
    "the redo of an edit is refused": 0.00091,
    "the replica answers": 0.13,
    "the time to wait for a move runs out": 0.22,
    "the undo of a move": 0.12,
    "the undo of a word changed again since": 0.031,
    "the undo of an edit is refused": 0.0043,
    "the words are as they were already": 0.058,
    "this tab's blocks are under it": 0.06,
    "undo beside another change": 0.11,
    "undo of a word added or cut, beside another change": 0.079,
    "undo puts back another device's words with a block": 0.0084,
    "undo straight after one beside another change": 0.02,
    "words that this tab had cut are in it": 0.061,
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
