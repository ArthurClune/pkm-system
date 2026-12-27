// pattern: Imperative Shell
// Undo and redo in a page that no outline shows, while this tab's own writes
// to it are waiting: each press sends one replay, of the edit it took and in
// the order of the presses ("order"), over the text that this tab's writes
// leave ("base"), without waiting for any write to be delivered ("stuck")
// (undoRun.ts). No DOM and no server.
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
  // Floors: half the lowest share over 24 unseeded runs, 2026-12-27.
  floors: {
    "a write delivered while the page is read": 0.094,
    "a write made while the page is read": 0.16,
    "a write refused while the page is read": 0.038,
    "another device's write": 0.15,
    "made over a waiting write the server lacks": 0.23,
    "pressed while a replay is out": 0.14,
    "the replica answers": 0.05,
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
