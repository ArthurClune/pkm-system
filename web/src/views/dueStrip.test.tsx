// The due strip where it stands: on the journal's first day and on a daily
// note's own page, beside the outline that may hold the same todos.
import { act, cleanup, fireEvent, render, screen,
         within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it,
         vi } from "vitest";
import type { CanonicalTitle } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import { EditableSidebarPanel } from "../components/EditableSidebarPanel";
import { todoOf } from "../grammar/todo";
import { applyOps } from "../outline/tree";
import { resetHistory } from "../outline/undoManager";
import { SyncContext } from "../sync/SyncProvider";
import { block, canonicalTitleOf, journalBacklinks, jsonResponse, makeSync,
         pageIdOf, pagePayload, type SyncFake } from "../test-helpers";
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
      const title = canonicalTitleOf(
        decodeURIComponent(url.pathname.slice("/api/page/".length)));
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

const onPage = (title: CanonicalTitle, sync: SyncFake) => mount(
  <Routes><Route path="/page/*" element={<PageView />} /></Routes>, sync,
  `/page/${encodeURIComponent(title)}`);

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
    await mount(<EditableSidebarPanel title={TODAY} />, sync);
    expect(blockRow("now")).toBeInTheDocument();
    expect(strips()).toEqual([]);
  });
});
