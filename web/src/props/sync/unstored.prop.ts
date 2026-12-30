// pattern: Imperative Shell
// The unstored-text property: text typed but not yet stored survives its page,
// whichever page load puts it back, against the real server. Two tabs of one
// browser and a second device take a random sequence of edits, deaths and
// faults (unstoredCommands.ts), then one more page load brings everything to
// rest and unstoredHarness.ts says what is wrong. The queue's own transitions
// for a put-back are queue.prop.ts's; here the replica, the store, the locks
// and the session are real.
import { afterAll, beforeAll, test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { connectServer } from "./serverControl";
import { showUnstored, unstoredCommands } from "./unstoredCommands";
import { shortenClaimLimit, shownTranscript, unstoredExamples, type UnstoredExamples }
  from "./unstoredHarness";

captureFaultWarnings("unstored text");

const NUM_RUNS = 700;
const PROPERTY_LIMIT_MS = 240_000;

const tally: Tally = new Map();
// Each floor is half the lowest share over 32 unseeded runs of this generator
// on 2026-12-29, rounded down to three decimals.
// Provisional, from a few runs each: those of the page loads without a replica,
// of a page load that dies in its put-back, and of a page that loses its lock.
// No floor, under ten in some run, so half of it is noise:
//   "a draft and the batch it stood in for land"
//   "hidden, passed over: a pending edit goes on top"
//   "hidden, passed over: moved under a pending delete"
//   "left out of the order rule: a batch with no copy after one taken from
//     its page"
//   "left out of the order rule: a live page's draft after its batch"
//   "left out of the order rule: a stand-in draft after a later batch"
//   "online"
//   "put back: its page load dies first, stored"
// "left, passed over: a put-back failed" has none either: fewer is better.
// The "skipped" labels have none, since skipping less is no loss of reach.
const REACH: Reach = {
  per: EXAMPLES,
  floors: {
    "a batch is overtaken by a later one": 0.007,
    "a batch with no copy dies with its page": 0.041,
    "a draft from before the lock was lost, typed into": 0.07,
    "a draft is put back": 0.057,
    "a draft with no copy as the lock was lost, kept later": 0.01,
    "a draft's copy stands in for its batch": 0.037,
    "a live page's draft and the batch that sent it land": 0.01,
    "a live page's draft is put back": 0.06,
    "a live page's text is put back by the other tab": 0.07,
    "a refused draft is shown": 0.025,
    "a window leaves queued a batch whose rows are to come": 0.01,
    "ackedAhead": 0.01,
    "answerLocks": 0.008,
    "as typed: but for what the replica filled in": 0.1,
    "bad": 0.014,
    "close": 0.08,
    "dies between a batch's copy and its draft's going": 0.043,
    "edit": 0.294,
    "edit before the page's own lock": 0.012,
    "edit with the storage full": 0.12,
    "editThenDie": 0.189,
    "fault": 0.16,
    "flush": 0.172,
    "late claim during: nothing": 0.012,
    "late claim during: poison": 0.011,
    "late claim during: post": 0.012,
    "late claim during: pull": 0.012,
    "late claim during: recovery": 0.027,
    "lateClaim": 0.092,
    "leftToBare": 0.03,
    "lockLost": 0.08,
    "loseLock": 0.06,
    "offline": 0.067,
    "open": 0.139,
    "openThenDie": 0.077,
    "otherDelete": 0.07,
    "otherEdit": 0.177,
    "otherRename": 0.065,
    "page load with something to put back": 0.342,
    "pull": 0.032,
    "put back: a batch of several ops": 0.1,
    "put back: a batch with its position": 0.1,
    "put back: ahead of a stored row": 0.092,
    "put back: beside one the server has acked": 0.01,
    "put back: fails": 0.015,
    "put back: into the lane": 0.01,
    "put back: its page load dies first, not stored": 0.003,
    "put back: its row is there": 0.1,
    "put back: late": 0.369,
    "put back: left for a page load with a replica": 0.03,
    "put back: named by a sync payload": 0.067,
    "put back: no replica": 0.02,
    "put back: only the replica knows of a later one": 0.01,
    "put back: stored after a timeout": 0.031,
    "put back: the server has it, its row gone": 0.063,
    "shortWindows": 0.01,
    "show": 0.05,
    "shown again without its lock": 0.08,
    "slowLocks": 0.05,
    "startup stops waiting for the locks": 0.017,
    "storedBehind": 0.105,
    "tab dies": 0.747,
    "tab dies, its worker at once": 0.395,
    "type": 0.139,
  },
};

let examples: UnstoredExamples;
let restoreTimers = (): void => undefined;
beforeAll(async () => {
  examples = unstoredExamples(await connectServer());
  restoreTimers = shortenClaimLimit();
});
afterAll(() => { restoreTimers(); });

test("what a page load kept lands once, whichever page load puts it back", async () => {
  await checkGateProperty({
    suite: "unstored text property", file: "sync/unstored.prop.ts", arbs: [unstoredCommands],
    predicate: async (cmds) => {
      const { findings, transcript } = await examples.run(cmds, (key) => bump(tally, key));
      if (findings.length > 0) {
        throw new Error(`${findings.join("\n")}\n${shownTranscript(transcript)}`);
      }
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS, tally, reach: REACH,
    show: ([cmds]) => `counterexample: ${cmds.map(showUnstored).join("; ")}`,
    settle: () => examples.stop(),
  });
});
