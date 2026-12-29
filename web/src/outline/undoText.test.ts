// Undo and redo of a text that something else changed since the edit, through
// planCommand and the real undo manager.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockNode } from "../api/payloads";
import { sha256Hex } from "../replica/sha256";
import { batchIdOf, block, canonicalTitleOf, clientIdOf, makeSync, orderIdxOf, uidOf,
         type SyncFake } from "../test-helpers";
import { pagePath } from "../paths";
import { planCommand } from "./command";
import { openDraft } from "./draft";
import { backspaceAtStart, splitBlock, type EditResult,
         type FocusTarget } from "./edits";
import { acquireOutlineSession,
         hearOutlineBatch, type OutlineSessionHandle } from "./outlineSessions";
import { historyIdle, performRedo, performUndo, recordHistory,
         registerOutlineHistory, resetHistory, setHistoryNavigator,
         setHistoryPageLoader }
  from "./undoManager";

// One each, since a page's session outlives a test by its last write.
let PAGE = canonicalTitleOf("Undo Text");
let n = 0;
const A = uidOf("tuid-a");
const DRAFT = batchIdOf("draft");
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
  notices: string[];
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
  const notices: string[] = [];
  const unregister = registerOutlineHistory(PAGE, {
    flushPending: () => true,
    applyFocus: (f) => { focus = f; },
    showNotice: (notice) => { notices.push(notice); },
    clearNotice: () => undefined,
  });
  close = () => { unregister(); handle.release(); };
  const blocks = () => handle.getSnapshot().blocks;
  return {
    sync, handle, focus: () => focus, notices,
    texts: () => blocks().map((b) => b.text),
    edit: (text, then = noop) => {
      const pre = blocks();
      const plan = planCommand(
        pre, { ...openDraft(DRAFT, A, pre[0].text), text }, then, PAGE,
        { uid: A, cursor: pre[0].text.length }, []);
      handle.applyLocal(sync.enqueue(plan.wireOps, ["page", PAGE]),
                        plan.wireOps);
      recordHistory(plan.entry!);
    },
    elsewhere: (text, uid = A) => hearOutlineBatch({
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

  it("has the server keep a changed text of a block gone from the page, "
    + "which another device may have moved", async () => {
    const page = open("milk");
    page.edit("oat milk");
    close();
    close = () => undefined;
    await Promise.resolve();
    setHistoryPageLoader(async () => []);
    performUndo(page.sync);
    await historyIdle();
    expect(page.sync.sent.at(-1)).toEqual([{
      op: "update_text", uid: A, text: "milk",
      base_text_hash: sha256Hex("oat milk"), page_title: PAGE }]);
  });

  it("and its redo hash a text moved away on what the last one left",
    async () => {
      const page = open("milk");
      page.edit("oat milk");
      close();
      close = () => undefined;
      await Promise.resolve();
      setHistoryPageLoader(async () => []);
      performUndo(page.sync);
      performRedo(page.sync);
      performUndo(page.sync);
      await historyIdle();
      expect(page.sync.sent.slice(1).flat().map((op) =>
        op.op === "update_text" && [op.text, op.base_text_hash])).toEqual([
        ["milk", sha256Hex("oat milk")], ["oat milk", sha256Hex("milk")],
        ["milk", sha256Hex("oat milk")]]);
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

const NO_UNDO = "Nothing to undo: it has changed since.";
const NO_REDO = "Nothing to redo: it has changed since.";

describe("undo of words that were changed again since", () => {
  it("leaves the later text, says so and is over", () => {
    const page = open("buy milk");
    page.edit("buy oat milk");
    page.elsewhere("buy goat milk");
    const sent = page.sync.sent.length;
    expect(performUndo(page.sync)).toBe(true);
    expect(page.texts()).toEqual(["buy goat milk"]);
    expect(page.notices).toEqual([NO_UNDO]);
    expect(page.sync.sent).toHaveLength(sent);
    expect(performUndo(page.sync)).toBe(false);
    expect(performRedo(page.sync)).toBe(false);
  });

  it("does not stop the undo of the edit before it", () => {
    const page = open("milk");
    page.edit("milk now");
    page.edit("oat milk now");
    page.elsewhere("goat milk now");
    performUndo(page.sync);
    performUndo(page.sync);
    expect(page.texts()).toEqual(["goat milk"]);
    expect(page.notices).toEqual([NO_UNDO]);
    performRedo(page.sync);
    expect(page.texts()).toEqual(["goat milk now"]);
    expect(performRedo(page.sync)).toBe(false);
  });

  it("holds for its redo, and leaves the edits after it to be redone", () => {
    const page = open("milk");
    page.edit("oat milk");
    page.edit("oat milk now");
    performUndo(page.sync);
    performUndo(page.sync);
    page.elsewhere("goat milk");
    performRedo(page.sync);
    expect(page.texts()).toEqual(["goat milk"]);
    expect(page.notices).toEqual([NO_REDO]);
    performRedo(page.sync);
    expect(page.texts()).toEqual(["goat milk now"]);
  });

  it("does none of a split when its first half was changed there", () => {
    const page = open("oat milk");
    page.edit("oat milk", (b) => splitBlock(b, PAGE, A, 3, NEW));
    page.elsewhere("oat flakes");
    const after = page.texts();
    performUndo(page.sync);
    expect(page.texts()).toEqual(after);
    expect(page.notices).toEqual([NO_UNDO]);
  });

  it("does none of a join when the joined words were changed", () => {
    const page = open("oat", "milk");
    page.edit("oat", (b) => backspaceAtStart(b, PAGE, B));
    page.elsewhere("oatcake");
    performUndo(page.sync);
    expect(page.texts()).toEqual(["oatcake"]);
    expect(page.notices).toEqual([NO_UNDO]);
  });

  it("is told on the page it brings the user to, when that was not open",
    async () => {
      const page = open("milk");
      page.edit("milk now");
      page.edit("oat milk now");
      close();
      await Promise.resolve();
      let live = "goat milk now";
      setHistoryPageLoader(async () => [at("tuid-a", live, 0)]);
      const enqueue = page.sync.enqueue;
      page.sync.enqueue = (ops, scope) => {
        live = "goat milk";
        return enqueue(ops, scope);
      };
      const paths: string[] = [];
      const clear = setHistoryNavigator((p) => { paths.push(p); });
      performUndo(page.sync);
      performUndo(page.sync);
      await historyIdle();
      expect(page.sync.sent.at(-1)).toMatchObject([{ text: "goat milk" }]);
      expect(page.sync.sent).toHaveLength(3);
      expect(paths).toEqual([pagePath(PAGE), pagePath(PAGE)]);
      const notices: string[] = [];
      close = registerOutlineHistory(PAGE, { flushPending: () => true,
        applyFocus: () => undefined, showNotice: (n) => notices.push(n),
    clearNotice: () => undefined });
      expect(notices).toEqual([NO_UNDO]);
      clear();
    });

  it("is told on the page a press right after it leads to, by name",
    async () => {
      const other = canonicalTitleOf(`${PAGE} other`);
      const entry = (title: typeof PAGE, from: string, to: string) => {
        const pre = [at("tuid-a", from, 0)];
        return planCommand(pre, { ...openDraft(DRAFT, A, from), text: to }, noop,
                           title, null, []).entry!;
      };
      recordHistory(entry(other, "tea", "black tea"));
      recordHistory(entry(PAGE, "milk", "oat milk"));
      setHistoryPageLoader(async (title) =>
        [at("tuid-a", title === PAGE ? "goat milk" : "black tea", 0)]);
      const sync = makeSync();
      performUndo(sync);
      performUndo(sync);
      await historyIdle();
      const told = (title: typeof PAGE) => {
        const notices: string[] = [];
        registerOutlineHistory(title, { flushPending: () => true,
          applyFocus: () => undefined,
          showNotice: (n) => notices.push(n),
    clearNotice: () => undefined })();
        return notices;
      };
      expect(told(other)).toEqual(
        [`Nothing to undo on "${PAGE}": it has changed since.`]);
      // Not found there some other day.
      expect(told(PAGE)).toEqual([]);
    });

  it("is told once, where the user ends up, when the next one is over too",
    async () => {
      const other = canonicalTitleOf(`${PAGE} other`);
      const entry = (title: typeof PAGE, from: string, to: string) =>
        planCommand([at("tuid-a", from, 0)], { ...openDraft(DRAFT, A, from), text: to },
                    noop, title, null, []).entry!;
      recordHistory(entry(other, "tea", "black tea"));
      recordHistory(entry(PAGE, "milk", "oat milk"));
      setHistoryPageLoader(async (title) =>
        [at("tuid-a", title === PAGE ? "goat milk" : "green tea", 0)]);
      const sync = makeSync();
      performUndo(sync);
      performUndo(sync);
      await historyIdle();
      const told = (title: typeof PAGE) => {
        const notices: string[] = [];
        registerOutlineHistory(title, { flushPending: () => true,
          applyFocus: () => undefined,
          showNotice: (n) => notices.push(n),
    clearNotice: () => undefined })();
        return notices;
      };
      expect(told(other)).toEqual([NO_UNDO]);
      expect(told(PAGE)).toEqual([]);
      expect(sync.sent).toEqual([]);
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
