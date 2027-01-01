// An undo or redo that deletes a block: whether the server keeps a copy of
// what goes. It does when another device wrote any of it, and this tab only
// says which kind of delete it is (copy_unless).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockOp } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import { BlockAuthors } from "../test-authors";
import { batchIdOf, block, canonicalTitleOf, clientIdOf, makeSync, orderIdxOf,
         uidOf, type SyncFake } from "../test-helpers";
import { nodeSubtreePairs } from "./baseTextHash";
import { planCommand } from "./command";
import { openDraft } from "./draft";
import { backspaceAtStart, splitBlock, type EditResult } from "./edits";
import { acquireOutlineSession, trackActiveOutlineWrite,
         hearOutlineBatch, type OutlineSessionHandle } from "./outlineSessions";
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

const [TAB, OTHER] = ["tab", "other"].map(clientIdOf);

/** What the server has of the page, and the texts it last kept a copy of. */
class Server {
  readonly #authors = new BlockAuthors();
  blocks: BlockNode[] = [block("tuid-a", "first")];
  /** A block that another device moved to another page, with its subtree. */
  away: BlockNode[] = [];
  kept: string[] = [];

  take(ops: readonly BlockOp[], by: typeof TAB): void {
    this.kept = [];
    // A create of a uid that is taken has the whole batch refused.
    if (ops.some((op) => op.op === "create"
      && this.#under(op.uid).length > 0)) return;
    for (const op of ops) {
      if (!("uid" in op)) continue;
      const before = this.#under(op.uid);
      const on = findNode(this.away, op.uid) ? "away" : "blocks";
      this[on] = applyOps(this[on], [op], PAGE);
      if (this.#authors.take(op, by, before, this.#under(op.uid))) {
        this.kept.push(...before.map(([, text]) => text));
      }
    }
  }

  moveAway(uid: typeof A): void {
    this.away.push(findNode(this.blocks, uid)!);
    this.blocks = applyOps(this.blocks, [remove(uid)], PAGE);
  }

  /** The server's own rewrite, as when a page is renamed. */
  rewrite(uid: typeof A, text: string): void {
    this.blocks = applyOps(this.blocks, [update(uid, text)], PAGE);
  }

  #under(uid: typeof A) {
    const node = findNode(this.blocks, uid) ?? findNode(this.away, uid);
    return node ? nodeSubtreePairs(node) : [];
  }
}

let sync: SyncFake;
let server = new Server();
/** Off while this tab's writes are on their way. */
let online = true;
let queued: (readonly BlockOp[])[] = [];
const deliver = () => {
  online = true;
  for (const ops of queued.splice(0)) server.take(ops, TAB);
};
let handle: OutlineSessionHandle | null = null;
let notices: string[] = [];
let unregister: () => void = () => undefined;
const live = () => handle!.getSnapshot().blocks;

beforeEach(() => {
  PAGE = canonicalTitleOf(`Undo Delete ${n++}`);
  sync = makeSync();
  server = new Server();
  online = true;
  queued = [];
  const { enqueue } = sync;
  sync.enqueue = (ops, scope) => {
    const ticket = enqueue(ops, scope);
    trackActiveOutlineWrite(ticket, ops);
    if (online) server.take(ops, TAB);
    else queued.push(ops);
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
  const pending = draft && { ...openDraft(batchIdOf("draft"), draft[0],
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
const seen = (...ops: BlockOp[]) =>
  hearOutlineBatch({ client_id: OTHER, ts: 1, ops });
const elsewhere = (...ops: BlockOp[]) => {
  server.take(ops, OTHER);
  seen(...ops);
};

/** The texts that the server keeps a copy of when `press` deletes, or none. */
function deleteBy(press: typeof performUndo, uid = N): string[] {
  press(sync);
  expect(sync.sent.at(-1), "nothing was deleted").toContainEqual(
    expect.objectContaining({ op: "delete", uid }));
  return server.kept;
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
    expect(server.kept).toEqual(["goat milk"]);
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

  it("when it writes beside one that a notice's Undo put back", () => {
    elsewhere(create(N, "goat milk"));
    aside(update(N, "oat milk"));
    edit(remove(N));
    performUndo(sync);
    aside(update(N, "goat milk"));
    elsewhere(update(N, "goat milk and tea"));
    expect(deleteBy(performRedo)).toEqual(["goat milk and tea"]);
  });

  it("in a line that a redo puts back, and moved away with them since", () => {
    edit(create(N, "list"));
    elsewhere(create(B, "tea", 0, N));
    edit(remove(B));
    performUndo(sync);
    elsewhere(create(C, "milk", 0, B));
    online = false;
    performUndo(sync);
    server.moveAway(B);
    deliver();
    // Refused whole, since "tea" and "milk" are there.
    performRedo(sync);
    expect(deleteBy(performRedo, B)).toEqual(["tea", "milk"]);
    expect(server.away).toEqual([]);
  });

  it("in a line that it changed and changed back", () => {
    newLine("milk");
    elsewhere(update(N, "goat milk"));
    elsewhere(update(N, "milk"));
    performUndo(sync);
    expect(deleteBy(performUndo)).toEqual([""]);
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

  it("of a word cut here that a notice's Undo put back before the redo", () => {
    elsewhere(create(N, "goat milk"));
    aside(update(N, "oat milk"));
    edit(remove(N));
    performUndo(sync);
    aside(update(N, "goat milk"));
    expect(live().map((b) => b.text)).toEqual(["first", "goat milk"]);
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

  it.each([
    ["renamed", "buy [[Milk]] today"],
    ["deleted", "buy Oat today"],
  ])("when a page it links to was %s", (_, text) => {
    aside(update(A, "x buy [[Oat]]"));
    step((b) => splitBlock(b, PAGE, A, 2, N));
    aside(update(N, "buy [[Oat]] today"));
    // It comes as another device's change would.
    server.rewrite(N, text);
    seen(update(N, text));
    expect(deleteBy(performUndo)).toEqual([]);
  });

  it("of a line put back that another device then only moved away", () => {
    aside(create(N, "milk"));
    edit(remove(N));
    performUndo(sync);
    server.moveAway(N);
    seen(remove(N));
    expect(deleteBy(performRedo)).toEqual([]);
  });
});

describe("with no outline of the page open", () => {
  /** Undoes the making of the line once the page is left, which then reads as
   * `page`. */
  const undo = async (page: BlockNode[] | null) => {
    leave();
    await Promise.resolve();
    setHistoryPageLoader(() => (page ? Promise.resolve(page)
      : Promise.reject(new Error("offline"))));
    performUndo(sync);
    await historyIdle();
    expect(sync.sent.at(-1)).toEqual(
      [{ op: "delete", uid: N, copy_unless: "made_here" }]);
    return server.kept;
  };
  const nested = () => {
    edit(create(N, "shop"));
    aside(create(B, "milk", 0, N));
  };

  it.each<[string, () => BlockNode[] | null]>([
    ["is read", () => server.blocks],
    ["cannot be read", () => null],
    ["no longer has the block", () => []],
  ])("goes by who wrote the block when the page %s", async (_, read) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    nested();
    aside(update(N, "shop now"));
    expect(await undo(read())).toEqual([]);
  });

  it.each<[string, () => BlockNode[] | null]>([
    ["is read", () => server.blocks],
    ["cannot be read", () => null],
    ["no longer has the block", () => []],
  ])("keeps a copy of another device's when it %s", async (_, read) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    nested();
    server.take([update(N, "goat shop")], OTHER);
    expect(await undo(read())).toEqual(["goat shop", "milk"]);
  });
});
