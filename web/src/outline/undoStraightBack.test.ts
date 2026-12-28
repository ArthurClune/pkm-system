// A redo straight after its undo, and an undo straight after that redo: each
// gives back what the one before it found, whoever wrote it. Through
// planCommand and the real undo manager.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BlockOp } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import type { DeliveryOutcome } from "../sync/opQueue";
import { block, canonicalTitleOf, clientIdOf, defer, makeSync, orderIdxOf, uidOf,
         type SyncFake } from "../test-helpers";
import { planCommand } from "./command";
import { backspaceAtStart, splitBlock, type EditResult,
         type FocusTarget } from "./edits";
import { acquireOutlineSession, trackActiveOutlineWrite,
         hearOutlineBatch, type OutlineSessionHandle } from "./outlineSessions";
import { applyOps } from "./tree";
import { performRedo, performUndo, recordHistory, registerOutlineHistory,
         resetHistory } from "./undoManager";

let PAGE = canonicalTitleOf("Straight Back");
let n = 0;
const [A, B, N, X] = ["tuid-a", "tuid-b", "tuid-n", "tuid-x"].map(uidOf);

let sync: SyncFake;
let handle: OutlineSessionHandle;
let focus: FocusTarget | null = null;
let notices: string[] = [];
let unregister: () => void = () => undefined;

function open(...texts: string[]): void {
  handle = acquireOutlineSession(PAGE, texts.map((text, i) =>
    block(["tuid-a", "tuid-b"][i], text, { order_idx: orderIdxOf(i) })));
  handle.setAuthoritativeLoader("editable", () => new Promise(() => undefined));
  unregister = registerOutlineHistory(PAGE, {
    flushPending: () => true, applyFocus: (f) => { focus = f; },
    showNotice: (notice) => { notices.push(notice); },
    clearNotice: () => undefined,
  });
}
const live = () => handle.getSnapshot().blocks;
const shown = (blocks: BlockNode[] = live()): unknown[] =>
  blocks.map((b) => (b.children.length > 0 ? [b.text, shown(b.children)]
    : b.text));

beforeEach(() => {
  PAGE = canonicalTitleOf(`Straight Back ${n++}`);
  sync = makeSync();
  const { enqueue } = sync;
  sync.enqueue = (ops, scope) => {
    const ticket = enqueue(ops, scope);
    trackActiveOutlineWrite(ticket, ops);
    return ticket;
  };
  notices = [];
});
afterEach(() => { unregister(); handle.release(); resetHistory(); });

const text = (uid: typeof A, to: string): BlockOp =>
  ({ op: "update_text", uid, text: to });
const create = (uid: typeof A, to: string, at = 1,
                parent: typeof A | null = null): BlockOp =>
  ({ op: "create", uid, page_title: PAGE, parent_uid: parent,
     order_idx: orderIdxOf(at), text: to });

function step(fn: (b: BlockNode[]) => EditResult,
              before: FocusTarget | null = null): void {
  const plan = planCommand(live(), null, fn, PAGE, before, []);
  handle.applyLocal(sync.enqueue(plan.wireOps, ["page", PAGE]), plan.wireOps);
  recordHistory(plan.entry!);
}
const edit = (...ops: BlockOp[]) =>
  step((b) => ({ blocks: applyOps(b, ops, PAGE), ops, focus: null }));
/** This tab's write from a query cell, which is no step. */
function aside(...ops: BlockOp[]): void {
  handle.applyLocal(sync.enqueue(ops, ["page", PAGE]), ops);
}
const elsewhere = (...ops: BlockOp[]) =>
  hearOutlineBatch({ client_id: clientIdOf("other"), ts: 1, ops });

/** Undone and redone twice: the same two pages each time. */
function backAndForth(undone: unknown[]): void {
  const found = shown();
  for (let i = 0; i < 2; i++) {
    performUndo(sync);
    expect(shown()).toEqual(undone);
    performRedo(sync);
    expect(shown()).toEqual(found);
  }
  expect(notices).toEqual([]);
}

describe("undo and redo with nothing between them", () => {
  it("give back words that both devices added at one place", () => {
    open("buy");
    edit(text(A, "buy milk"));
    elsewhere(text(A, "buy milk today"));
    backAndForth(["buy today"]);
  });

  it("give back both halves of a split that were added to", () => {
    open("one two");
    step((b) => splitBlock(b, PAGE, A, 3, N));
    elsewhere(text(A, "zero one"), text(N, " two and more"));
    backAndForth(["zero one two"]);
  });

  it("give back a join that was added to at its seam", () => {
    open("one ", "two");
    step((b) => backspaceAtStart(b, PAGE, B));
    elsewhere(text(A, "one two three"));
    backAndForth(["one  three", "two"]);
  });

  it("give back a new block as it was by then, with what is under it", () => {
    open("first");
    edit(create(N, "milk"));
    aside(text(N, "oat milk"));
    elsewhere(create(X, "and tea", 0, N));
    backAndForth(["first"]);
  });

  it("give back a deleted block as another device left it", () => {
    open("first");
    aside(create(N, "milk"));
    edit({ op: "delete", uid: N });
    performUndo(sync);
    elsewhere(text(N, "goat milk"));
    performRedo(sync);
    expect(shown()).toEqual(["first"]);
    performUndo(sync);
    expect(shown()).toEqual(["first", "goat milk"]);
  });

  it("are of the last replay, also after one of a page without the block",
    () => {
      open("buy", "first");
      edit(text(A, "buy milk"));
      elsewhere(text(A, "now buy milk today"));
      performUndo(sync);
      elsewhere({ op: "delete", uid: A });
      performRedo(sync);
      elsewhere(create(A, "now buy today", 0));
      const { length } = sync.sent;
      performUndo(sync);
      expect(sync.sent).toHaveLength(length + 1);
      expect(shown()).toEqual(["now buy today", "first"]);
      expect(notices).toEqual([]);
    });

  it("give back a paste whose second line another device deleted", () => {
    open("list ");
    edit(text(A, "list oat milk"), create(N, "rye bread"));
    elsewhere(text(A, "list oat milk today"), { op: "delete", uid: N });
    performUndo(sync);
    expect(shown()).toEqual(["list  today"]);
    performRedo(sync);
    expect(shown()).toEqual(["list oat milk today", "rye bread"]);
    performUndo(sync);
    expect(shown()).toEqual(["list  today"]);
    expect(notices).toEqual([]);
  });

  it("give back one of two texts when the other's block is gone", () => {
    open("buy", "eat");
    edit(text(A, "buy oat"), text(A, "buy oat milk"), text(B, "eat bread"));
    elsewhere(text(A, "buy oat milk today"), { op: "delete", uid: B });
    backAndForth(["buy today"]);
  });

  it("put the caret at the same words", () => {
    open("buy");
    step((b) => {
      const ops = [text(A, "buy milk")];
      return { blocks: applyOps(b, ops, PAGE), ops,
               focus: { uid: A, cursor: "buy milk".length } };
    }, { uid: A, cursor: "buy".length });
    elsewhere(text(A, "now buy milk today"));
    for (let i = 0; i < 2; i++) {
      performUndo(sync);
      expect(focus).toEqual({ uid: A, cursor: "now buy".length });
      performRedo(sync);
      expect(focus).toEqual({ uid: A, cursor: "now buy milk".length });
    }
  });
});

it("a later change is still kept by the redo", () => {
  open("buy");
  edit(text(A, "buy milk"));
  elsewhere(text(A, "buy milk today"));
  performUndo(sync);
  elsewhere(text(A, "please buy today"));
  performRedo(sync);
  expect(shown()).toEqual(["please buy milk today"]);
});

it("an edit of one text in two parts that was refused is not undone twice",
  () => {
    open("one two two");
    edit(text(A, "one new two"), text(A, "one new"));
    // What the page reads once the write is taken back.
    elsewhere(text(A, "one two two"));
    performUndo(sync);
    expect(shown()).toEqual(["one two two"]);
    expect(notices).toEqual([]);
  });

it("an undo that the server refused is not redone, and can be tried again",
  async () => {
    open("buy");
    edit(text(A, "buy milk"));
    elsewhere(text(A, "buy milk today"));
    const { enqueue } = sync;
    sync.enqueue = (ops, scope) => ({ ...enqueue(ops, scope),
      delivered: Promise.resolve({ status: "failed", error: "refused" }) });
    performUndo(sync);
    await Promise.resolve();
    await Promise.resolve();
    sync.enqueue = enqueue;
    // What the page reads once the write is taken back.
    elsewhere(text(A, "buy milk today"));
    const { length } = sync.sent;
    performRedo(sync);
    expect(sync.sent).toHaveLength(length);
    performUndo(sync);
    expect(shown()).toEqual(["buy today"]);
    performRedo(sync);
    expect(shown()).toEqual(["buy milk today"]);
    expect(notices).toEqual([]);
  });

it.each([["in order", [0, 1]], ["the redo first", [1, 0]]])(
  "an undo and its redo that were both refused can be made again: %s",
  async (_, order) => {
    open("one");
    edit(text(A, "one two"));
    edit(text(A, "one two three"));
    const { enqueue } = sync;
    const outs = [0, 1].map(() => defer<DeliveryOutcome>());
    let sent = 0;
    sync.enqueue = (ops, scope) => ({ ...enqueue(ops, scope),
                                      delivered: outs[sent++].promise });
    performUndo(sync);
    performRedo(sync);
    for (const i of order) {
      outs[i].resolve({ status: "failed", error: "refused" });
      await outs[i].promise;
      await Promise.resolve();
    }
    sync.enqueue = enqueue;
    expect(shown()).toEqual(["one two three"]);
    performUndo(sync);
    expect(shown()).toEqual(["one two"]);
    performRedo(sync);
    expect(shown()).toEqual(["one two three"]);
  });
