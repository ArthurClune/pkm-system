// pattern: Imperative Shell
// The todo feed store property: drawn events (edits here and elsewhere, what
// the queue reports of them, resyncs, a socket that drops, views that come
// and go, the store stopping, requests answered late, out of order or not at
// all) run through the real createFeedStore beside a model server. When it
// loads, and what it shows once it is quiet, are judged against
// docs/architecture/contracts/frontend.md § The todo feed; storeRun.ts names
// the invariants. The feed's own replay rules are feed.prop.ts's.
//
// A failure prints the seed, the path, the shrunk example, every problem at
// the first failing step and a replay line. The tally of what the examples
// reached is printed after the property.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { storeExampleArb, type StoreExample } from "./storeArbitraries";
import { fakeStoreClock, runStoreExample } from "./storeRun";

captureFaultWarnings("todos store");
fakeStoreClock();

/** Examples per gate run, sized so this file takes about 6 seconds alone: it
 * measured about 3,700 examples a second. */
export const NUM_RUNS = 20_000;
const PROPERTY_LIMIT_MS = 20_000;

const tally: Tally = new Map();
/** Where each label must stay above its share of EXAMPLES. */
const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 32 unseeded gate runs, 2026-12-23, to
  // four places where three would round to nothing. The first load's three:
  // over 55 runs, 2026-12-26.
  floors: {
    "at rest": 0.07,
    "at rest with finished todos needed": 0.006,
    "batch refused": 0.02,
    "delete or move stored after a failure": 0.0009,
    "delete or move stored offline": 0.018,
    "first load fails again": 0.002,
    "first load fails offline": 0.049,
    "first load tried again": 0.034,
    "load answered by the replica": 0.168,
    "load fails with news told during it": 0.016,
    "load fails with no news": 0.102,
    "load lands with news told during it": 0.045,
    "load replaced for finished todos": 0.063,
    "load shared": 0.12,
    "load superseded": 0.13,
    "news before a reload": 0.045,
    "news during a load": 0.158,
    "news while stopped": 0.079,
    "queue disposed with an edit": 0.041,
    "reconnect during a load": 0.024,
    "stopped before a reload": 0.009,
    "stopped during a load": 0.053,
    "superseded load answers": 0.052,
    "superseded load fails": 0.021,
    "the server changes between a load's two reads": 0.002,
  },
};

const show = ([{ started, connected, steps, healthy }]: [StoreExample]): string =>
  `counterexample: started ${started}, connected ${connected}, healthy at ` +
  `the end ${healthy}, steps\n${
    steps.map((s, i) => `  ${i} ${JSON.stringify(s)}`).join("\n")}`;

test("todo feed store property", async () => {
  await checkGateProperty({
    suite: "todos store property", file: "todos/store.prop.ts",
    arbs: [storeExampleArb],
    predicate: async (example: StoreExample) => {
      const run = await runStoreExample(example);
      for (const label of run.reached) bump(tally, label);
      if (run.problems.length > 0) throw new Error(run.problems.join("\n"));
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS, show, tally, reach: REACH,
  });
});
