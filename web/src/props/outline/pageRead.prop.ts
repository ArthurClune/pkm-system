// @vitest-environment jsdom
// pattern: Imperative Shell
// The page-read property: a page is opened, left and opened again, as a page
// or as a day of the journal, while this tab's writes to it are stored, kept
// in memory, delivered and refused, and another device creates, moves,
// deletes and edits, here and on other pages. Its batches arrive at any
// point, a pull can hang or fail, a refused write stays on the replica until
// its repair, and every view can refetch.
// When a read puts the page on screen, `shown` it is the page the server or
// the replica had with every waiting write on it, keys included, `edit` one
// more edit made there is stored where the editor shows it, and `empty` a
// replica that is behind never shows an empty one. `editable` only such a
// page can be edited, `read` it is on screen as soon as the replica holds
// every write, `complete` it has what other devices did once their batches
// and the pull have arrived, `settled` it is the server's once no write
// waits, `ends` it is not read for ever, and `closed` nothing is left of it
// afterwards. `repair` the outline repair ends though batches keep coming,
// and `aside` those for other pages bring no read of this one.
//
// A failure prints the seed, the path, the shrunk example and a replay line.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { pageReadArb, showPageRead, type PageReadExample } from "./pageRead";
import { runPageRead } from "./pageReadHarness";

captureFaultWarnings("outline page read");

/** Examples per gate run, for about 20 seconds: run alone, clean runs
 * measured about 400 examples a second, each rendering the view afresh, and
 * one in which another page changes doing so twice. */
export const NUM_RUNS = 8_000;
const PROPERTY_LIMIT_MS = 120_000;

const tally: Tally = new Map();
const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 30 unseeded gate runs, 2026-12-24.
  floors: {
    "a batch heard before the page is shown": 0.192,
    "a page shown from a replica that is behind": 0.058,
    "a read shown with a write waiting": 0.206,
    "a read shown with a write waiting, changed elsewhere": 0.140,
    "a refetch before the page is shown": 0.016,
    "a refused write on the replica's rows": 0.103,
    "a repair": 0.107,
    "a repair's answer sent back": 0.071,
    "a waiting line whose parent is gone": 0.067,
    "a write in memory only": 0.110,
    "an answer that comes after a later edit": 0.043,
    "another page changes while this one is read": 0.065,
    "complete while a write waits": 0.149,
    "first opened while a write waits": 0.112,
    "old blocks shown, read-only": 0.096,
    "one more edit": 0.304,
    "opened again while a write waits": 0.230,
    "the page on screen read again": 0.185,
    "the replica cannot answer": 0.122,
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
