// pattern: Imperative Shell
// The queue property: the op queue's recovery barrier and its lane ordering,
// driven one command at a time through queueHarness.ts and judged by
// queueModel.ts. No server: the stand-ins answer, so thousands of
// interleavings run in seconds. The alphabet splits every rule another actor
// can land inside: a POST and its answer, a repair and its success, an outline
// read and its stable point, a lost enqueue reply and the write behind a
// held gate, a recovery and each POST of its leased flush, a failed mark and
// the Retry or Discard that answers it, a worker that dies while the drain's
// read waits on it, a reset that drops what is stored, a claim on a dead page
// load's text and the call that puts it back.
//
// The tally after the property prints how often each command ran or was
// skipped by its precondition, and how often each named interleaving was
// reached.
import { afterEach, beforeEach, test, vi } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { queueCommands, QueueReport } from "./queueArbitraries";
import { type QueueCmd, runQueueExample, showCmd } from "./queueHarness";

captureFaultWarnings("sync queue");

const NUM_RUNS = 14_000;
const PROPERTY_LIMIT_MS = 60_000;

const tally: Tally = new Map();
/** Where each label must stay above its share of EXAMPLES. */
const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 30 unseeded gate runs, rounded down
  // to three places, or four where three would round to nothing. Measured
  // 2026-11-10, the mark, discard and leased-flush labels 2026-11-11. On
  // 2026-11-12, once one example in seven drew from the recovery mix
  // (queueArbitraries.ts), 30 runs of it set the floors of the rejected
  // lane entry ahead of a leased batch, and re-derived the floors of the
  // labels whose lowest count the mix took under twice their floor
  // ("discard", "discard skipped", "retryMarks skipped"); of two whose
  // lowest count was already under twice their floor and that the mix
  // lowered further ("poison released, others held", "outline stable:
  // nothing owed, poison repair failed"); and of "discard of a failed
  // mark, no repair running" once the mix's failing marks restored it.
  // 69 runs on 2027-01-01, once a mix built the banner of a failed mark, set
  // the floors of "discard", "retryMarks" and the failed and unmatched marks.
  // "lane rejected after an outline repair's onStable" counts leased lane
  // rejections too since 2026-11-12, a few per ten thousand.
  // The unload labels were measured over 30 runs on 2026-12-27, the dying
  // worker's over 65 on 2026-12-28, the reset's over 30 that day, and those
  // of the copies on the device over 30 on 2026-12-29. That day's mix of a
  // refusal under a leased flush raised what such a flush and a reset
  // reach, and 30 runs of it set their floors.
  // The examples that start with what earlier page loads left came later
  // that day, with NUM_RUNS raised so that the other mixes draw as often as
  // before. 31 runs set the floors of the put-back labels, and re-derived
  // each older floor that this left over half the lowest share. 30 runs on
  // 2026-12-30, once a page load with no replica asked for no lock that it
  // cannot use, did both again.
  // 29 runs on 2027-01-01 set that of the read that times out first.
  // No floor, under ten in some run of those 30: a reset that drops a row
  // the server acked; a put-back between the drain's read and its POST, and
  // one that fails with nothing to store.
  // Nor has a claim left with no call for want of a replica, or a late put-back
  // ahead of an edit in the lane, which the order rule passes over: fewer of
  // those is better.
  // Never reached: a mark during a repair, so no unmatched round or failed
  // mark meets a running repair here; a repair holds poison, so no
  // rejection, and so no mark, comes while it runs.
  floors: {
    "behind: a batch names a lane entry": 0.381,
    "behind: a batch passes over a lane entry with no copy": 0.025,
    "copy: a batch stored before the lane filled has none": 0.074,
    "copy: a lane entry has none": 0.098,
    "copy: a lane entry has one": 0.383,
    "copy: a lost reply behind the lane has one, its row stored": 0.049,
    "copy: a stored batch keeps its own behind the lane": 0.111,
    "desync: lane rejection": 0.031,
    "desync: local refusal": 0.214,
    "discard": 0.01,
    "discard of a failed mark, no repair running": 0.002,
    "discard skipped": 0.181,
    "discard, during a repair": 0.006,
    "drain": 0.187,
    "durable batch rejected": 0.067,
    "durable rejection while a leased flush runs": 0.01,
    "edit": 1.308,
    "holdGate": 0.169,
    "holdGate skipped": 0.031,
    "lane batch rejected": 0.027,
    "lane rejected after an outline repair's onStable": 0.002,
    "lane released, others held": 0.003,
    "leased batch posted after a rejected lane entry": 0.0006,
    "leased POST beside another": 0.016,
    "leased durable batch rejected": 0.004,
    "leased flush failed": 0.012,
    "leased flush preempted before its batch": 0.002,
    "leased flush preempted between lane entries": 0.002,
    "leased flush with a lane entry ahead": 0.007,
    "leased lane batch rejected": 0.003,
    "mark fails, no repair running": 0.007,
    "mark finds no row, no repair running": 0.007,
    "outline repair fails": 0.026,
    "outline stable: lane owed": 0.011,
    "outline stable: nothing owed": 0.068,
    "outline stable: nothing owed, poison repair failed": 0.001,
    "outlineDone": 0.017,
    "outlineDone skipped": 0.172,
    "outlineFails": 0.026,
    "outlineFails skipped": 0.161,
    "outlineStable": 0.082,
    "outlineStable skipped": 0.471,
    "lost reply: an earlier lane entry is waiting": 0.08,
    "lost reply: its row handed out behind a waiting lane entry": 0.007,
    "lost reply: the drain's read has timed out before it": 0.001,
    "lost reply: the row persists after the timeout": 0.04,
    "offline": 0.208,
    "offline skipped": 0.046,
    "online": 0.062,
    "online skipped": 0.147,
    "pauseStartup": 0.16,
    "pauseStartup skipped": 0.033,
    "poison left to a repair released by it": 0.0006,
    "poison released, others held": 0.001,
    "poison repair fails": 0.01,
    "poison repair succeeds": 0.01,
    "recovery committed leased acks": 0.0008,
    "recovery ended while lane held": 0.001,
    "recovery released, others held": 0.024,
    "recovery started over a lane POST": 0.012,
    "recoveryEnd": 0.07,
    "recoveryEnd skipped": 0.29,
    "recoveryFlush": 0.034,
    "recoveryFlush skipped": 0.403,
    "recoveryStart": 0.224,
    "recoveryStart skipped": 0.052,
    "releaseGate": 0.066,
    "releaseGate skipped": 0.317,
    "repair": 0.022,
    "repair skipped": 0.573,
    "reset discards a stored batch": 0.002,
    "reset drops a row still being sent": 0.011,
    "resetEnd": 0.018,
    "resetEnd skipped": 0.012,
    "respond": 0.34,
    "respond ack (durable)": 0.069,
    "respond ack (lane)": 0.034,
    "respond ack (leased durable)": 0.004,
    "respond ack (leased lane)": 0.001,
    "respond lostAck (durable)": 0.034,
    "respond lostAck (lane)": 0.016,
    "respond lostAck (leased durable)": 0.002,
    "respond lostAck (leased lane)": 0.0006,
    "respond netFail (durable)": 0.034,
    "respond netFail (lane)": 0.015,
    "respond netFail (leased durable)": 0.002,
    "respond netFail (leased lane)": 0.0006,
    "respond skipped": 1.188,
    "resumeStartup": 0.062,
    "resumeStartup skipped": 0.32,
    "retryMarks": 0.002,
    "retryMarks skipped": 0.19,
    "retryTimer": 0.272,
    "startup released, others held": 0.02,
    "unload: a held batch leaves the gate": 0.105,
    "unload: an edit waits for the replica": 0.383,
    "unload: a stored batch with no copy behind the lane": 0.024,
    "unload: an edit with no copy waits for the replica": 0.075,
    "unmatched round, no repair": 0.011,
    "worker dies under the drain's read, the lane waiting: an owner holds": 0.006,
    "worker dies under the drain's read, the lane waiting: offline": 0.002,
    "workerDies": 0.01,
    "answerLocks": 0.058,
    "answerLocks skipped": 0.109,
    "dismiss": 0.005,
    "dismiss skipped": 0.051,
    "late claim: of a closed tab": 0.061,
    "late claim: of a slow lock": 0.013,
    "late claim: while a POST is out": 0.034,
    "late claim: while lane is held": 0.0007,
    "late claim: while poison is held": 0.005,
    "late claim: while recovery is held": 0.027,
    "late claim: while startup is held": 0.008,
    "past": 0.12,
    "put back: a batch goes ahead of a stored row": 0.017,
    "put back: a batch the server has, its row gone": 0.008,
    "put back: a batch whose row is there": 0.023,
    "put back: a draft": 0.025,
    "put back: a refused draft is shown": 0.021,
    "put back: an edit waits for startup's claims": 0.009,
    "put back: fails, all left": 0.009,
    "put back: into the lane": 0.017,
    "put back: late, beside a waiting lane": 0.005,
    "put back: late, while a POST is out": 0.016,
    "put back: left for want of a replica": 0.021,
    "put back: startup stops waiting": 0.014,
    "put back: stored after a timeout": 0.01,
    "put back: the row being posted gets a new id": 0.0003,
    "put back: two loads in one call": 0.022,
    "slowLocks": 0.036,
    "slowLocks skipped": 0.017,
    "tabDies": 0.078,
    "tabDies skipped": 0.149,
    "tabEdit": 0.274,
    "tabEdit skipped": 0.008,
    "the next page load is given what was left": 0.052,
  },
};

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

test("the barrier holds for every owner, and the lane keeps enqueue order", async () => {
  await checkGateProperty({
    suite: "sync queue property", file: "sync/queue.prop.ts", arbs: [queueCommands],
    predicate: async (cmds: QueueCmd[]) => {
      const transcript: string[] = [];
      const findings = await runQueueExample(cmds, (key) => bump(tally, key), transcript);
      if (findings.length > 0) {
        throw new QueueReport(`${findings.join("\n")}\nran: ${transcript.join("; ")}\n` +
          `drawn: ${cmds.map(showCmd).join("; ")}`);
      }
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS, tally, reach: REACH,
    show: ([cmds]) => `counterexample: ${cmds.map(showCmd).join("; ")}`,
  });
});
