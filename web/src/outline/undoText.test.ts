// Undo and redo of a text that something else changed since the edit, through
// planCommand and the real undo manager.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockNode } from "../api/payloads";
import { sha256Hex } from "../replica/sha256";
import { block, canonicalTitleOf, clientIdOf, makeSync, orderIdxOf, uidOf,
         type SyncFake } from "../test-helpers";
import { planCommand } from "./command";
import { openDraft } from "./draft";
import { backspaceAtStart, splitBlock, type EditResult,
         type FocusTarget } from "./edits";
import { acquireOutlineSession,
         type OutlineSessionHandle } from "./outlineSessions";
import { historyIdle, performRedo, performUndo, recordHistory,
         registerOutlineHistory, resetHistory, setHistoryPageLoader }
  from "./undoManager";

// One each, since a page's session outlives a test by its last write.
let PAGE = canonicalTitleOf("Undo Text");
let n = 0;
const A = uidOf("tuid-a");
const B = uidOf("tuid-b");
const NEW = uidOf("tuid-new");

const at = (raw: string, text: string, i: number) =>
  block(raw, text, { order_idx: orderIdxOf(i) });
const noop = (blocks: BlockNode[]): EditResult =>
  ({ blocks, ops: [], focus: null });

let close: () => void = () => undefined;
beforeEach(() => { PAGE = canonicalTitleOf(`Undo Text ${n++}`); });
afterEach(() => { close(); resetHistory(); });

interface Open {
  sync: SyncFake;
  handle: OutlineSessionHandle;
  focus(): FocusTarget | null;
  texts(): string[];
  /** Types `text` over a block, with `then` in the same step. */
  edit(text: string, then?: (b: BlockNode[]) => EditResult): void;
  /** Another device's write. */
  elsewhere(text: string, uid?: typeof A): void;
}

function open(...texts: string[]): Open {
  const sync = makeSync();
  const handle = acquireOutlineSession(
    PAGE, texts.map((t, i) => at(i === 0 ? "tuid-a" : "tuid-b", t, i)));
  handle.setAuthoritativeLoader("editable", () => new Promise(() => undefined));
  let focus: FocusTarget | null = null;
  const unregister = registerOutlineHistory(PAGE, {
    flushPending: () => true,
    applyFocus: (f) => { focus = f; },
    showNotice: () => undefined,
  });
  close = () => { unregister(); handle.release(); };
  const blocks = () => handle.getSnapshot().blocks;
  return {
    sync, handle, focus: () => focus,
    texts: () => blocks().map((b) => b.text),
    edit: (text, then = noop) => {
      const pre = blocks();
      const plan = planCommand(
        pre, { ...openDraft(A, pre[0].text), text }, then, PAGE,
        { uid: A, cursor: pre[0].text.length }, []);
      handle.applyLocal(sync.enqueue(plan.wireOps, ["page", PAGE]),
                        plan.wireOps);
      recordHistory(plan.entry!);
    },
    elsewhere: (text, uid = A) => handle.applyRemote({
      client_id: clientIdOf("other"), ts: 1,
      ops: [{ op: "update_text", uid, text }],
    }),
  };
}

describe("undo of a text changed since", () => {
  it("leaves a tick that was taken back meanwhile", () => {
    const page = open("{{DONE}} milk");
    page.edit("{{DONE}} oat milk");
    page.elsewhere("{{TODO}} oat milk");
    performUndo(page.sync);
    expect(page.texts()).toEqual(["{{TODO}} milk"]);
    expect(page.sync.sent.at(-1)).toEqual([{
      op: "update_text", uid: A, text: "{{TODO}} milk",
      base_text_hash: sha256Hex("{{TODO}} oat milk"), page_title: PAGE }]);
  });

  it("and its redo keep what came between them", () => {
    const page = open("{{TODO}} milk");
    page.edit("{{TODO}} oat milk");
    page.elsewhere("{{TODO}} oat milk and tea");
    performUndo(page.sync);
    expect(page.texts()).toEqual(["{{TODO}} milk and tea"]);
    page.elsewhere("{{DONE}} milk and tea");
    performRedo(page.sync);
    expect(page.texts()).toEqual(["{{DONE}} oat milk and tea"]);
    performUndo(page.sync);
    expect(page.texts()).toEqual(["{{DONE}} milk and tea"]);
  });

  it("puts the caret at the words it was at", () => {
    const page = open("{{TODO}} milk");
    page.edit("{{TODO}} oat milk");
    page.elsewhere("{{TODO | due: 2026-12-28}} oat milk now");
    performUndo(page.sync);
    expect(page.focus()).toEqual(
      { uid: A, cursor: "{{TODO | due: 2026-12-28}} milk".length });
  });

  it("of a split joins the half that was changed", () => {
    const page = open("{{TODO}} oat milk");
    page.edit("{{TODO}} oat milk today",
              (b) => splitBlock(b, PAGE, A, "{{TODO}} oat".length, NEW));
    page.elsewhere("{{DONE}} oat");
    performUndo(page.sync);
    expect(page.texts()).toEqual(["{{DONE}} oat milk"]);
  });

  it("of a join gives back both blocks, with the change", () => {
    const page = open("{{TODO}} oat", "milk");
    page.edit("{{TODO}} oat ", (b) => backspaceAtStart(b, PAGE, B));
    expect(page.texts()).toEqual(["{{TODO}} oat milk"]);
    page.elsewhere("{{DONE}} oat milk");
    performUndo(page.sync);
    expect(page.texts()).toEqual(["{{DONE}} oat", "milk"]);
  });

  it("goes by the page as read when no outline shows it", async () => {
    const page = open("{{TODO}} milk");
    page.edit("{{TODO}} oat milk");
    close();
    close = () => undefined;
    await Promise.resolve();
    setHistoryPageLoader(async () => [at("tuid-a", "{{DONE}} oat milk", 0)]);
    performUndo(page.sync);
    await historyIdle();
    expect(page.sync.sent.at(-1)).toEqual([{
      op: "update_text", uid: A, text: "{{DONE}} milk",
      base_text_hash: sha256Hex("{{DONE}} oat milk"), page_title: PAGE }]);
  });

  it("of a block that is gone sends what it always has", async () => {
    const page = open("milk");
    page.edit("oat milk");
    close();
    close = () => undefined;
    await Promise.resolve();
    setHistoryPageLoader(async () => []);
    performUndo(page.sync);
    await historyIdle();
    expect(page.sync.sent.at(-1)).toEqual(
      [{ op: "update_text", uid: A, text: "milk" }]);
  });

  it("has the server keep a changed text when the page can't be read",
    async () => {
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      const page = open("milk");
      page.edit("oat milk");
      close();
      close = () => undefined;
      await Promise.resolve();
      setHistoryPageLoader(async () => { throw new Error("no"); });
      performUndo(page.sync);
      await historyIdle();
      expect(page.sync.sent.at(-1)).toEqual([{
        op: "update_text", uid: A, text: "milk",
        base_text_hash: sha256Hex("oat milk"), page_title: PAGE }]);
      expect(warned).toHaveBeenCalledOnce();
      warned.mockRestore();
    });
});

describe("with nothing changed since", () => {
  it.each([
    ["words", "{{TODO}} milk", "{{TODO}} oat  milk\n- x", noop],
    ["typed text and a split", "one two", "one two three",
     (b: BlockNode[]) => splitBlock(b, PAGE, A, 4, NEW)],
    ["all of it cleared", "one two", "", noop],
    ["input-method text", "\u65e5\u672c", "\u65e5\u672c\u8a9e\ud83d\ude00",
     noop],
  ])("undo and redo give %s back exactly", (_, from, to, then) => {
    const page = open(from);
    page.edit(to, then);
    const after = page.texts();
    performUndo(page.sync);
    expect(page.texts()).toEqual([from]);
    expect(page.focus()).toEqual({ uid: A, cursor: from.length });
    performRedo(page.sync);
    expect(page.texts()).toEqual(after);
  });
});
