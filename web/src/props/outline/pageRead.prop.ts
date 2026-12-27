// @vitest-environment jsdom
// pattern: Imperative Shell
// The page-read property: a page is opened, left and opened again, as a page
// or as a day of the journal, while this tab's writes to it are stored, kept
// in memory, delivered and refused, and another device creates, moves, deletes
// and edits, here and on other pages. Its batches arrive at any point, a pull
// can hang or fail, the network can go, a refused write holds up the replica
// until it is marked, and delivery until its repair ends, and every view can
// refetch. An earlier page load may have left writes, which this tab hears of
// at any point, and the replica can be lost with them on it.
// When a read puts the page on screen, `shown` it is the page the server or
// the replica had with every waiting write on it, keys included, `edit` one
// more edit made there is stored where the editor shows it, and `empty` a
// replica that is behind never shows an empty one, nor an offline one if this
// tab knows of a block on it. `editable` only such a page can be edited,
// `read` it is on screen as soon as the replica holds every write, and offline
// an empty one too unless this tab may know of a block, `complete` it has what
// other devices did once their batches and the pull have arrived, `settled` it
// is the server's once no write waits, `ends` it is not read for ever, and
// `closed` nothing is left of it afterwards. `repair` the outline repair ends
// though batches keep coming, and `aside` those for other pages bring no read
// of this one.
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
    "a batch between a read and its outline": 0.057,
    "a batch heard before the page is shown": 0.202,
    "a page on screen told of a write left": 0.066,
    "a page read before the repair of a refused write ends": 0.078,
    "a page shown from a replica that is behind": 0.098,
    "a page shown offline": 0.070,
    "a read shown with a write waiting": 0.284,
    "a read shown with a write waiting, changed elsewhere": 0.183,
    "a refetch before the page is shown": 0.012,
    "a refused write that is not marked": 0.013,
    "a repair": 0.174,
    "a repair while a write left waits": 0.022,
    "a repair's answer sent back": 0.057,
    "a waiting line whose parent is gone": 0.062,
    "a write in memory only": 0.149,
    "a write left told of while the page is read": 0.005,
    "an emptied page shown offline": 0.052,
    "an answer that comes after a later edit": 0.053,
    "another page changes while this one is read": 0.053,
    "complete while a write waits": 0.185,
    "first opened while a write waits": 0.212,
    "offline at the end": 0.067,
    "old blocks shown, read-only": 0.122,
    "one more edit": 0.315,
    "only writes left wait": 0.014,
    "opened again while a write waits": 0.248,
    "the page on screen read again": 0.238,
    "the replica cannot answer": 0.058,
    "the replica lost with a write left on it": 0.021,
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
