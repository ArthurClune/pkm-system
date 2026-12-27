// pattern: Imperative Shell
// Undo and redo in a page that no outline shows, while this tab's own writes
// to it are waiting: each press sends one replay, of the edit it took and in
// the order of the presses ("order"), over the text that this tab's writes
// leave ("base"), without waiting for any write to be delivered ("stuck"). It
// takes back or makes again that edit's words and leaves every other as it is
// by then, whoever wrote it ("text"). If one of them was changed again since,
// it sends nothing, says so ("notice") and leaves the history (undoRun.ts).
// No DOM and no server.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, runUndo, type Example } from "./undoRun";

captureFaultWarnings("undo");

/** About three seconds alone. */
const NUM_RUNS = 30_000;
const PROPERTY_LIMIT_MS = 30_000;

const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 40 unseeded runs, 2026-12-27.
  floors: {
    "a step with only one of its words changed again": 0.056,
    "a write delivered while the page is read": 0.099,
    "a write made while the page is read": 0.17,
    "a write refused while the page is read": 0.041,
    "another device's write": 0.15,
    "another pressed after one": 0.078,
    "made over a waiting write the server lacks": 0.24,
    "nothing to reverse": 0.033,
    "pressed while a replay is out": 0.14,
    "redo beside another change": 0.03,
    "the redo of a word changed again since": 0.011,
    "the replica answers": 0.051,
    "the undo of a word changed again since": 0.11,
    "the words are as they were already": 0.011,
    "undo beside another change": 0.095,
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
