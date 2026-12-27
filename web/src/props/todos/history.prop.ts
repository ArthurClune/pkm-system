// pattern: Imperative Shell
// The undo history that the lists of todos share with the outlines: with
// changes made in both, and undone and redone by key and by a notice's Undo
// while earlier replays are out, put back or refused, each press takes the
// change that was made, undone or redone last ("undo", "redo"), replays run
// one at a time as they were pressed ("order"), and none waits for ever
// ("stuck"). A list's change alters its todo as asked, or is not made
// ("change"), and a replay puts back only what is still as that change left
// it, whatever another device did meanwhile ("text") (historyRun.ts). Pure:
// no DOM.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, runHistory, type Example } from "./historyRun";

captureFaultWarnings("todos undo history");

/** About seven seconds alone. */
const NUM_RUNS = 60_000;
const PROPERTY_LIMIT_MS = 30_000;

const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 32 unseeded runs, 2026-12-27.
  floors: {
    "a change that alters nothing": 0.18,
    "a kept redo": 0.0044,
    "a kept undo": 0.08,
    "a refused change": 0.12,
    "a topic changed since": 0.017,
    "a topic's redo": 0.11,
    "a topic's todo edited since": 0.049,
    "a topic's undo": 0.25,
    "an Undo already done": 0.13,
    "an Undo that is not the newest": 0.064,
    "an outline's kept redo": 0.0024,
    "an outline's kept undo": 0.088,
    "an upload's kept undo": 0.051,
    "kept with another out": 0.074,
    "made while a replay is out": 0.2,
    "nothing to reverse": 0.031,
    "one dropped while it was cleared": 0.017,
    "pressed while a replay is out": 0.22,
    "undone and redone before either is over": 0.087,
  },
};

test("todos undo history property", async () => {
  const tally: Tally = new Map();
  await checkGateProperty({
    suite: "todos undo history property", file: "todos/history.prop.ts",
    arbs: [exampleArb],
    predicate: async (example: Example) => {
      const { problems, reached } = await runHistory(example);
      for (const label of reached) bump(tally, label);
      if (problems.length > 0) throw new Error(problems.join("\n"));
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS, tally, reach: REACH,
    show: ([{ steps, last }]) => `counterexample, then every ${last}:\n${
      steps.map((s, i) => `  ${i} ${JSON.stringify(s)}`).join("\n")}`,
  });
});
