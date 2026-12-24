// @vitest-environment jsdom
// pattern: Imperative Shell
// The page-read property: a page is opened, left and opened again, as a page
// or as a day of the journal, while this tab's writes to it are stored, kept
// in memory, delivered and refused, and another device creates, moves,
// deletes and edits. Its batches arrive at any point, and a pull can hang.
// When a read puts the page on screen, `shown` it is the page the server or
// the replica had with every waiting write on it, keys included, `edit` one
// more edit made there is stored where the editor shows it, and `empty` a
// replica that is behind never shows an empty one. `editable` only such a
// page can be edited, `read` it is on screen as soon as the replica holds
// every write, `complete` it has what other devices did once their batches
// and the pull have arrived, `settled` it is the server's once no write
// waits, `ends` it is not read for ever, and `closed` nothing is left of it
// afterwards.
//
// A failure prints the seed, the path, the shrunk example and a replay line.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { pageReadArb, showPageRead, type PageReadExample } from "./pageRead";
import { runPageRead } from "./pageReadHarness";

captureFaultWarnings("outline page read");

/** Examples per gate run, for about 8 seconds: run alone, clean runs
 * measured about 1,300 examples a second, each rendering the view afresh. */
export const NUM_RUNS = 12_000;
const PROPERTY_LIMIT_MS = 120_000;

const tally: Tally = new Map();
const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 30 unseeded gate runs, 2026-12-24.
  floors: {
    "a batch heard before the page is shown": 0.092,
    "a page shown from a replica that is behind": 0.108,
    "a read shown with a write waiting": 0.260,
    "a read shown with a write waiting, changed elsewhere": 0.089,
    "a write in memory only": 0.025,
    "an answer that comes after a later edit": 0.047,
    "complete while a write waits": 0.270,
    "first opened while a write waits": 0.181,
    "old blocks shown, read-only": 0.033,
    "one more edit": 0.294,
    "opened again while a write waits": 0.139,
    "the page on screen read again": 0.077,
    "the replica cannot answer": 0.027,
  },
};

test("outline page read property", async () => {
  await checkGateProperty({
    suite: "outline page read property", file: "outline/pageRead.prop.ts",
    arbs: [pageReadArb],
    predicate: async (example: PageReadExample) => {
      const run = await runPageRead(example);
      for (const label of run.labels) bump(tally, label);
      if (run.problems.length > 0) throw new Error(run.problems.join("\n"));
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS,
    show: ([example]) => showPageRead(example), tally, reach: REACH,
  });
});
