// @vitest-environment jsdom
// pattern: Imperative Shell
// The page-read property: a page is opened, left and opened again, as a page
// or as a day of the journal, while this tab's writes to it are stored, kept
// in memory, delivered and refused, and another device creates, moves, deletes
// and edits, here and on other pages. Its batches arrive at any point, a pull
// can hang or fail, the network can go, with or without the socket showing it,
// a refused write holds up the replica until it is marked, and delivery until
// its repair ends, and every view can refetch. An earlier page load may have
// left writes, which this tab hears of at any point, and the replica can be
// lost with them on it. This device may have made the page itself.
// When a read puts the page on screen, `shown` it is the page the server or
// the replica had with every waiting write on it, keys included, `edit` one
// more edit made there is stored where the editor shows it, and `empty` a
// replica that is behind never shows an empty one, nor an offline one if this
// tab knows of a block on it. `editable` only such a page can be edited, and
// one on screen can be until it is left,
// `read` it is on screen as soon as the replica holds every write, and offline
// an empty one too unless this tab may know of a block, `complete` it has what
// other devices did, and nothing that is gone, once their batches and the pull
// have arrived, `settled` it is the server's once no write waits, `ends` it is
// not read for ever, and `closed` nothing is left of it afterwards. `kept` the
// page of a replica that is behind or offline replaces one on screen only for a
// write an earlier page load left, and takes no block away that such a write
// does not. `template` a page that may lack blocks is refused one, unless this
// device made it and knows of no block, while a page read in full is not.
// `repair` the outline repair ends though batches keep coming, and `aside`
// those for other pages bring no read of this one.
//
// A failure prints the seed, the path, the shrunk example and a replay line.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { pageReadArb, showPageRead, type PageReadExample } from "./pageRead";
import { runPageRead } from "./pageReadHarness";

captureFaultWarnings("outline page read");

/** Examples per gate run, for about 25 seconds: run alone, clean runs
 * measured about 300 examples a second, each rendering the view afresh, and
 * one in which another page changes doing so twice. */
export const NUM_RUNS = 8_000;
const PROPERTY_LIMIT_MS = 120_000;

const tally: Tally = new Map();
const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 30 unseeded gate runs, 2026-12-27.
  floors: {
    "a batch between a read and its outline": 0.050,
    "a batch heard before the page is shown": 0.246,
    "a page made here shown offline": 0.080,
    "a page made here that another device wrote on": 0.004,
    "a page on screen told of a write left": 0.074,
    "a page read again after a wait": 0.081,
    "a page read before the repair of a refused write ends": 0.096,
    "a page shown from a replica that is behind": 0.082,
    "a page shown offline": 0.138,
    "a page that may lack blocks on screen": 0.152,
    "a read shown with a write waiting": 0.311,
    "a read shown with a write waiting, changed elsewhere": 0.201,
    "a refetch before the page is shown": 0.029,
    "a refused write that is not marked": 0.013,
    "a repair": 0.147,
    "a repair finds nothing of a page on screen": 0.007,
    "a repair while a write left waits": 0.017,
    "a repair's answer sent back": 0.043,
    "a waiting line whose parent is gone": 0.047,
    "a write in memory only": 0.119,
    "a write left told of while the page is read": 0.003,
    "an answer that comes after a later edit": 0.044,
    "an emptied page shown offline": 0.051,
    "another page changes while this one is read": 0.041,
    "complete while a write waits": 0.218,
    "first opened while a write waits": 0.197,
    "offline at the end": 0.096,
    "old blocks shown, read-only": 0.169,
    "one more edit": 0.307,
    "only writes left wait": 0.025,
    "opened again while a write waits": 0.287,
    "the page on screen read again": 0.261,
    "the replica answers for a page on screen": 0.154,
    "the replica cannot answer": 0.058,
    "the replica lost with a write left on it": 0.017,
    "the replica's page shown for a write left": 0.007,
    "the server out of reach at the end": 0.028,
    "writes left on a page shown offline": 0.019,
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
