// The due strip where it stands: on the journal's first day and on a daily
// note's own page, beside the outline that may hold the same todos.
import { act, cleanup, fireEvent, render, screen,
         within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it,
         vi } from "vitest";
import type { CanonicalTitle } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import { DndProvider } from "../dnd/DndContext";
import { EditableSidebarPanel } from "../components/EditableSidebarPanel";
import { todoOf } from "../grammar/todo";
import { applyOps } from "../outline/tree";
import { resetHistory } from "../outline/undoManager";
import { SyncContext } from "../sync/SyncProvider";
import { block, canonicalTitleOf, clientIdOf, dragTransfer, journalBacklinks,
         jsonResponse, makeSync, orderIdxOf, pageIdOf, pagePayload, uidOf,
         type SyncFake } from "../test-helpers";
import { TodoFeedProvider } from "../todos/TodoFeedProvider";
import { Journal } from "./Journal";
import { PageView } from "./PageView";

const NOON = new Date(2026, 11, 23, 12).getTime();
const TODAY = canonicalTitleOf("December 23rd, 2026");
const YESTERDAY = canonicalTitleOf("December 22nd, 2026");
const LATER = canonicalTitleOf("December 25th, 2026");
const ALPHA = canonicalTitleOf("Alpha");

const PAGES = new Map<CanonicalTitle, BlockNode[]>([
  [TODAY, [block("tuid-now", "{{TODO | due: 2026-12-23}} now")]],
  [YESTERDAY, [block("tuid-late", "{{TODO | due: 2026-12-22}} late")]],
  [LATER, [block("tuid-soon", "{{TODO | due: 2026-12-25}} soon")]],
  [ALPHA, [block("tuid-alpha", "plain")]],
]);

/** The path that answers 500. */
const down: { path: string | null } = { path: null };

/** Answers with `PAGES` and what the tab sent applied. `hold` keeps back the
 * answers of a path. */
function serve(sync: SyncFake, days: CanonicalTitle[] = [TODAY, YESTERDAY],
               hold: { path: string } | null = null) {
  const asked: string[] = [];
  const now = (title: CanonicalTitle) =>
    applyOps(PAGES.get(title) ?? [], sync.sent.flat(), title);
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://app.test");
    asked.push(url.pathname);
    if (url.pathname === hold?.path) return new Promise(() => undefined);
    if (url.pathname === down.path) {
      return Promise.resolve(jsonResponse({ detail: "down" }, 500));
    }
    const answer = (): unknown => {
      if (url.pathname === "/api/journal") {
        return { days: days.map((title) => ({
          date: title === TODAY ? "2026-12-23" : "2026-12-22",
          title, exists: true, blocks: now(title),
          backlinks: journalBacklinks(),
        })), block_ref_texts: {}, block_ref_counts: {} };
      }
      if (url.pathname === "/api/todos") {
        const groups = [...PAGES.keys()].map((title, i) => ({
          page_id: pageIdOf(i + 1), page_title: title,
          items: now(title).filter((b) => {
            const todo = todoOf(b.text);
            return todo !== null && todo.state !== "DONE";
          }).map(({ uid, text }) =>
            ({ uid, text, created_at: 1, updated_at: 1 })),
        })).filter((g) => g.items.length > 0);
        return { groups, total: groups.length };
      }
      if (!url.pathname.startsWith("/api/page/")) return {};
      // Spaces are made one, as the server does.
      const title = canonicalTitleOf(
        decodeURIComponent(url.pathname.slice("/api/page/".length))
          .replace(/ +/g, " "));
      return pagePayload(title, now(title));
    };
    return Promise.resolve(jsonResponse(answer()));
  }));
  return asked;
}

const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

async function mount(page: ReactNode, sync: SyncFake, path = "/") {
  const view = render(
    <SyncContext.Provider value={sync}>
      <MemoryRouter initialEntries={[path]}>
        <TodoFeedProvider>{page}</TodoFeedProvider>
      </MemoryRouter>
    </SyncContext.Provider>);
  await wait();
  return view;
}

let go: (path: string) => Promise<void>;
/** The app's routes, `go` moving between them. */
function Views() {
  const navigate = useNavigate();
  go = async (path) => {
    act(() => { void navigate(path); });
    await wait();
  };
  return (
    <Routes>
      <Route path="/" element={<Journal />} />
      <Route path="/elsewhere" element={null} />
      <Route path="/page/*" element={<PageView />} />
    </Routes>
  );
}
const pathOf = (page: string) => `/page/${encodeURIComponent(page)}`;
const onPage = (page: string, sync: SyncFake) =>
  mount(<Views />, sync, pathOf(page));

const strips = () => screen.queryAllByRole("region", { name: "Due" });
const listed = () =>
  [...document.querySelectorAll(".due-strip .todo-row-text")]
    .map((el) => el.textContent);
const blockRow = (tag: string) =>
  document.querySelector<HTMLElement>(`.block-row[data-uid="tuid-${tag}"]`)!;
const boxIn = (el: HTMLElement) => within(el).getByRole("checkbox");

beforeAll(async () => {
  vi.stubGlobal("IntersectionObserver", class {
    observe() { /* never intersects */ }
    disconnect() { /* nothing to stop */ }
  });
  const sync = makeSync();
  serve(sync);
  await mountReal(sync);
});

/** On the real clock, so that later mounts start with the strip loaded. */
async function mountReal(sync: SyncFake) {
  render(
    <SyncContext.Provider value={sync}>
      <MemoryRouter>
        <TodoFeedProvider><Journal /></TodoFeedProvider>
      </MemoryRouter>
    </SyncContext.Provider>);
  await screen.findByRole("region", { name: "Due" });
  cleanup();
}

beforeEach(() => {
  down.path = null;
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
  vi.stubGlobal("IntersectionObserver", class {
    observe() { /* never intersects */ }
    disconnect() { /* nothing to stop */ }
  });
  localStorage.clear();
  resetHistory();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("in the journal", () => {
  it("only the first day has one, between its title and its outline",
    async () => {
      const sync = makeSync();
      serve(sync);
      await mount(<Journal />, sync);
      expect(strips()).toHaveLength(1);
      const [strip] = strips();
      expect(strip.closest(".journal-day"))
        .toBe(document.querySelector(".journal-day"));
      expect(strip.previousElementSibling?.tagName).toBe("H1");
      expect(strip.nextElementSibling)
        .toContainElement(blockRow("now"));
      expect(listed()).toEqual(["late", "now"]);
      expect(sync.sent).toEqual([]);
    });

  it("the first day has today's even when its date is over", async () => {
    const sync = makeSync();
    serve(sync, [YESTERDAY]);
    await mount(<Journal />, sync);
    expect(listed()).toEqual(["late", "now"]);
  });

  it("the days load first and wait for no todo", async () => {
    const sync = makeSync();
    const asked = serve(sync, undefined, { path: "/api/todos" });
    await mount(<Journal />, sync);
    expect(asked[0]).toBe("/api/journal");
    expect(asked.filter((path) => path === "/api/todos")).toHaveLength(1);
    expect(blockRow("now")).toBeInTheDocument();
    expect(strips()).toEqual([]);
  });

  it("a tick in the strip ticks the block, and the other way round",
    async () => {
      const sync = makeSync();
      serve(sync);
      await mount(<Journal />, sync);
      const row = screen.getAllByText("now")
        .map((el) => el.closest<HTMLElement>(".todo-row")).find(Boolean)!;
      // No timer runs and nothing is awaited: no answer has come.
      fireEvent.click(boxIn(row));
      expect(boxIn(blockRow("now"))).toBeChecked();
      expect(listed()).toEqual(["late"]);

      fireEvent.click(boxIn(blockRow("now")));
      expect(boxIn(blockRow("now"))).not.toBeChecked();
      expect(listed()).toEqual(["late", "now"]);

      fireEvent.click(boxIn(blockRow("now")));
      expect(listed()).toEqual(["late"]);
    });
});

it("the row of a block deleted while it is typed in goes with its editor",
  async () => {
    const sync = makeSync();
    serve(sync);
    await mount(<Journal />, sync);
    fireEvent.click(blockRow("now").querySelector(".block-text")!);
    const editor = blockRow("now").querySelector("textarea")!;
    expect(editor).toHaveFocus();
    act(() => sync.emit({ client_id: clientIdOf("other"), ts: NOON, ops: [
      { op: "delete", uid: uidOf("tuid-now") }] }));
    expect(editor).not.toBeInTheDocument();
    await wait();
    expect(listed()).toEqual(["late"]);
  });

describe("on a page of its own", () => {
  it.each([
    [TODAY, ["late", "now"]], [LATER, ["soon"]],
    [YESTERDAY, []], [ALPHA, []],
  ])("%s lists %j", async (title, rows) => {
    const sync = makeSync();
    const asked = serve(sync);
    await onPage(title, sync);
    expect(document.querySelector(".page .block-row")).not.toBeNull();
    expect(listed()).toEqual(rows);
    expect(asked.filter((path) => path === "/api/todos")).toHaveLength(1);
  });

  it("a sidebar panel has none", async () => {
    const sync = makeSync();
    serve(sync);
    await mount(<EditableSidebarPanel onMoved={vi.fn()} title={TODAY} />, sync);
    expect(blockRow("now")).toBeInTheDocument();
    expect(strips()).toEqual([]);
  });
});

describe("when the todos are read again", () => {
  const reads = (asked: string[]) =>
    asked.filter((path) => path === "/api/todos").length;

  it("on each visit to the journal, today's note and a later day's",
    async () => {
      const sync = makeSync();
      const asked = serve(sync);
      await mount(<Views />, sync, "/elsewhere");
      expect(reads(asked)).toBe(1);
      await go("/");
      expect(reads(asked)).toBe(2);
      await go(pathOf(TODAY));
      expect(reads(asked)).toBe(3);
      await go(pathOf(LATER));
      expect(reads(asked)).toBe(4);
      await go(pathOf(LATER.replace(" ", "  ")));
      expect(reads(asked)).toBe(5);
    });

  it("not for a page that has no strip", async () => {
    const sync = makeSync();
    const asked = serve(sync);
    await mount(<Views />, sync, "/elsewhere");
    await go(pathOf(ALPHA));
    await go(pathOf(YESTERDAY));
    expect(document.querySelector(".page .block-row")).not.toBeNull();
    expect(reads(asked)).toBe(1);
  });

  it("another day tries again after a failure", async () => {
    const sync = makeSync();
    serve(sync);
    down.path = "/api/todos";
    await onPage(TODAY, sync);
    expect(screen.getByText(/Could not load what is due/)).toBeInTheDocument();
    down.path = null;
    await go(pathOf(LATER));
    expect(screen.queryByText(/Could not load what is due/)).toBeNull();
    expect(listed()).toEqual(["soon"]);
  });
});

describe("something dragged over the outline", () => {
  const kept = PAGES.get(TODAY)!;
  /** Rows 30 high under a strip 40 high for each of its own. */
  const lay = () => {
    const rowsOf = (selector: string) =>
      [...document.querySelectorAll(selector)];
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const y = rowsOf(".due-strip li").length * 40
          + Math.max(rowsOf(".block-row").indexOf(this), 0) * 30;
        return new DOMRect(0, y, 100, 30);
      });
  };
  const topOf = (tag: string) => blockRow(tag).getBoundingClientRect().top;
  const order = () => [...document.querySelectorAll(".block-row")]
    .map((el) => el.getAttribute("data-uid"));
  /** The journal of one day, with "late" from another page in the strip. */
  const open = async () => {
    PAGES.set(TODAY, ["now", "b", "c", "d"].map((tag, i) => block(
      `tuid-${tag}`, tag === "now" ? kept[0].text : tag,
      { order_idx: orderIdxOf(i) })));
    const sync = makeSync();
    serve(sync, [TODAY]);
    lay();
    await mount(<DndProvider><Journal /></DndProvider>, sync);
    return {
      zone: document.querySelector(".outline-drop-zone")!,
      finishLate: () => act(() => sync.emit(
        { client_id: clientIdOf("other"), ts: NOON, ops: [
          { op: "update_text", uid: uidOf("tuid-late"),
            text: "{{DONE | due: 2026-12-22}} late" }] })),
    };
  };
  afterEach(() => {
    vi.restoreAllMocks();
    PAGES.set(TODAY, kept);
  });

  it("a block lands where it was aimed, whatever the strip has to change",
    async () => {
      const { zone, finishLate } = await open();
      const bullet = blockRow("now").querySelector(".bullet")!;
      const dataTransfer = dragTransfer();
      fireEvent.mouseDown(bullet, { buttons: 1 });
      fireEvent.dragStart(bullet, { dataTransfer });
      fireEvent.pointerCancel(bullet);
      await wait();
      fireEvent.dragOver(zone, { clientY: topOf("d") + 25, dataTransfer });
      await wait(100);
      finishLate();
      await wait(100);
      fireEvent.dragOver(zone, { clientY: topOf("d") + 3, dataTransfer });
      await wait(100);
      fireEvent.drop(zone, { clientY: topOf("d") + 3, dataTransfer });
      fireEvent.dragEnd(bullet, { dataTransfer });
      await wait();
      expect(order()).toEqual(["tuid-b", "tuid-c", "tuid-now", "tuid-d"]);
      expect(listed()).toEqual(["now"]);
    });

  it("files from outside hold it until they are dropped or leave", async () => {
    const { zone, finishLate } = await open();
    const dataTransfer = { types: ["Files"], files: [],
                           items: [{ kind: "file", type: "image/png" }] };
    fireEvent.dragEnter(zone, { dataTransfer });
    finishLate();
    await wait(100);
    expect(listed()).toEqual(["late", "now"]);
    fireEvent.dragLeave(zone, { dataTransfer });
    await wait();
    expect(listed()).toEqual(["now"]);
  });
});

it("an address with odd spaces shows its day's strip", async () => {
  const sync = makeSync();
  serve(sync);
  await onPage(LATER.replace(" ", "  "), sync);
  expect(listed()).toEqual(["soon"]);
});

it("today's own page keeps its strip past midnight while it is typed in",
  async () => {
    const sync = makeSync();
    serve(sync);
    await onPage(TODAY, sync);
    fireEvent.click(blockRow("now").querySelector(".block-text")!);
    const editor = blockRow("now").querySelector("textarea")!;
    await wait(12 * 60 * 60 * 1000 + 1000);
    expect(listed()).toEqual(["late", "now"]);
    act(() => { editor.blur(); });
    await wait();
    expect(strips()).toEqual([]);
  });

it("the row of a todo made with Enter waits until the editor is left",
  async () => {
    const sync = makeSync();
    serve(sync);
    await mount(<Journal />, sync);
    fireEvent.click(blockRow("now").querySelector(".block-text")!);
    const editor = blockRow("now").querySelector("textarea")!;
    fireEvent.change(editor, { target: { value: "no todo" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    await wait(1000);
    const next = document.querySelector<HTMLElement>("textarea.block-input")!;
    expect(next).not.toBe(editor);
    expect(next).toHaveFocus();
    expect(listed()).toEqual(["late", "now"]);
    act(() => { next.blur(); });
    await wait();
    expect(listed()).toEqual(["late"]);
  });

it.each<[string, (sync: SyncFake) => Promise<unknown>]>([
  ["the journal", (sync) => mount(<Journal />, sync)],
  ["its own page", (sync) => onPage(LATER, sync)],
])("dismissing the last notice by keyboard goes to the day's title: %s",
  async (_, open) => {
    const sync = makeSync();
    serve(sync);
    await open(sync);
    const press = (el: HTMLElement) => {
      act(() => { el.focus(); });
      fireEvent.keyDown(el, { key: " " });
      fireEvent.click(el);
    };
    while (listed().length > 0) {
      press(within(strips()[0]).getAllByRole("checkbox")[0]);
    }
    press(within(strips()[0]).getByRole("button", { name: "Dismiss" }));
    expect(strips()).toEqual([]);
    expect(document.activeElement)
      .toBe(screen.getAllByRole("heading", { level: 1 })[0]);
  });
