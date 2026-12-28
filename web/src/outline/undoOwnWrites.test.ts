// An undo on a page that no outline shows, while this tab's own writes to the
// page are out and no replica can answer, as in a second tab. It goes through
// the read the undo manager really makes, not its test seam.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockOp } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import { sha256Hex } from "../replica/sha256";
import type { DeliveryOutcome, WriteTicket } from "../sync/opQueue";
import { block, canonicalTitleOf, defer, jsonResponse, makeSync, orderIdxOf,
         pagePayload, ticketIdOf, uidOf } from "../test-helpers";
import { REFRESH_WAIT_MS } from "../api/client";
import { historyAnchors, invertOps, type HistoryEntry } from "./history";
import { acquireOutlineSession, attachActiveOutlineWriteReplay,
         trackActiveOutlineWrite } from "./outlineSessions";
import { applyOps } from "./tree";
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

it("reads again for a write made and delivered while the page is read",
  async () => {
    const sync = trackedSync();
    recordHistory({ ...edit("milk", "oat milk"),
      anchors: { ops: [{ was: "milk" }], inverse: [{ was: "oat milk" }] } });
    const { out: first } = write([textOp("oat milk")]);
    const asked = defer<void>();
    hold = () => asked.promise;
    performUndo(sync);
    await new Promise((r) => { setTimeout(r, 0); });
    // As a query cell's change to the block, which the server takes at once.
    const { out } = write([textOp("oat milk today")]);
    server = [block("tuid-a", "oat milk today", { order_idx: orderIdxOf(0) })];
    first.resolve({ status: "delivered" });
    out.resolve({ status: "delivered" });
    await new Promise((r) => { setTimeout(r, 0); });
    hold = () => Promise.resolve();
    asked.resolve();
    await historyIdle();
    expect(sync.sent[0]).toEqual(sentText("milk today", "oat milk today"));
  });

/** Moves the block at `from` to before the one at `to`, as an outline of the
 * page does, on the server too. */
function moved(from: number, to: number) {
  const last = server[server.length - 1];
  const op: BlockOp = { op: "move", uid: server[from].uid, parent_uid: null,
    order_idx: to < server.length ? server[to].order_idx
      : orderIdxOf(last.order_idx + 1) };
  const inverse = invertOps(server, PAGE, [op])!;
  recordHistory({ pageTitle: PAGE, ops: [op], inverse,
    anchors: historyAnchors(server, PAGE, [op], inverse),
    freshAssets: [], focusBefore: null, focusAfter: null });
  server = applyOps(server, [op], PAGE);
}

describe("where a waiting write places a block", () => {
  const five = () => ["a", "b", "c", "d", "e"].map((text, i) =>
    block(`tuid-${text}`, text, { order_idx: orderIdxOf(i) }));
  const order = () => server.map((b) => b.text).join("");

  it.each([
    ["b up, then b down", [1, 0], [0, 2]],
    ["b up, then d down", [1, 0], [3, 5]],
    ["d up, then b down", [3, 2], [1, 3]],
    ["e to the top, then a to the end", [4, 0], [1, 5]],
  ])("undoes %s when the server has taken it and not said so",
    async (_, one, two) => {
      server = five();
      moved(one[0], one[1]);
      moved(two[0], two[1]);
      const sync = trackedSync();
      const { enqueue } = sync;
      sync.enqueue = (ops, scope) => {
        const ticket = enqueue(ops, scope);
        const out = outs.at(-1)!;
        server = applyOps(server, [...ops], PAGE);
        setTimeout(() => { out.resolve({ status: "delivered" }); }, 5);
        return ticket;
      };
      performUndo(sync);
      performUndo(sync);
      await historyIdle();
      expect(order()).toBe("abcde");
    });

  it.each<[string, BlockOp]>([
    ["creates", { op: "create", uid: B, page_title: PAGE, parent_uid: null,
                  order_idx: orderIdxOf(0), text: "tea" }],
    ["moves", { op: "move", uid: B, parent_uid: null,
                order_idx: orderIdxOf(0) }],
    ["deletes", { op: "delete", uid: B }],
  ])("waits, while it can, for one that %s", async (_, op) => {
    vi.useFakeTimers();
    try {
      const sync = trackedSync();
      recordHistory(edit("milk", "oat milk"));
      const { out } = write([op, textOp("oat milk")]);
      server = [block("tuid-a", "older", { order_idx: orderIdxOf(0) })];
      performUndo(sync);
      await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS - 1);
      expect(fetch).not.toHaveBeenCalled();
      server = [block("tuid-a", "oat milk", { order_idx: orderIdxOf(1) })];
      out.resolve({ status: "delivered" });
      await vi.advanceTimersByTimeAsync(0);
      expect(sync.sent).toEqual([sentText("milk", "oat milk")]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts it on the answer when it is not delivered in that time",
    async () => {
      vi.useFakeTimers();
      try {
        const sync = trackedSync();
        recordHistory(edit("milk", "oat milk"));
        write([{ op: "delete", uid: B }, textOp("oat milk")]);
        server = [block("tuid-a", "older", { order_idx: orderIdxOf(0) })];
        performUndo(sync);
        await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS);
        expect(sync.sent).toEqual([sentText("milk", "oat milk")]);
      } finally {
        vi.useRealTimers();
      }
    });

  it("reads again when it is delivered while that answer is out", async () => {
    vi.useFakeTimers();
    try {
      server = five();
      moved(1, 0);
      moved(0, 2);
      const sync = trackedSync();
      performUndo(sync);
      await vi.advanceTimersByTimeAsync(0);
      const asked = defer<void>();
      hold = () => asked.promise;
      performUndo(sync);
      server = applyOps(server, sync.sent[0], PAGE);
      await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS);
      expect(sync.sent).toHaveLength(1);
      outs[0].resolve({ status: "delivered" });
      hold = () => Promise.resolve();
      asked.resolve();
      await vi.advanceTimersByTimeAsync(0);
      server = applyOps(server, sync.sent[1], PAGE);
      expect(order()).toBe("abcde");
    } finally {
      vi.useRealTimers();
    }
  });
});
