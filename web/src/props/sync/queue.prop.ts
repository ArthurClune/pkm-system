// pattern: Imperative Shell
// The queue property: the op queue's recovery barrier and its lane ordering,
// driven one command at a time through queueHarness.ts and judged by
// queueModel.ts. No server: the stand-ins answer, so thousands of
// interleavings run in seconds. The alphabet splits every rule another actor
// can land inside: a POST and its answer, a repair and its success, an outline
// read and its stable point, a lost enqueue reply and the write behind a
// held gate, a recovery and each POST of its leased flush, a failed mark and
// the Retry or Discard that answers it, a worker that dies while the drain's
// read waits on it, a reset that drops what is stored.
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

const NUM_RUNS = 10_000;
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
  // "lane rejected after an outline repair's onStable" counts leased lane
  // rejections too since 2026-11-12, a few per ten thousand.
  // The unload labels were measured over 30 runs on 2026-12-27, the dying
  // worker's over 65 on 2026-12-28, the reset's over 30 that day, and those
  // of the copies on the device over 30 on 2026-12-29. That day's mix of a
  // refusal under a leased flush raised what such a flush and a reset
  // reach, and 30 runs of it set their floors.
  // No floor, under ten in some run of those 30: a reset that drops a row
  // the server acked.
  // Never reached: a mark during a repair, so no unmatched round or failed
  // mark meets a running repair here; a repair holds poison, so no
  // rejection, and so no mark, comes while it runs.
  floors: {
    "copy: a batch stored before the lane filled has none": 0.099,
    "copy: a lane entry has none": 0.118,
    "copy: a lane entry has one": 0.439,
    "copy: a lost reply behind the lane has one, its row stored": 0.063,
    "copy: a stored batch keeps its own behind the lane": 0.138,
    "desync: lane rejection": 0.031,
    "desync: local refusal": 0.345,
    "discard": 0.009,
    "discard of a failed mark, no repair running": 0.0007,
    "discard skipped": 0.228,
    "discard, during a repair": 0.01,
    "drain": 0.274,
    "durable batch rejected": 0.074,
    "durable rejection while a leased flush runs": 0.014,
    "edit": 1.661,
    "holdGate": 0.222,
    "holdGate skipped": 0.049,
    "lane batch rejected": 0.031,
    "lane rejected after an outline repair's onStable": 0.003,
    "lane released, others held": 0.003,
    "leased batch posted after a rejected lane entry": 0.0009,
    "leased POST beside another": 0.019,
    "leased durable batch rejected": 0.005,
    "leased flush failed": 0.015,
    "leased flush preempted before its batch": 0.002,
    "leased flush preempted between lane entries": 0.003,
    "leased flush with a lane entry ahead": 0.01,
    "leased lane batch rejected": 0.004,
    "mark fails, no repair running": 0.003,
    "mark finds no row, no repair running": 0.003,
    "outline repair fails": 0.044,
    "outline stable: lane owed": 0.015,
    "outline stable: nothing owed": 0.117,
    "outline stable: nothing owed, poison repair failed": 0.001,
    "outlineDone": 0.035,
    "outlineDone skipped": 0.238,
    "outlineFails": 0.044,
    "outlineFails skipped": 0.23,
    "outlineStable": 0.137,
    "outlineStable skipped": 0.691,
    "lost reply: an earlier lane entry is waiting": 0.133,
    "lost reply: its row handed out behind a waiting lane entry": 0.013,
    "lost reply: the row persists after the timeout": 0.06,
    "offline": 0.209,
    "offline skipped": 0.06,
    "online": 0.062,
    "online skipped": 0.21,
    "pauseStartup": 0.223,
    "pauseStartup skipped": 0.05,
    "poison left to a repair released by it": 0.001,
    "poison released, others held": 0.001,
    "poison repair fails": 0.02,
    "poison repair succeeds": 0.02,
    "recovery committed leased acks": 0.0008,
    "recovery ended while lane held": 0.002,
    "recovery released, others held": 0.033,
    "recovery started over a lane POST": 0.014,
    "recoveryEnd": 0.104,
    "recoveryEnd skipped": 0.448,
    "recoveryFlush": 0.039,
    "recoveryFlush skipped": 0.476,
    "recoveryStart": 0.224,
    "recoveryStart skipped": 0.052,
    "releaseGate": 0.104,
    "releaseGate skipped": 0.441,
    "repair": 0.041,
    "repair skipped": 0.787,
    "reset discards a stored batch": 0.003,
    "reset drops a row still being sent": 0.015,
    "resetEnd": 0.023,
    "resetEnd skipped": 0.017,
    "respond": 0.407,
    "respond ack (durable)": 0.091,
    "respond ack (lane)": 0.052,
    "respond ack (leased durable)": 0.006,
    "respond ack (leased lane)": 0.002,
    "respond lostAck (durable)": 0.045,
    "respond lostAck (lane)": 0.025,
    "respond lostAck (leased durable)": 0.002,
    "respond lostAck (leased lane)": 0.001,
    "respond netFail (durable)": 0.046,
    "respond netFail (lane)": 0.025,
    "respond netFail (leased durable)": 0.002,
    "respond netFail (leased lane)": 0.0006,
    "respond skipped": 1.818,
    "resumeStartup": 0.105,
    "resumeStartup skipped": 0.449,
    "retryMarks": 0.0007,
    "retryMarks skipped": 0.239,
    "retryTimer": 0.272,
    "startup released, others held": 0.032,
    "unload: a held batch leaves the gate": 0.136,
    "unload: an edit waits for the replica": 0.499,
    "unload: a stored batch with no copy behind the lane": 0.032,
    "unload: an edit with no copy waits for the replica": 0.092,
    "unmatched round, no repair": 0.003,
    "worker dies under the drain's read, the lane waiting: an owner holds": 0.008,
    "worker dies under the drain's read, the lane waiting: offline": 0.003,
    "workerDies": 0.014,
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
