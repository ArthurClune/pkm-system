// An undo or redo that deletes a block: whether the server is told that the
// block holds words which this tab's own steps did not put there, and so keeps
// a copy of them. It does that when base_subtree_hash is not of what it has.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockOp } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import { subtreeHash } from "../replica/subtreeHash";
import { block, canonicalTitleOf, clientIdOf, makeSync, orderIdxOf,
         rawTitleOf, uidOf, type SyncFake } from "../test-helpers";
import { nodeSubtreePairs } from "./baseTextHash";
import { planCommand } from "./command";
import { openDraft } from "./draft";
import { backspaceAtStart, splitBlock, type EditResult } from "./edits";
import { acquireOutlineSession, trackActiveOutlineWrite,
         hearOutlineBatch, type OutlineSessionHandle } from "./outlineSessions";
import { noteRetitledHere } from "./ownWrites";
import { applyOps, findNode } from "./tree";
import { historyIdle, performRedo, performUndo, recordHistory,
         registerOutlineHistory, resetHistory,
         setHistoryPageLoader } from "./undoManager";

let PAGE = canonicalTitleOf("Undo Delete");
let n = 0;
const [A, B, C, N] = ["tuid-a", "tuid-b", "tuid-c", "tuid-n"].map(uidOf);

const update = (uid: typeof A, text: string): BlockOp =>
  ({ op: "update_text", uid, text });
const create = (uid: typeof A, text: string, at = 1,
                parent: typeof A | null = null): BlockOp =>
  ({ op: "create", uid, page_title: PAGE, parent_uid: parent,
     order_idx: orderIdxOf(at), text });
const remove = (uid: typeof A): BlockOp => ({ op: "delete", uid });

let sync: SyncFake;
let handle: OutlineSessionHandle | null = null;
let notices: string[] = [];
let unregister: () => void = () => undefined;
const live = () => handle!.getSnapshot().blocks;

beforeEach(() => {
  PAGE = canonicalTitleOf(`Undo Delete ${n++}`);
  sync = makeSync();
  const { enqueue } = sync;
  sync.enqueue = (ops, scope) => {
    const ticket = enqueue(ops, scope);
    trackActiveOutlineWrite(ticket, ops);
    return ticket;
  };
  notices = [];
  handle = acquireOutlineSession(PAGE, [block("tuid-a", "first")]);
  handle.setAuthoritativeLoader("editable", () => new Promise(() => undefined));
  unregister = registerOutlineHistory(PAGE, {
    flushPending: () => true, applyFocus: () => undefined,
    showNotice: (notice) => { notices.push(notice); },
    clearNotice: () => undefined,
  });
});
const leave = () => { unregister(); handle?.release(); handle = null; };
afterEach(() => { leave(); resetHistory(); vi.restoreAllMocks(); });

/** A step in the outline, with `draft` typed over a block in the same step. */
function step(fn: (b: BlockNode[]) => EditResult,
              draft: [typeof A, string] | null = null): void {
  const pre = live();
  const pending = draft && { ...openDraft(draft[0],
    findNode(pre, draft[0])!.text), text: draft[1] };
  const plan = planCommand(pre, pending, fn, PAGE, null, []);
  handle!.applyLocal(sync.enqueue(plan.wireOps, ["page", PAGE]), plan.wireOps);
  recordHistory(plan.entry!);
}
const edit = (...ops: BlockOp[]) =>
  step((b) => ({ blocks: applyOps(b, ops, PAGE), ops, focus: null }));
/** This tab's write from a list or a query cell: history does not have it. */
function aside(...ops: BlockOp[]): void {
  handle!.applyLocal(sync.enqueue(ops, ["page", PAGE]), ops);
}
const elsewhere = (...ops: BlockOp[]) =>
  hearOutlineBatch({ client_id: clientIdOf("other"), ts: 1, ops });

/** The delete that `press` sends, with the blocks it takes on the server. */
function deleteBy(press: typeof performUndo, uid = N) {
  const before = live();
  press(sync);
  const batch = sync.sent.at(-1)!;
  const at = batch.findIndex((op) => op.op === "delete" && op.uid === uid);
  expect(at, "nothing was deleted").toBeGreaterThanOrEqual(0);
  return judge(batch, at, before);
}
/** The texts that the server keeps a copy of, or none. */
function judge(batch: readonly BlockOp[], at: number,
               before: BlockNode[]): string[] {
  const op = batch[at];
  if (op.op !== "delete") throw new Error("not a delete");
  const root = findNode(applyOps(before, batch.slice(0, at), PAGE), op.uid)!;
  const pairs = nodeSubtreePairs(root);
  const same = op.base_subtree_hash == null
    || op.base_subtree_hash === subtreeHash(pairs);
  return same ? [] : pairs.map(([, text]) => text);
}

/** A new line, typed in as a person does. */
function newLine(text: string): void {
  edit(create(N, ""));
  edit(update(N, text));
}

describe("keeps a copy of another device's words", () => {
  it("in a new line whose typing cannot be undone", () => {
    newLine("buy oat milk");
    elsewhere(update(N, "buy goat milk"));
    performUndo(sync);
    expect(live().map((b) => b.text)).toEqual(["first", "buy goat milk"]);
    expect(deleteBy(performUndo)).toEqual(["buy goat milk"]);
  });

  it("beside the words that the undo took out", () => {
    newLine("milk");
    elsewhere(update(N, "milk and tea"));
    performUndo(sync);
    expect(deleteBy(performUndo)).toEqual([" and tea"]);
  });

  it("in a block it put under the new one", () => {
    newLine("shop");
    elsewhere(create(B, "tea", 0, N));
    performUndo(sync);
    expect(deleteBy(performUndo)).toEqual(["", "tea"]);
  });

  it("in a block that this step put under the new one", () => {
    edit(create(N, "shop"), create(B, "milk", 0, N));
    elsewhere(update(B, "goat milk"));
    performUndo(sync);
    const batch = sync.sent.at(-1)!;
    const before = applyOps([block("tuid-a", "first")],
      [create(N, "shop"), create(B, "goat milk", 0, N)], PAGE);
    expect(batch.flatMap((_, i) => judge(batch, i, before)))
      .toEqual(["goat milk"]);
  });

  it("in the second half of a split", () => {
    aside(update(A, "one two"));
    step((b) => splitBlock(b, PAGE, A, 3, N));
    elsewhere(update(N, " two and more"));
    expect(deleteBy(performUndo)).toEqual([" two and more"]);
    expect(live().map((b) => b.text)).toEqual(["one two"]);
  });

  it("in a block that a redo deletes again", () => {
    aside(create(N, "shop"), create(B, "milk", 0, N));
    edit(remove(N));
    performUndo(sync);
    elsewhere(update(B, "goat milk"));
    expect(deleteBy(performRedo)).toEqual(["shop", "goat milk"]);
  });

  it("in the second of two blocks that a redo joins again", () => {
    aside(create(N, "milk"));
    step((b) => backspaceAtStart(b, PAGE, N));
    performUndo(sync);
    elsewhere(update(N, "goat milk"));
    expect(deleteBy(performRedo)).toEqual(["goat milk"]);
    expect(live().map((b) => b.text)).toEqual(["firstmilk"]);
  });

  it("when this tab has edited them since", () => {
    newLine("milk");
    elsewhere(update(N, "milk and tea"));
    edit(update(N, "milk and tea now"));
    for (let i = 0; i < 2; i++) performUndo(sync);
    expect(deleteBy(performUndo)).toEqual([" and tea"]);
  });

  it("when this tab has cut them out and put them back", () => {
    newLine("oat milk");
    elsewhere(update(N, "oat milk and tea"));
    edit(update(N, "oat milk"));
    for (let i = 0; i < 2; i++) performUndo(sync);
    expect(live().map((b) => b.text)).toEqual(["first", " and tea"]);
    expect(deleteBy(performUndo)).toEqual([" and tea"]);
  });

  it("when this tab has deleted them and put them back", () => {
    newLine("oat milk");
    elsewhere(update(N, "goat milk"), create(B, "tea", 0, N));
    edit(remove(N));
    performUndo(sync);
    performUndo(sync);
    expect(deleteBy(performUndo)).toEqual(["goat milk", "tea"]);
  });

  it("when an older block of the page was dragged under it", () => {
    newLine("shop");
    aside({ op: "move", uid: A, parent_uid: N, order_idx: orderIdxOf(0) });
    performUndo(sync);
    expect(deleteBy(performUndo)).toEqual(["", "first"]);
  });
});

it("of a split deletes nothing when the first half was changed again", () => {
  aside(update(A, "one two"));
  step((b) => splitBlock(b, PAGE, A, 3, N));
  elsewhere(update(A, "one and more"), update(N, " two today"));
  const { length } = sync.sent;
  performUndo(sync);
  expect(sync.sent).toHaveLength(length);
  expect(live().map((b) => b.text)).toEqual(["one and more", " two today"]);
  expect(notices).toEqual(["Nothing to undo: it has changed since."]);
});

describe("keeps no copy", () => {
  it("of an empty line, or of one typed in and undone", () => {
    newLine("milk");
    performUndo(sync);
    expect(deleteBy(performUndo)).toEqual([]);
  });

  it("however often it is undone and redone", () => {
    newLine("milk");
    for (let i = 0; i < 3; i++) {
      performUndo(sync);
      expect(deleteBy(performUndo)).toEqual([]);
      performRedo(sync);
      performRedo(sync);
    }
  });

  it("of what this tab wrote from a list or a query cell", () => {
    newLine("{{TODO}} milk");
    aside(update(N, "{{DONE}} milk"));
    aside(create(B, "Status:: Read", 0, N));
    aside(update(B, "Status:: Unread"));
    performUndo(sync);
    expect(deleteBy(performUndo)).toEqual([]);
  });

  it("of words undone beside what this tab wrote from a list", () => {
    newLine("{{TODO}} milk");
    edit(update(N, "{{TODO}} oat milk"));
    aside(update(N, "{{DONE}} oat milk"));
    performUndo(sync);
    expect(live().map((b) => b.text)).toEqual(["first", "{{DONE}} milk"]);
    // Refused, since the list changed the marker that this typed.
    performUndo(sync);
    expect(deleteBy(performUndo)).toEqual([]);
  });

  it("of a line made, edited and deleted, all undone and made again", () => {
    newLine("milk");
    edit(update(N, "oat milk"));
    edit(remove(N));
    for (let i = 0; i < 4; i++) performUndo(sync);
    for (let i = 0; i < 3; i++) performRedo(sync);
    expect(deleteBy(performRedo)).toEqual([]);
  });

  it("of a split", () => {
    aside(update(A, "one two"));
    step((b) => splitBlock(b, PAGE, A, 3, N));
    aside(update(N, " two three"));
    expect(deleteBy(performUndo)).toEqual([]);
  });

  it("of a deleted block that a redo deletes again", () => {
    elsewhere(create(N, "theirs"), create(B, "milk", 0, N));
    edit(remove(N));
    performUndo(sync);
    aside(update(B, "oat milk"));
    expect(deleteBy(performRedo)).toEqual([]);
  });

  it("of a draft that was saved with the delete", () => {
    elsewhere(create(N, "theirs"));
    step((b) => ({ blocks: applyOps(b, [remove(N)], PAGE), ops: [remove(N)],
                   focus: null }), [N, "theirs and mine"]);
    performUndo(sync);
    expect(deleteBy(performRedo)).toEqual([]);
  });

  it("when another device only moved or removed what is under it", () => {
    edit(create(N, "shop"));
    edit(create(B, "milk", 0, N));
    edit(create(C, "tea", 1, N));
    elsewhere({ op: "move", uid: C, parent_uid: N, order_idx: orderIdxOf(0) },
              remove(B));
    performUndo(sync);
    performUndo(sync);
    expect(deleteBy(performUndo)).toEqual([]);
  });

  it.each<[string, string | null, string]>([
    ["renamed", "Milk", "buy [[Milk]] today"],
    ["deleted", null, "buy Oat today"],
  ])("when a page it links to was %s from this tab", (_, to, text) => {
    aside(update(A, "x buy [[Oat]]"));
    step((b) => splitBlock(b, PAGE, A, 2, N));
    aside(update(N, "buy [[Oat]] today"));
    // The server changes the text, so it comes as another device's would.
    noteRetitledHere(rawTitleOf("Oat"), to === null ? null : rawTitleOf(to));
    elsewhere(update(N, text));
    expect(deleteBy(performUndo)).toEqual([]);
  });

  it("when another device put its words back as they were", () => {
    newLine("milk");
    elsewhere(update(N, "goat milk"));
    elsewhere(update(N, "milk"));
    performUndo(sync);
    expect(deleteBy(performUndo)).toEqual([]);
  });
});

describe("with no outline of the page open", () => {
  const seen = (text: string) => applyOps([block("tuid-a", "first")],
    [create(N, text), create(B, "milk", 0, N)], PAGE);
  const undo = async (page: BlockNode[] | null) => {
    leave();
    await Promise.resolve();
    setHistoryPageLoader(() => (page ? Promise.resolve(page)
      : Promise.reject(new Error("offline"))));
    performUndo(sync);
    await historyIdle();
    return sync.sent.at(-1)!;
  };
  const nested = () => {
    edit(create(N, "shop"));
    aside(create(B, "milk", 0, N));
  };

  it("keeps no copy of its own words, and one of another device's", async () => {
    nested();
    const page = seen("shop");
    expect(judge(await undo(page), 0, page)).toEqual([]);
  });
  it("keeps a copy of another device's", async () => {
    nested();
    const page = seen("goat shop");
    expect(judge(await undo(page), 0, page)).toEqual(["goat shop", "milk"]);
  });
  it.each<[string, BlockNode[] | null]>([
    ["cannot be read", null], ["no longer has the block", []],
  ])("goes by what this tab wrote when the page %s", async (_, page) => {
    if (page === null) vi.spyOn(console, "warn").mockImplementation(() => {});
    nested();
    aside(update(N, "shop now"));
    const batch = await undo(page);
    expect(batch[0]).toHaveProperty("base_subtree_hash");
    expect(judge(batch, 0, seen("shop now"))).toEqual([]);
    expect(judge(batch, 0, seen("goat shop"))).toEqual(["goat shop", "milk"]);
  });
});
