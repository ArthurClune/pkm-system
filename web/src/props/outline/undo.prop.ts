// pattern: Imperative Shell
// Undo and redo in a page that no outline shows, while this tab's own writes
// to it are waiting: each press sends one replay, of the edit it took and in
// the order of the presses ("order"), over the text that this tab's writes
// leave ("base"). It waits for no write but one that moves a block ("stuck"),
// and does wait for that ("early"). It takes back or makes again that edit's
// words and leaves every other as it is by then, whoever wrote it ("text"),
// and puts a moved block where it was or was put ("place"). If a word was
// changed again since, it sends nothing, says so ("notice") and leaves the
// history (undoRun.ts, with undoModel.ts for what may become of a text).
// No DOM and no server.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, runUndo, type Example } from "./undoRun";

captureFaultWarnings("undo");

/** About six seconds alone. */
const NUM_RUNS = 30_000;
const PROPERTY_LIMIT_MS = 30_000;

const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 36 unseeded runs, 2026-12-27.
  floors: {
    "a move delivered while the page is read": 0.0072,
    "a move put on an answer that had it": 0.027,
    "a move that the server has and has not said so": 0.038,
    "a step with only one of its words changed again": 0.024,
    "a write delivered while the page is read": 0.062,
    "a write made and delivered while the page is read": 0.0054,
    "a write made while the page is read": 0.19,
    "a write refused while the page is read": 0.01,
    "another device's write": 0.2,
    "another pressed after one": 0.027,
    "made in a text with a word twice": 0.017,
    "made over a waiting write the server lacks": 0.23,
    "nothing to reverse": 0.0067,
    "pressed while a replay is out": 0.15,
    "redo beside another change": 0.012,
    "redo of a word added or cut, beside another change": 0.0088,
    "the redo of a move": 0.036,
    "the redo of a word changed again since": 0.0017,
    "the replica answers": 0.057,
    "the time to wait for a move runs out": 0.18,
    "the undo of a move": 0.18,
    "the undo of a word changed again since": 0.04,
    "the words are as they were already": 0.0071,
    "undo beside another change": 0.067,
    "undo of a word added or cut, beside another change": 0.054,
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
