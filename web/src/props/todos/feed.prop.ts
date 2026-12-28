// pattern: Imperative Shell
// The todo feed property: a drawn sequence of edits here and elsewhere,
// deliveries, refusals and loads that answer out of date runs through the
// feed beside a model server (run.ts), and every step is checked. A block
// whose latest edit is this tab's shows it until an answer covers it, in its
// own row and on the todos under it ("local-text"); another device's new text
// for a line above todos shows on them at once ("news-text"), and either edit
// wants a load ("section-load"); with nothing on its way and no load wanted
// the list is the server's ("settled"), as it is after one last load
// ("converge"); a batch that cannot matter changes nothing ("unrelated",
// "typing", "array"). Pure: no server, no DOM.
//
// A failure prints the seed, the path, the shrunk example, every problem at
// the first failing step and a replay line. The tally of what the examples
// reached is printed after the reach run.
import * as fc from "fast-check";
import { test } from "vitest";
import { SEED } from "../env";
import { checkGateProperty, EXAMPLES, judgeReach } from "../gate";
import { bump, type Reach, showTally, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, type Example } from "./arbitraries";
import { runExample } from "./run";

captureFaultWarnings("todos");

/** Examples per gate run, sized so this file takes about 11 seconds inside
 * `proptest/check.sh web`, where the property ran about 30,000 examples a
 * second. */
export const NUM_RUNS = 300_000;
const PROPERTY_LIMIT_MS = 30_000;

const show = ([example]: [Example]): string =>
  `counterexample: steps\n${
    example.steps.map((s, i) => `  ${i} ${JSON.stringify(s)}`).join("\n")}`;

test("todo feed property", async () => {
  await checkGateProperty({
    suite: "todos property", file: "todos", arbs: [exampleArb],
    predicate: async (example: Example) => {
      const run = runExample(example);
      if (run.problems.length > 0) throw new Error(run.problems.join("\n"));
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS, show,
  });
});

/** Where each label must stay above its share of EXAMPLES. */
const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 30 unseeded gate runs, 2026-12-23; the
  // section lines' over 32, and the leftover's over 30, on 2026-12-24; the
  // remade block's and the two late reports' over 32 on 2026-12-28.
  floors: {
    "another device's todo under a plain local edit": 0.05,
    "answer already holds a pending edit": 0.045,
    "batch dropped": 0.101,
    "deleted block made again": 0.076,
    "leftover told under a newer edit": 0.024,
    "listed block made again": 0.002,
    "listed todo deleted": 0.048,
    "load fails": 0.07,
    "load superseded": 0.291,
    "newer text reported before older": 0.006,
    "remote batch during a load": 0.21,
    "section line of a listed todo edited elsewhere": 0.042,
    "section line of a listed todo edited here": 0.044,
    "settled with no load wanted": 0.057,
    "stale load lands over a pending edit": 0.143,
    "superseded load answers": 0.14,
    "typing delivered during a load": 0.047,
    "unkept create reported before older edits": 0.001,
    "unrelated batch": 0.12,
  },
};

// The tally is drawn from its own run of the same seed, so counting never
// sits inside the property under test, where shrinking would recount.
test("todo feed reach", async () => {
  const tally: Tally = new Map();
  await fc.assert(fc.property(exampleArb, async (example) => {
    bump(tally, EXAMPLES);
    for (const label of runExample(example).reached) bump(tally, label);
  }), { numRuns: NUM_RUNS / 10, seed: SEED });
  console.log(showTally("todos property", tally, EXAMPLES));
  judgeReach("todos property", tally, REACH);
});
