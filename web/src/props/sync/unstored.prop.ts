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
// Each floor is half the lowest share over 52 unseeded runs of this generator
// on 2026-12-30, rounded down to three decimals. A late claim during a recovery
// or a poison repair was counted more loosely in the first 23, so those two
// floors are from the other 29.
// That of "a window names a batch behind a pending one, its rows to come" is
// from 29 later runs, since the label is newer.
// No floor, under ten in some run, so half of it is noise:
//   "a draft and the batch it stood in for land"
//   "hidden, passed over: a pending edit goes on top"
//   "hidden, passed over: deleted by a batch the window names"
//   "hidden, passed over: moved under a pending delete"
//   "hidden, asked for: moved out by a batch whose rows are to come": none in
//     any run, and unstoredTeeth.prop.ts reaches it
//   "left out of the order rule: a batch with no copy after one taken from
//     its page"
//   "left out of the order rule: a live page's draft after its batch"
//   "left out of the order rule: a stand-in draft after a later batch"
//   "online"
//   "put back: its page load dies first, not stored"
//   "put back: its page load dies first, stored"
// "left, passed over: a put-back failed" has none either: fewer is better.
// The "skipped" labels have none, since skipping less is no loss of reach.
const REACH: Reach = {
  per: EXAMPLES,
  floors: {
    "a batch is overtaken by a later one": 0.042,
    "a batch with no copy dies with its page": 0.041,
    "a draft from before the lock was lost, typed into": 0.046,
    "a draft is put back": 0.103,
    "a draft with no copy as the lock was lost, kept later": 0.011,
    "a draft's copy stands in for its batch": 0.024,
    "a live page's draft and the batch that sent it land": 0.008,
    "a live page's draft is put back": 0.04,
    "a live page's text is put back by the other tab": 0.072,
    "a refused draft is shown": 0.028,
    "a window names a batch behind a pending one, its rows to come": 0.041,
    "ackedAhead": 0.048,
    "answerLocks": 0.009,
    "as typed: but for what the replica filled in": 0.27,
    "bad": 0.01,
    "close": 0.061,
    "dies between a batch's copy and its draft's going": 0.037,
    "edit": 0.24,
    "edit before the page's own lock": 0.035,
    "edit with the storage full": 0.198,
    "editThenDie": 0.149,
    "fault": 0.114,
    "flush": 0.141,
    "late claim during: nothing": 0.009,
    "late claim during: poison": 0.008,
    "late claim during: post": 0.009,
    "late claim during: pull": 0.01,
    "late claim during: recovery": 0.022,
    "lateClaim": 0.077,
    "leftToBare": 0.046,
    "lockLost": 0.072,
    "loseLock": 0.052,
    "offline": 0.054,
    "open": 0.099,
    "openThenDie": 0.05,
    "otherDelete": 0.061,
    "otherEdit": 0.139,
    "otherRename": 0.047,
    "page load with something to put back": 0.533,
    "pull": 0.022,
    "put back: a batch of several ops": 0.69,
    "put back: a batch with its position": 1.146,
    "put back: ahead of a stored row": 0.127,
    "put back: beside one the server has acked": 0.032,
    "put back: fails": 0.066,
    "put back: into the lane": 0.011,
    "put back: its row is there": 0.078,
    "put back: late": 0.452,
    "put back: left for a page load with a replica": 0.051,
    "put back: named by a sync payload": 0.104,
    "put back: no replica": 0.07,
    "put back: only the replica knows of a later one": 0.075,
    "put back: stored after a timeout": 0.022,
    "put back: the server has it, its row gone": 0.136,
    "shortWindows": 0.045,
    "show": 0.06,
    "shown again without its lock": 0.079,
    "slowLocks": 0.038,
    "startup stops waiting for the locks": 0.01,
    "storedBehind": 0.087,
    "tab dies": 0.771,
    "tab dies, its worker at once": 0.6,
    "type": 0.11,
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
