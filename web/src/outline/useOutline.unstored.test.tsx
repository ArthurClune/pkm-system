// The copy of a draft on the device: the real provider, session, queue and
// store under one outline, over a localStorage that outlives the page load.
// The replica never answers an enqueue unless a test says so, so a batch's
// own entry stays to be seen.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DroppedDraftNotice } from "../components/DroppedDraftNotice";
import type { CanonicalTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { PutBackBatch, Replica } from "../replica/client";
import { sha256Hex } from "../replica/sha256";
import { memReplica } from "../sync/memReplica";
import { SyncProvider } from "../sync/SyncProvider";
import { ownerOf, parseEntry, planPutBack, type BatchEntry, type DraftEntry,
         type Entry } from "../sync/unstoredCore";
import { createUnstoredStore, type EntryStorage } from "../sync/unstoredStore";
import { block, canonicalTitleOf, clientIdOf, confirmYes, fakeUnstoredEnv,
         orderIdxOf, typeInto, uidOf, type FakeUnstoredEnv }
  from "../test-helpers";
import { resetDroppedDrafts } from "./droppedDrafts";
import { hearOutlineBatch } from "./outlineSessions";
import { resetHistory } from "./undoManager";
import { useOutline, type Outline } from "./useOutline";

const app = vi.hoisted(() => ({ store: null as unknown }));
vi.mock("../sync/appUnstored", () => ({
  get appUnstored() { return app.store; },
}));

// One title a test: a write that is never answered keeps its page's tree.
let pages = 0;
let PAGE = canonicalTitleOf("Unstored Drafts");
const newPage = () => {
  PAGE = canonicalTitleOf(`Unstored Drafts ${pages += 1}`);
};
const A = uidOf("tuid-a");
const B = uidOf("tuid-b");
const turn = () => act(async () => {
  await new Promise((done) => { setTimeout(done, 0); });
});

let env: FakeUnstoredEnv;
beforeEach(() => {
  newPage();
  env = fakeUnstoredEnv();
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));
});
afterEach(() => {
  cleanup(); // an outline that goes can drop its draft
  resetDroppedDrafts();
  resetHistory();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const entries = (): Entry[] => {
  const found: Entry[] = [];
  for (let i = 0; i < env.storage.length; i++) {
    const key = env.storage.key(i) ?? "";
    const entry = ownerOf(key) === null ? null
      : parseEntry(env.storage.getItem(key));
    if (entry !== null) found.push(entry);
  }
  return found;
};
const drafts = (): DraftEntry[] =>
  entries().filter((e) => e.kind === "draft");
const batches = (): BatchEntry[] =>
  entries().filter((e) => e.kind === "batch");
/** The texts a page load after this one would send. */
const comesBack = (): string[] =>
  planPutBack([entries()], true).plan.batches.flatMap(({ ops }) =>
    ops.flatMap((op) => (op.op === "update_text" ? [op.text] : [])));

function Harness({ title, onReady }: {
  title: CanonicalTitle; onReady: (o: Outline) => void;
}) {
  const outline = useOutline(title, [
    block(A, "one", { order_idx: orderIdxOf(0) }),
    block(B, "two", { order_idx: orderIdxOf(1) }),
  ], confirmYes);
  useEffect(() => onReady(outline));
  return null;
}

interface PageOptions {
  /** Stands between the store and the shared storage. */
  through?: (storage: EntryStorage) => EntryStorage;
  over?: Partial<Replica>;
  /** Another outline of the page, as in the sidebar. */
  beside?: (o: Outline) => void;
  /** Type before the page load's lock is granted. */
  early?: boolean;
}

/** One page load of the app, showing the page. */
async function load(name: string, options: PageOptions = {}) {
  const owner = clientIdOf(name);
  const tab = env.tab(owner);
  app.store = createUnstoredStore({
    ...tab, storage: options.through?.(tab.storage) ?? tab.storage });
  if (options.early !== true) await turn();
  const replica = memReplica({
    enqueue: () => new Promise(() => undefined), ...options.over });
  let outline!: Outline;
  let renders = 0;
  const tree = (shown: CanonicalTitle | null) => (
    <SyncProvider replica={replica}>
      {shown !== null && <Harness title={shown}
        onReady={(o) => { outline = o; renders += 1; }} />}
      {options.beside && <Harness title={PAGE} onReady={options.beside} />}
      <DroppedDraftNotice />
    </SyncProvider>);
  const view = render(tree(PAGE));
  if (options.early !== true) await turn();
  return {
    outline: () => outline,
    renders: () => renders,
    type: (text: string, held?: boolean) =>
      act(() => typeInto(outline, A, text, held)),
    pending: () => outline.handlers.pendingDraft(A)?.text ?? null,
    show: (title: CanonicalTitle | null) => act(() => { view.rerender(tree(title)); }),
    end: () => { env.kill(owner); view.unmount(); },
  };
}

function unloadAsks(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  act(() => { window.dispatchEvent(event); });
  return event.defaultPrevented;
}

const elsewhere = (...ops: BlockOp[]) => act(() => hearOutlineBatch(
  { client_id: clientIdOf("other"), ts: 1, ops }));

describe("while the user types", () => {
  it.each([
    ["a line", ["o", "on", "on the way"], false],
    ["a half-typed link", ["see [[H", "see [[Half", "see [[Half ti"], true],
  ])("each keystroke in %s is on the device at once", async (_, texts, held) => {
    const { type } = await load("here");
    const ids = texts.map((text) => {
      type(text, held);
      expect(drafts()).toMatchObject(
        [{ uid: A, text, base: "one", pageTitle: PAGE }]);
      expect(batches()).toEqual([]);
      return drafts()[0].id;
    });
    expect(new Set(ids).size).toBe(1);
  });

  it("a keystroke renders nothing more", async () => {
    const { type, renders } = await load("here");
    const before = renders();
    type("on");
    type("on ");
    expect(drafts()).toMatchObject([{ text: "on " }]);
    expect(renders()).toBe(before);
  });

  it("the base is the text it was typed over, whatever the tree holds since",
  async () => {
    const { type } = await load("here");
    type("one more");
    elsewhere({ op: "update_text", uid: A, text: "changed" });
    type("one more line");
    expect(drafts()).toMatchObject([{ text: "one more line", base: "one" }]);
  });

  it("a draft typed back to its base leaves nothing, and one after that is "
    + "kept", async () => {
    const { type } = await load("here");
    type("ones");
    type("one");
    expect(entries()).toEqual([]);
    type("one!");
    expect(drafts()).toMatchObject([{ text: "one!" }]);
  });

  it("a page renamed in place is named by the draft from then on", async () => {
    const { type, show } = await load("here");
    type("one more");
    show(canonicalTitleOf("Renamed"));
    expect(drafts()).toMatchObject([{ text: "one more", pageTitle: "Renamed" }]);
  });
});

describe("while another device writes", () => {
  it("nothing is kept once the tree has the text, and it is kept again when "
    + "the tree moves on", async () => {
    const { type } = await load("here");
    type("same");
    elsewhere({ op: "update_text", uid: A, text: "same" });
    expect(entries()).toEqual([]);
    elsewhere({ op: "update_text", uid: A, text: "later" });
    expect(drafts()).toMatchObject([{ text: "same", base: "one" }]);
  });

  it("a draft whose line is deleted stays, until what it became is kept",
  async () => {
    const { type, show } = await load("here");
    type("one more");
    elsewhere({ op: "delete", uid: A });
    const [{ id }] = drafts();
    show(null);
    expect(drafts()).toEqual([]);
    expect(batches()).toMatchObject([{ takesIn: id, ops: [
      { op: "update_text", uid: A, text: "one more" }] }]);
  });
});

it("two outlines of one page each keep their own draft of a line", async () => {
  let beside!: Outline;
  const { type, outline } = await load("here", {
    beside: (o) => { beside = o; } });
  type("one here");
  act(() => typeInto(beside, A, "one there"));
  const texts = () => drafts().map((d) => [d.text, d.base]).sort();
  expect(texts()).toEqual([["one here", "one"], ["one there", "one"]]);
  act(() => { outline().handlers.onFlushDraft(); });
  expect(texts()).toEqual([["one there", "one"]]);
  expect(comesBack()).toEqual(["one here", "one there"]);
});

describe("when the draft is flushed", () => {
  it.each<[string, (o: Outline) => void]>([
    ["a blur", (o) => o.handlers.onBlurBlock(A)],
    ["the tab hiding", () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    }],
    ["an edit begun in another line", (o) => o.handlers.onFocusBlock(B, 0)],
  ])("by %s, the batch's entry alone is left, naming it", async (_, flush) => {
    const { type, outline } = await load("here");
    type("one more");
    const [{ id }] = drafts();
    act(() => flush(outline()));
    expect(entries()).toMatchObject([{ kind: "batch", takesIn: id, ops: [
      { op: "update_text", uid: A, text: "one more",
        base_text_hash: sha256Hex("one") }] }]);
  });

  it("by the debounce, the same", async () => {
    const { type } = await load("here");
    vi.useFakeTimers();
    try {
      type("one more");
      const [{ id }] = drafts();
      act(() => { vi.advanceTimersByTime(500); });
      expect(entries()).toMatchObject([{ kind: "batch", takesIn: id }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, (o: Outline) => void, string[]]>([
    ["Enter", (o) => o.handlers.onSplit(A, 3), ["update_text", "create"]],
    ["Backspace into the line above",
     (o) => o.handlers.onBackspaceAtStart(B), ["update_text", "delete"]],
    ["a move", (o) => o.handlers.onMoveSubtreeDown(A), ["update_text", "move"]],
  ])("by %s, in the command's own batch", async (_, command, ops) => {
    const { type, outline } = await load("here");
    type("one more");
    const [{ id }] = drafts();
    act(() => command(outline()));
    expect(entries()).toMatchObject([{ kind: "batch", takesIn: id }]);
    const kinds = batches()[0].ops.map((op) => op.op);
    for (const op of ops) expect(kinds).toContain(op);
  });

  it("a page that dies after any one of the writes brings the text back once",
  async () => {
    const died: number[] = [];
    for (let at = 1; at <= 2; at++) {
      newPage();
      env = fakeUnstoredEnv();
      let writes: number | null = null;
      const { type, outline, end } = await load("here", { through: (real) => {
        const counted = (write: () => void): void => {
          write();
          if (writes !== null && (writes += 1) === at) {
            died.push(at);
            env.kill(clientIdOf("here"));
          }
        };
        return {
          get length() { return real.length; },
          key: (i) => real.key(i), getItem: (key) => real.getItem(key),
          setItem: (key, value) => counted(() => real.setItem(key, value)),
          removeItem: (key) => counted(() => real.removeItem(key)),
        };
      } });
      type("one more");
      expect(comesBack()).toEqual(["one more"]);
      writes = 0;
      act(() => { outline().handlers.onFlushDraft(); });
      expect(comesBack()).toEqual(["one more"]);
      end();
    }
    expect(died).toEqual([1, 2]);
  });
});

describe("when there is no room for the batch's entry", () => {
  const hide = () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  };

  it.each<[string, (o: Outline) => void]>([
    ["the tab hiding", hide],
    ["Enter", (o) => o.handlers.onSplit(A, 3)],
    ["a move", (o) => o.handlers.onMoveSubtreeDown(A)],
  ])("after %s the text is still there to come back, once", async (_, flush) => {
    const { type, outline } = await load("here");
    type("one more");
    env.full = true;
    act(() => flush(outline()));
    expect(batches()).toEqual([]);
    expect(comesBack()).toEqual(["one more"]);
  });

  it("nor for two entries at a time, the same", async () => {
    const ROOM = 450;
    const long = "one more ".repeat(20);
    const { type, outline } = await load("here", { through: (real) => {
      const used = (but: string) => Array.from({ length: real.length },
        (_, i) => real.key(i) ?? "").filter((key) => key !== but)
        .reduce((sum, key) => sum + (real.getItem(key)?.length ?? 0), 0);
      return {
        get length() { return real.length; },
        key: (i) => real.key(i), getItem: (key) => real.getItem(key),
        removeItem: (key) => real.removeItem(key),
        setItem: (key, value) => {
          if (used(key) + value.length > ROOM) throw new Error("full");
          real.setItem(key, value);
        },
      };
    } });
    type(long);
    expect(comesBack()).toEqual([long]);
    act(() => { outline().handlers.onFlushDraft(); });
    expect(entries()).toHaveLength(1);
    expect(comesBack()).toEqual([long]);
  });

  it("nothing is left once the batch is stored", async () => {
    let stored!: () => void;
    const { type, outline } = await load("here", { over: {
      enqueue: (_, batchId) => new Promise((resolve) => {
        stored = () => resolve({ pending: 1, batchId });
      }) } });
    type("one more");
    env.full = true;
    act(() => { outline().handlers.onFlushDraft(); });
    await turn();
    expect(comesBack()).toEqual(["one more"]);
    stored();
    await turn();
    expect(entries()).toEqual([]);
  });

  it("an older text does not stay: it would win over the newer", async () => {
    const { type, outline } = await load("here");
    type("one m");
    env.full = true;
    type("one more");
    act(() => { outline().handlers.onFlushDraft(); });
    expect(entries()).toEqual([]);
  });
});

it("a redo over a draft with a copy sends the draft first, by name", async () => {
  const { type, outline } = await load("here");
  act(() => { outline().handlers.onSetText(B, "two more"); });
  act(() => { outline().handlers.onUndo(); });
  type("one more");
  const [{ id }] = drafts();
  act(() => { outline().handlers.onRedo(); });
  expect(drafts()).toEqual([]);
  expect(batches().filter((b) => b.takesIn !== null)).toMatchObject(
    [{ takesIn: id, ops: [{ op: "update_text", uid: A, text: "one more" }] }]);
  expect(comesBack().at(-1)).toBe("one more");
});

describe("a reload or a close", () => {
  it.each([["a line", "one more", false], ["a half-typed link", "[[Ha", true]])(
    "asks nothing of %s that is kept, and leaves it a draft",
    async (_, text, held) => {
      const { type, pending } = await load("here");
      type(text, held);
      const before = entries();
      expect(unloadAsks()).toBe(false);
      expect(entries()).toEqual(before);
      expect(pending()).toBe(text);
    });

  it("asks once a later keystroke did not fit, though the first did",
  async () => {
    const { type, pending, outline } = await load("here");
    // An earlier edit waits for the replica, so a flush would wait too.
    act(() => { outline().handlers.onSetText(B, "two more"); });
    type("one m");
    env.full = true;
    type("one more");
    expect(drafts()).toMatchObject([{ text: "one m" }]);
    expect(unloadAsks()).toBe(true);
    expect(pending()).toBe("one more");
  });

  it("asks nothing once the draft is back at the last text that fitted",
  async () => {
    const { type, outline, pending } = await load("here");
    act(() => { outline().handlers.onSetText(B, "two more"); });
    type("one m");
    env.full = true;
    type("one mo");
    type("one m");
    expect(drafts()).toMatchObject([{ text: "one m" }]);
    expect(unloadAsks()).toBe(false);
    expect(pending()).toBe("one m");
  });

  it("asks nothing once a later keystroke fits, though the first did not",
  async () => {
    const { type } = await load("here");
    env.full = true;
    type("one m");
    expect(entries()).toEqual([]);
    env.full = false;
    type("one more");
    expect(drafts()).toMatchObject([{ text: "one more" }]);
    expect(unloadAsks()).toBe(false);
  });

  it("keeps one typed before the page had its lock, and asks nothing",
  async () => {
    const { type, pending } = await load("here", { early: true });
    type("one more");
    expect(entries()).toEqual([]);
    await turn();
    expect(unloadAsks()).toBe(false);
    expect(drafts()).toMatchObject([{ text: "one more" }]);
    expect(pending()).toBe("one more");
  });

  it("a draft of a page that was killed goes into the next one's queue",
  async () => {
    const dead = await load("dead");
    dead.type("see [[Half ti", true);
    const [{ id }] = drafts();
    env.kill(clientIdOf("dead"));
    const putBack: PutBackBatch[][] = [];
    await load("next", { over: { putBack: async (given) => {
      putBack.push([...given]);
      return { pending: given.length };
    } } });
    await vi.waitFor(() => { expect(putBack).toHaveLength(1); });
    expect(putBack[0]).toMatchObject([{ batchId: id, ops: [
      { op: "update_text", uid: A, text: "see [[Half ti",
        base_text_hash: sha256Hex("one"), page_title: PAGE }] }]);
    await vi.waitFor(() => { expect(entries()).toEqual([]); });
  });
});

describe("a draft with a title the server refuses", () => {
  const BAD = "see [[bad#title]]";

  it("keeps its entry through a flush that is refused, and still asks",
  async () => {
    const { type, outline } = await load("here");
    type(BAD);
    act(() => { expect(outline().handlers.onFlushDraft()).toBe(false); });
    expect(entries()).toMatchObject([{ kind: "draft", text: BAD }]);
    expect(unloadAsks()).toBe(true);
  });

  it.each<[string, (page: Awaited<ReturnType<typeof load>>) => void]>([
    ["its outline has gone", (page) => { page.show(null); }],
    ["its line has gone", () => { elsewhere({ op: "delete", uid: A }); }],
  ])("keeps it when %s, until the notice is dismissed", async (_, go) => {
    const page = await load("here");
    page.type(BAD);
    go(page);
    expect(screen.getByRole("alert")).toHaveTextContent(BAD);
    expect(entries()).toMatchObject([{ kind: "draft", text: BAD }]);
    fireEvent.click(screen.getByText("Dismiss"));
    expect(entries()).toEqual([]);
  });

  it("is kept whole as it is dropped, when only its start fitted before",
  async () => {
    const page = await load("here");
    page.type(BAD);
    env.full = true;
    page.type(`${BAD} and more`);
    env.full = false;
    expect(drafts()).toMatchObject([{ text: BAD }]);
    page.show(null);
    expect(screen.getByRole("alert")).toHaveTextContent(`${BAD} and more`);
    expect(entries()).toMatchObject([{ text: `${BAD} and more` }]);
  });

  it("comes back in the next page load's notice, and in the one after, until "
    + "it is dismissed", async () => {
    const dead = await load("dead");
    dead.type(BAD);
    dead.end();
    resetDroppedDrafts();
    const second = await load("second");
    await vi.waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(BAD);
    });
    expect(Object.values(env.held())).toEqual(["second", "second"]);
    second.end();
    resetDroppedDrafts();
    await load("third");
    await vi.waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(BAD);
    });
    fireEvent.click(screen.getByText("Dismiss"));
    expect(entries()).toEqual([]);
    await turn();
    expect(env.held()).toEqual({ "pkm.unstored.third": "third" });
  });
});
