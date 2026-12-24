// pattern: Imperative Shell
// The due strip's rows: with blocks edited, buttons pressed and todos changed
// here and on another device in any order, and the feed and what draws the
// rows late or missing, what the strip shows stands still while held
// ("frozen") with each row up to date ("live"), and is exactly what is due
// otherwise ("exact"). It is held while a block is edited or a press lasts
// ("early") and no longer ("stuck"), and does not change by itself ("still")
// (heldRowsRun.ts). Pure: no DOM.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, runHeld, type Example } from "./heldRowsRun";

captureFaultWarnings("todos due strip");

/** About eight seconds alone. */
const NUM_RUNS = 130_000;
const PROPERTY_LIMIT_MS = 30_000;

const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 30 unseeded runs, 2026-12-23.
  floors: {
    "a failure waits": 0.0073,
    "a failure's line kept": 0.00062,
    "a late answer waits": 0.0014,
    "a late chunk waits": 0.0013,
    "a row kept": 0.051,
    "a row kept that the feed lost": 0.014,
    "a row waits": 0.0097,
    "block to block": 0.0043,
    "dragged by touch": 0.064,
    "held by a drag alone": 0.01,
    "held by a press alone": 0.028,
    "kept over midnight": 0.0013,
    "pressed after a lost release": 0.013,
    "release lost": 0.11,
    "strip kept": 0.017,
    "strip waits": 0.0092,
    "the order kept": 0.002,
    "ticked by key": 0.016,
    "ticked by mouse": 0.02,
  },
};

test("todos due strip property", async () => {
  const tally: Tally = new Map();
  await checkGateProperty({
    suite: "todos due strip property", file: "todos/heldRows.prop.ts",
    arbs: [exampleArb],
    predicate: async (example: Example) => {
      const { problems, reached } = runHeld(example);
      for (const label of reached) bump(tally, label);
      if (problems.length > 0) throw new Error(problems.join("\n"));
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS, tally, reach: REACH,
    show: ([{ later, start, marks, steps }]) => `counterexample: a ${
      later ? "later day's" : "today's"} note, ${start}, blocks ${JSON.stringify(marks)}\n${
      steps.map((s, i) => `  ${i} ${JSON.stringify(s)}`).join("\n")}`,
  });
});
