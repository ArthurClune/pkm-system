// pattern: Functional Core
// The queue property's command alphabet (queueHarness.ts runs it). Edits
// carry their fate with them: how the worker's write goes, whether the queue
// or the replica refuses it, whether the server rejects it, and whether the
// device's storage has room for its copy. Each other
// command answers, holds or releases one thing the queue is waiting on. An
// example may start with what earlier page loads left (queuePast.ts), and
// then has other tabs and the lock service to answer for too.
import * as fc from "fast-check";
import type { QueueCmd, Respond } from "./queueHarness";
import type { Fate, Mark, Persist, Refusal } from "./queueModel";
import type { EditKind, PastEdit, PastLoadDraw } from "./queuePast";

/** What a failing example throws: the model's findings and the commands. */
export class QueueReport extends Error {
  override name = "QueueReport";
}

const edit: fc.Arbitrary<QueueCmd> = fc.record({
  persist: fc.oneof(
    { weight: 3, arbitrary: fc.constant<Persist>("ok") },
    { weight: 2, arbitrary: fc.constant<Persist>("writeFails") },
    { weight: 2, arbitrary: fc.constant<Persist>("lostReply") },
  ),
  refusal: fc.oneof(
    { weight: 6, arbitrary: fc.constant<Refusal>("none") },
    { weight: 2, arbitrary: fc.constantFrom<Refusal>("overLimit", "replicaRejected") },
  ),
  // One in three: a lane rejection needs a bad batch whose write failed.
  bad: fc.nat({ max: 2 }).map((n) => n === 0),
  // Read only for a bad batch's durable mark.
  mark: fc.oneof(
    { weight: 6, arbitrary: fc.constant<Mark>("ok") },
    { weight: 1, arbitrary: fc.constantFrom<Mark>("fails", "unmatched") },
  ),
  full: fc.nat({ max: 3 }).map((n) => n === 0),
}).map((drawn) => ({ t: "edit", ...drawn }));

type Simple = Exclude<QueueCmd["t"],
  "edit" | "respond" | "repair" | "workerDies" | "past" | "tabEdit" | "tabDies">;
const simple = (t: Simple) =>
  fc.constant<QueueCmd>({ t } as QueueCmd);

export const queueCommand: fc.Arbitrary<QueueCmd> = fc.oneof(
  { weight: 6, arbitrary: edit },
  { weight: 8, arbitrary: fc.constantFrom<Respond>("ack", "ack", "lostAck", "netFail")
      .map((kind): QueueCmd => ({ t: "respond", kind })) },
  { weight: 1, arbitrary: simple("offline") },
  { weight: 1, arbitrary: simple("online") },
  { weight: 1, arbitrary: simple("pauseStartup") },
  { weight: 2, arbitrary: simple("resumeStartup") },
  { weight: 1, arbitrary: simple("recoveryStart") },
  { weight: 2, arbitrary: simple("recoveryEnd") },
  { weight: 1, arbitrary: simple("holdGate") },
  { weight: 2, arbitrary: simple("releaseGate") },
  { weight: 3, arbitrary: fc.boolean().map((ok): QueueCmd => ({ t: "repair", ok })) },
  { weight: 3, arbitrary: simple("outlineStable") },
  { weight: 1, arbitrary: simple("outlineFails") },
  { weight: 1, arbitrary: simple("outlineDone") },
  { weight: 1, arbitrary: simple("retryTimer") },
  { weight: 1, arbitrary: simple("drain") },
  { weight: 1, arbitrary: simple("retryMarks") },
  { weight: 1, arbitrary: simple("discard") },
  { weight: 2, arbitrary: simple("recoveryFlush") },
);

const fixedEdit = (persist: Persist, bad: boolean): fc.Arbitrary<QueueCmd> =>
  fc.constant<QueueCmd>({ t: "edit", persist, refusal: "none", bad, mark: "ok", full: false });

// A recovery's leased flush meets a rejected lane entry ahead of its row only
// when the drain never posted that entry: it needs a bad lane-only edit, a
// durable edit behind it, and a recovery, all before the drain runs. The mix
// above draws that a few times in ten thousand, so some examples start
// offline and draw from this mix instead. It adds little to the other
// labels: their shares fall to about the six in seven examples the mix
// above still draws, which is why queueCommands gives the mix above a
// weight of 6 to this mix's 1, and no less. Its bad durable edits draw
// failed and unmatched marks often, because a Discard of a failed mark is
// rare in either mix.
const recoveryCommand: fc.Arbitrary<QueueCmd> = fc.oneof(
  { weight: 2, arbitrary: edit },
  { weight: 2, arbitrary: fixedEdit("ok", false) },
  { weight: 4, arbitrary: fixedEdit("writeFails", true) },
  { weight: 2, arbitrary: fc.constantFrom<Mark>("ok", "ok", "fails", "unmatched")
      .map((mark): QueueCmd =>
        ({ t: "edit", persist: "ok", refusal: "none", bad: true, mark, full: false })) },
  { weight: 6, arbitrary: fc.constantFrom<Respond>("ack", "ack", "lostAck", "netFail")
      .map((kind): QueueCmd => ({ t: "respond", kind })) },
  { weight: 1, arbitrary: simple("offline") },
  { weight: 2, arbitrary: simple("online") },
  { weight: 1, arbitrary: simple("pauseStartup") },
  { weight: 2, arbitrary: simple("resumeStartup") },
  { weight: 3, arbitrary: simple("recoveryStart") },
  { weight: 1, arbitrary: simple("recoveryEnd") },
  { weight: 1, arbitrary: simple("resetEnd") },
  { weight: 1, arbitrary: simple("holdGate") },
  { weight: 2, arbitrary: simple("releaseGate") },
  { weight: 4, arbitrary: fc.boolean().map((ok): QueueCmd => ({ t: "repair", ok })) },
  { weight: 2, arbitrary: simple("outlineStable") },
  { weight: 1, arbitrary: simple("outlineFails") },
  { weight: 1, arbitrary: simple("outlineDone") },
  { weight: 1, arbitrary: simple("retryTimer") },
  { weight: 1, arbitrary: simple("drain") },
  { weight: 1, arbitrary: simple("retryMarks") },
  { weight: 1, arbitrary: simple("discard") },
  { weight: 4, arbitrary: simple("recoveryFlush") },
);

// A worker that dies while the drain waits on its read, with an entry in the
// lane and something newly in the drain's way, takes this sequence in order,
// which neither mix above would draw. A dead worker ends most of what the
// other labels count, so only this mix kills it, and it is drawn seldom.
const fewCommands = fc.array(queueCommand, { maxLength: 2 });
const deathCommands: fc.Arbitrary<QueueCmd[]> = fc.tuple(
  fewCommands,
  fc.constantFrom<Persist>("writeFails", "lostReply"),
  fewCommands,
  fc.constantFrom<QueueCmd>({ t: "recoveryStart" }, { t: "pauseStartup" }, { t: "offline" }),
  fc.array(queueCommand, { maxLength: 20 }),
).map(([before, persist, between, blocker, after]): QueueCmd[] => [
  { t: "offline" }, ...before,
  { t: "edit", persist, refusal: "none", bad: false, mark: "ok", full: false },
  { t: "holdGate" }, { t: "online" }, ...between, blocker, { t: "workerDies" }, ...after,
]);

// A drain's POST refused while a leased flush has the first of two lane
// entries out. The flush posts the oldest row first, so the refused one has
// to be gone by then, dropped by a reset while its POST was out, and the
// mixes above almost never draw that.
const drawnEdit = (persist: Persist, bad: boolean): QueueCmd =>
  ({ t: "edit", persist, refusal: "none", bad, mark: "ok", full: false });
const refusedUnderFlushCommands: fc.Arbitrary<QueueCmd[]> = fc.tuple(
  fc.constantFrom<Persist>("writeFails", "lostReply"),
  fc.boolean(),
  fewCommands,
  fc.constantFrom<Respond>("ack", "ack", "lostAck", "netFail"),
  fc.array(queueCommand, { maxLength: 20 }),
).map(([persist, bad, between, kind, after]): QueueCmd[] => [
  drawnEdit("ok", true), { t: "recoveryStart" }, { t: "resetEnd" },
  drawnEdit(persist, bad), drawnEdit("writeFails", false), drawnEdit("ok", false),
  ...between, { t: "recoveryStart" }, { t: "recoveryFlush" },
  { t: "respond", kind: "ack" }, { t: "respond", kind }, ...after,
]);

// The banner of a mark that failed, then its Discard or Retry. It takes a
// batch stored and refused by the server, a mark that fails, and the press
// before anything else clears the banner, which the mixes above draw about
// once in a thousand.
const failedMarkCommands: fc.Arbitrary<QueueCmd[]> = fc.tuple(
  fewCommands,
  fc.constantFrom<Mark>("fails", "unmatched"),
  fewCommands,
  fc.constantFrom<QueueCmd>({ t: "discard" }, { t: "retryMarks" }),
  fc.array(queueCommand, { maxLength: 20 }),
).map(([before, mark, between, press, after]): QueueCmd[] => [
  ...before,
  { t: "edit", persist: "ok", refusal: "none", bad: true, mark, full: false },
  { t: "respond", kind: "ack" }, ...between, press, ...after,
]);

const editKind: fc.Arbitrary<EditKind> = fc.oneof(
  { weight: 6, arbitrary: fc.constant<EditKind>("batch") },
  { weight: 3, arbitrary: fc.constantFrom<EditKind>("flushed", "draft") },
  { weight: 2, arbitrary: fc.constantFrom<EditKind>("refused", "nothing") },
);
const fate: fc.Arbitrary<Fate> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Fate>("ok") },
  { weight: 1, arbitrary: fc.constantFrom<Fate>("lostReply", "writeFails") },
);
const seldom = fc.nat({ max: 3 }).map((n) => n === 0);
const pastEdit: fc.Arbitrary<PastEdit> = fc.record({
  kind: editKind, stored: fc.boolean(), heard: fc.boolean(), bad: seldom,
});
const pastLoad: fc.Arbitrary<PastLoadDraw> = fc.record({
  replica: fc.nat({ max: 3 }).map((n) => n !== 0),
  sent: fc.oneof({ weight: 3, arbitrary: fc.constant(0) },
                 { weight: 1, arbitrary: fc.integer({ min: 1, max: 3 }) }),
  fate,
  edits: fc.array(pastEdit, { minLength: 1, maxLength: 5 }),
});

// What earlier page loads left, put back while the rest goes on. Commands
// that open a hold come nearly as often as those that end one, since a late
// claim is of interest while something holds the queue.
const pastCommand: fc.Arbitrary<QueueCmd> = fc.oneof(
  { weight: 12, arbitrary: queueCommand },
  { weight: 2, arbitrary: simple("recoveryStart") },
  { weight: 1, arbitrary: simple("slowLocks") },
  { weight: 3, arbitrary: simple("answerLocks") },
  { weight: 2, arbitrary: simple("retryTimer") },
  { weight: 1, arbitrary: simple("dismiss") },
  { weight: 5, arbitrary: fc.record({
      t: fc.constant("tabEdit" as const), tab: fc.nat({ max: 1 }), kind: editKind, bad: seldom }) },
  { weight: 4, arbitrary: fc.record({
      t: fc.constant("tabDies" as const), tab: fc.nat({ max: 1 }), fate }) },
);
const pastCommands: fc.Arbitrary<QueueCmd[]> = fc.tuple(
  fc.record({
    t: fc.constant("past" as const),
    loads: fc.array(pastLoad, { maxLength: 3 }),
    unusable: seldom,
    slow: fc.boolean(),
  }),
  fc.array(pastCommand, { maxLength: 30, size: "max" }),
).map(([past, cmds]): QueueCmd[] => [past, ...cmds]);

export const queueCommands: fc.Arbitrary<QueueCmd[]> = fc.oneof(
  { weight: 24, arbitrary: fc.array(queueCommand, { minLength: 1, maxLength: 40, size: "max" }) },
  { weight: 4, arbitrary: fc.array(recoveryCommand, { minLength: 1, maxLength: 40, size: "max" })
      .map((cmds): QueueCmd[] => [{ t: "offline" }, ...cmds]) },
  { weight: 1, arbitrary: deathCommands },
  { weight: 1, arbitrary: refusedUnderFlushCommands },
  { weight: 1, arbitrary: failedMarkCommands },
  { weight: 10, arbitrary: pastCommands },
);
