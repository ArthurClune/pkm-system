// An undo on a page that no outline shows, while this tab's own writes to the
// page are out and no replica can answer, as in a second tab. It goes through
// the read the undo manager really makes, not its test seam.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BlockOp } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import { sha256Hex } from "../replica/sha256";
import type { DeliveryOutcome, WriteTicket } from "../sync/opQueue";
import { block, canonicalTitleOf, defer, jsonResponse, makeSync, orderIdxOf,
         pagePayload, ticketIdOf, uidOf } from "../test-helpers";
import type { HistoryEntry } from "./history";
import { acquireOutlineSession, attachActiveOutlineWriteReplay,
         trackActiveOutlineWrite } from "./outlineSessions";
import { historyIdle, performRedo, performUndo, recordHistory,
         resetHistory } from "./undoManager";

const PAGE = canonicalTitleOf("Own Writes");
const A = uidOf("tuid-a");
const B = uidOf("tuid-b");

const edit = (from: string, to: string, uid = A): HistoryEntry => ({
  pageTitle: PAGE,
  ops: [{ op: "update_text", uid, text: to }],
  inverse: [{ op: "update_text", uid, text: from }],
  anchors: { ops: [null], inverse: [null] },
  freshAssets: [], focusBefore: null, focusAfter: null,
});
const textOp = (text: string, uid = A): BlockOp =>
  ({ op: "update_text", uid, text });
const sentText = (text: string, over: string, uid = A) =>
  [{ op: "update_text", uid, text, base_text_hash: sha256Hex(over),
     page_title: PAGE }];

let server: BlockNode[];
/** Runs before the server answers a page read. */
let hold: () => Promise<void>;
let outs: ReturnType<typeof defer<DeliveryOutcome>>[];
let n = 0;

/** A write of this tab's to the page that the server does not have yet. */
function write(ops: BlockOp[]) {
  const out = defer<DeliveryOutcome>();
  outs.push(out);
  const ticket: WriteTicket = {
    id: ticketIdOf(`undo-own-${n++}`), scope: ["page", PAGE],
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
    delivered: out.promise,
  };
  trackActiveOutlineWrite(ticket, ops);
  return { ticket, out };
}

/** As the app's queue does: each batch counts as out once it is sent. */
function trackedSync() {
  const sync = makeSync();
  const { enqueue } = sync;
  sync.enqueue = (ops, scope) => {
    const { ticket } = write(ops);
    enqueue(ops, scope);
    return ticket;
  };
  return sync;
}

beforeEach(() => {
  server = [block("tuid-a", "oat milk", { order_idx: orderIdxOf(0) })];
  hold = () => Promise.resolve();
  outs = [];
  vi.stubGlobal("fetch", vi.fn(async () => {
    const answer = structuredClone(server);
    await hold();
    return jsonResponse(pagePayload(PAGE, answer));
  }));
});
afterEach(async () => {
  for (const out of outs) out.resolve({ status: "delivered" });
  await Promise.resolve();
  resetHistory();
  vi.unstubAllGlobals();
});

it("is hashed on the text its own write leaves, which the server lacks",
  async () => {
    const sync = trackedSync();
    recordHistory(edit("milk", "oat milk"));
    write([textOp("oat milk!")]);
    performUndo(sync);
    await historyIdle();
    expect(sync.sent[0]).toMatchObject(
      [{ base_text_hash: sha256Hex("oat milk!") }]);
  });

it("does not wait for the write to be delivered", async () => {
  vi.useFakeTimers();
  try {
    const sync = trackedSync();
    recordHistory(edit("milk", "oat milk"));
    write([textOp("oat milk")]);
    performUndo(sync);
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.sent).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("pressed twice undoes two edits, the second on what the first left",
  async () => {
    const sync = trackedSync();
    recordHistory(edit("milk", "cow milk"));
    recordHistory(edit("cow milk", "oat milk"));
    write([textOp("oat milk")]);
    performUndo(sync);
    performUndo(sync);
    await historyIdle();
    expect(sync.sent).toEqual(
      [sentText("cow milk", "oat milk"), sentText("milk", "cow milk")]);
    performUndo(sync);
    await historyIdle();
    expect(sync.sent).toHaveLength(2);
  });

it("then a redo is hashed on what the undo leaves", async () => {
  const sync = trackedSync();
  recordHistory(edit("milk", "oat milk"));
  performUndo(sync);
  performRedo(sync);
  await historyIdle();
  expect(sync.sent[1]).toEqual(sentText("oat milk", "milk"));
});

it("leaves out a write refused before the page is read", async () => {
  const sync = trackedSync();
  recordHistory(edit("milk", "oat milk"));
  const { out } = write([textOp("oat milk!")]);
  const asked = defer<void>();
  hold = () => asked.promise;
  performUndo(sync);
  out.resolve({ status: "failed", error: "no" });
  await Promise.resolve();
  asked.resolve();
  await historyIdle();
  expect(sync.sent[0]).toEqual(sentText("milk", "oat milk"));
});

it("keeps a write delivered while the page was read, which the answer may lack",
  async () => {
    const sync = trackedSync();
    recordHistory(edit("milk", "oat milk"));
    const { out } = write([textOp("oat milk")]);
    server = [block("tuid-a", "older", { order_idx: orderIdxOf(0) })];
    const asked = defer<void>();
    hold = () => asked.promise;
    performUndo(sync);
    out.resolve({ status: "delivered" });
    await Promise.resolve();
    asked.resolve();
    await historyIdle();
    expect(sync.sent[0]).toEqual(sentText("milk", "oat milk"));
  });

it("knows the text of a block dragged here from another page", async () => {
  const sync = trackedSync();
  const { ticket } = write([{ op: "move", uid: B, parent_uid: null,
    order_idx: orderIdxOf(1), page_title: PAGE }]);
  attachActiveOutlineWriteReplay(ticket, PAGE, [{ type: "insert-subtree",
    node: block("tuid-b", "oats", { order_idx: orderIdxOf(1) }),
    parentUid: null, orderIdx: orderIdxOf(1) }]);
  recordHistory(edit("oat", "oats", B));
  performUndo(sync);
  await historyIdle();
  expect(sync.sent[0]).toEqual(sentText("oat", "oats", B));
});

it("goes to the page's session when it is opened while the page is read",
  async () => {
    const sync = trackedSync();
    recordHistory(edit("milk", "oat milk"));
    write([textOp("oat milk")]);
    const asked = defer<void>();
    hold = () => asked.promise;
    performUndo(sync);
    const handle = acquireOutlineSession(PAGE,
      [block("tuid-a", "oat milk", { order_idx: orderIdxOf(0) })]);
    asked.resolve();
    await historyIdle();
    expect(handle.getSnapshot().blocks[0].text).toBe("milk");
    expect(sync.sent).toEqual([sentText("milk", "oat milk")]);
    handle.release();
  });
