// pattern: Imperative Shell
// The page-moves property: the record of the pages a tab has read
// (sync/pageMoves.ts) against a server whose pages are renamed, swapped,
// merged, deleted and made again under used titles and ids, heard in windows
// cut anywhere. Pure: no server, no DOM.
import * as fc from "fast-check";
import { test } from "vitest";
import { SEED } from "../env";
import { checkGateProperty, EXAMPLES, judgeReach } from "../gate";
import { bump, type Reach, showTally, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { stepsArb } from "./pageMovesArbitraries";
import { runSteps } from "./pageMovesRun";

captureFaultWarnings("page moves");

/** Sized so this file takes about 5 seconds: the record's last faults showed
 * about once in two million examples, and the gate runs on a fresh seed. */
export const NUM_RUNS = 200_000;
const PROPERTY_LIMIT_MS = 40_000;

test("page moves property", async () => {
  await checkGateProperty({
    suite: "page moves property", file: "sync/pageMoves", arbs: [stepsArb],
    predicate: async (steps) => {
      const { problems } = runSteps(steps);
      if (problems.length > 0) throw new Error(problems.join("\n"));
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS,
    show: ([steps]) => `counterexample:\n${
      steps.map((s, i) => `  ${i} ${JSON.stringify(s)}`).join("\n")}`,
  });
});

/** Where each label must stay above its share of EXAMPLES. */
const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 30 unseeded runs, 2027-01-01.
  floors: {
    "a page's id is another's": 0.025,
    "another page read under the title": 0.043,
    "loss cut across windows": 0.072,
    "merge followed": 0.017,
    "page gone": 0.14,
    "renamed here": 0.052,
    "snapshot": 0.224,
    "swap": 0.0019,
    "there and back": 0.041,
    "told before the head": 0.052,
  },
};

// Counted in a run of its own, or shrinking would recount.
test("page moves reach", async () => {
  const tally: Tally = new Map();
  await fc.assert(fc.property(stepsArb, async (steps) => {
    bump(tally, EXAMPLES);
    for (const label of runSteps(steps).reached) bump(tally, label);
  }), { numRuns: NUM_RUNS / 10, seed: SEED });
  console.log(showTally("page moves property", tally, EXAMPLES));
  judgeReach("page moves property", tally, REACH);
});
