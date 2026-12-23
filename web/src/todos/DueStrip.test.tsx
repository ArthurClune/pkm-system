import { act, cleanup, fireEvent, render, screen,
         within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it,
         vi } from "vitest";
import type { IsoDate } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { TodosPayload } from "../api/payloads";
import { BlockRefProvider } from "../components/BlockRefProvider";
import { todoOf } from "../grammar/todo";
import { DUE_STRIP_STORAGE_KEY } from "../prefKeys";
import { SyncContext } from "../sync/SyncProvider";
import { canonicalTitleOf, clientIdOf, isoDateOf, jsonResponse, makeSync,
         pageIdOf, uidOf, type SyncFake } from "../test-helpers";
import { DueStrip } from "./DueStrip";
import { TodoFeedProvider } from "./TodoFeedProvider";

const NOON = new Date(2026, 11, 23, 12).getTime();

type Stored = Record<string, { text: string; page: string }>;

const due = (day: string, text: string, page = "Alpha", state = "TODO") =>
  ({ text: `{{${state} | due: ${day}}} ${text}`, page });

const TODOS: Stored = {
  "tuid-late": due("2026-12-20", "late"),
  "tuid-later": due("2026-12-21", "also late", "Beta"),
  "tuid-now": due("2026-12-23", "now"),
  "tuid-soon": due("2026-12-25", "soon"),
  "tuid-some": { text: "{{TODO}} someday", page: "Alpha" },
};

/** Answers /api/todos with `todos` and what the tab sent applied. */
function serve(sync: SyncFake, todos: Stored) {
  vi.stubGlobal("fetch", vi.fn(async () => {
    const all = new Map(Object.entries(todos));
    for (const op of sync.sent.flat()) {
      if (op.op !== "update_text") continue;
      all.set(op.uid, { ...all.get(op.uid)!, text: op.text });
    }
    const rows = [...all].filter(([, r]) => {
      const todo = todoOf(r.text);
      return todo !== null && todo.state !== "DONE";
    });
    const pages = [...new Set(rows.map(([, r]) => r.page))].sort();
    return jsonResponse({
      total: rows.length,
      groups: pages.map((page, i) => ({
        page_id: pageIdOf(i + 1), page_title: canonicalTitleOf(page),
        items: rows.filter(([, r]) => r.page === page).map(([uid, r]) => ({
          uid: uidOf(uid), text: r.text, created_at: 1, updated_at: 1,
        })),
      })),
    } satisfies TodosPayload);
  }));
}

const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

const tree = (sync: SyncFake, note: "today" | IsoDate | null) => (
  <SyncContext.Provider value={sync}>
    <MemoryRouter>
      <TodoFeedProvider>
        <BlockRefProvider seed={{}}>
          {note !== null && <DueStrip note={note} />}
          <div className="block-row" data-uid="tuid-now">
            <textarea className="block-input" aria-label="editor" />
          </div>
        </BlockRefProvider>
      </TodoFeedProvider>
    </MemoryRouter>
  </SyncContext.Provider>
);

async function mount(todos: Stored, note: "today" | IsoDate = "today",
                     { canEdit = true } = {}) {
  const sync = makeSync("connected", { canEdit });
  serve(sync, todos);
  const view = render(tree(sync, note));
  await wait();
  return { sync, ...view };
}

const strip = () => screen.queryByRole("region", { name: "Due" });
const inStrip = () => within(strip()!);
const texts = () => [...document.querySelectorAll(".todo-row-text")]
  .map((el) => el.textContent);
const row = (text: string) => screen.getByText(text).closest("li")!;
const box = (text: string) => within(row(text)).getByRole("checkbox");
const tomorrow = (text: string) =>
  within(row(text)).getByRole("button", { name: "Tomorrow" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const notice = () => screen.queryByRole("status")?.textContent;
const sentTexts = (sync: SyncFake) => sync.sent.map(
  (ops: BlockOp[]) => ops.map((op) => "text" in op ? op.text : op.op));
const summary = () =>
  document.querySelector(".due-strip-summary")?.textContent;
const editor = () => screen.getByLabelText("editor");

function press(el: HTMLElement) {
  el.focus();
  fireEvent.keyDown(el, { key: " " });
  fireEvent.click(el);
}

/** Another write to a block, such as the outline's own. */
const write = (sync: SyncFake, tag: string, text: string) => act(() => {
  sync.enqueue([{ op: "update_text", uid: uidOf(`tuid-${tag}`), text }],
               ["page", canonicalTitleOf("Alpha")]);
});

// Once, on the real clock: later mounts start with the loaded rows.
beforeAll(async () => {
  const sync = makeSync();
  serve(sync, { "tuid-now": due("2000-01-01", "warm") });
  render(tree(sync, "today"));
  await screen.findByRole("region", { name: "Due" });
  cleanup();
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("what it lists", () => {
  it("today's: overdue and due, with the page and a Tomorrow button",
    async () => {
      const { sync } = await mount(TODOS);
      expect(inStrip().getByRole("heading", { name: "Due" }))
        .toBeInTheDocument();
      expect(summary()).toBe("2 overdue, 1 today");
      expect(texts()).toEqual(["late", "also late", "now"]);
      const beta = within(row("also late"));
      expect(beta.getByText("written in")).toBeInTheDocument();
      expect(beta.getByRole("link", { name: "Beta" }))
        .toHaveAttribute("href", expect.stringContaining("/page/Beta"));
      expect(beta.getByRole("button", { name: /^Overdue, due Mon 21 Dec/ }))
        .toBeInTheDocument();
      expect(tomorrow("also late")).toBeInTheDocument();
      // Looking changes nothing.
      expect(sync.sent).toEqual([]);
    });

  it("a later day's: what is due that day, with no Tomorrow button",
    async () => {
      await mount(TODOS, isoDateOf("2026-12-25"));
      expect(summary()).toBe("1 due");
      expect(texts()).toEqual(["soon"]);
      expect(screen.queryByRole("button", { name: "Tomorrow" })).toBeNull();
    });

  it("nothing at all when nothing is due", async () => {
    await mount({ "tuid-some": TODOS["tuid-some"] });
    expect(strip()).toBeNull();
  });

  it("nothing before the feed's first answer", () => {
    vi.stubGlobal("fetch", () => new Promise(() => undefined));
    render(tree(makeSync(), "today"));
    expect(strip()).toBeNull();
  });

  it("goes by this device's day, past midnight too", async () => {
    await mount(TODOS);
    await wait(12 * 60 * 60 * 1000 + 1000);
    expect(summary()).toBe("3 overdue");
  });

  it("can only be read where editing is off", async () => {
    await mount(TODOS, "today", { canEdit: false });
    expect(texts()).toHaveLength(3);
    expect(screen.getAllByRole("button")).toEqual([button(/^Hide/)]);
    for (const el of screen.getAllByRole("checkbox")) expect(el).toBeDisabled();
  });
});

describe("folding", () => {
  it("keeps the heading and summary, and lasts", async () => {
    const { unmount } = await mount(TODOS);
    expect(button(/^Hide/)).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(button(/^Hide/));
    expect(texts()).toEqual([]);
    expect(summary()).toBe("2 overdue, 1 today");
    expect(button(/^Show/)).toHaveAttribute("aria-expanded", "false");
    expect(localStorage.getItem(DUE_STRIP_STORAGE_KEY)).toBe("folded");

    unmount();
    await mount(TODOS);
    expect(texts()).toEqual([]);
    fireEvent.click(button(/^Show/));
    expect(texts()).toHaveLength(3);
    expect(localStorage.getItem(DUE_STRIP_STORAGE_KEY)).toBe("open");
  });
});

describe("changes", () => {
  it("a tick takes the row off, and Undo brings it back", async () => {
    const { sync } = await mount(TODOS);
    fireEvent.click(box("late"));
    expect(texts()).toEqual(["also late", "now"]);
    expect(notice()).toContain('Done: "late"');
    fireEvent.click(button("Undo"));
    expect(texts()).toEqual(["late", "also late", "now"]);
    expect(sentTexts(sync)).toEqual([
      ["{{DONE | due: 2026-12-20}} late"], ["{{TODO | due: 2026-12-20}} late"],
    ]);
  });

  it("Tomorrow dates the row for tomorrow", async () => {
    const { sync } = await mount(TODOS);
    fireEvent.click(tomorrow("late"));
    expect(sentTexts(sync)).toEqual([["{{TODO | due: 2026-12-24}} late"]]);
    expect(texts()).toEqual(["also late", "now"]);
    expect(notice()).toContain("Due tomorrow");
  });

  it("the last row leaves its notice, whose Undo brings it back", async () => {
    await mount({ "tuid-now": TODOS["tuid-now"] });
    fireEvent.click(box("now"));
    expect(texts()).toEqual([]);
    expect(summary()).toBe("Nothing left for today");
    expect(screen.queryByRole("button", { name: /^Hide/ })).toBeNull();
    fireEvent.click(button("Undo"));
    expect(texts()).toEqual(["now"]);
  });

  it("the strip goes with the last row's notice", async () => {
    await mount({ "tuid-now": TODOS["tuid-now"] });
    fireEvent.click(box("now"));
    fireEvent.click(button("Dismiss"));
    expect(strip()).toBeNull();
  });
});

describe("by keyboard", () => {
  const focused = () => document.activeElement;

  it("Tomorrow goes on to the next row's Tomorrow", async () => {
    await mount(TODOS);
    press(tomorrow("late"));
    expect(focused()).toBe(tomorrow("also late"));
  });

  it("a tick goes on to the next row, and Undo back", async () => {
    await mount(TODOS);
    press(box("late"));
    expect(focused()).toBe(box("also late"));
    press(button("Undo"));
    expect(focused()).toBe(box("late"));
  });

  it("Dismiss goes to the row after the one that left", async () => {
    await mount(TODOS);
    press(box("late"));
    press(button("Dismiss"));
    expect(focused()).toBe(box("also late"));
  });

  it("the last row's tick goes to the heading", async () => {
    await mount({ "tuid-now": TODOS["tuid-now"] });
    press(box("now"));
    expect(focused()).toBe(screen.getByRole("heading", { name: "Due" }));
  });
});

describe("while a block is typed in", () => {
  it("its row stays put with a half-typed marker, and goes on leaving",
    async () => {
      const { sync } = await mount(TODOS);
      act(() => { editor().focus(); });
      write(sync, "now", "{{TODO | due: 2026-12-2}} now");
      expect(texts()).toEqual(["late", "also late", "now"]);
      write(sync, "now", "{{TODO | due: 2026-12-29}} now");
      expect(texts()).toEqual(["late", "also late", "now"]);
      act(() => { editor().blur(); });
      expect(texts()).toEqual(["late", "also late"]);
    });

  it("a todo made there is listed on leaving", async () => {
    const { sync } = await mount({});
    act(() => { editor().focus(); });
    write(sync, "now", "{{TODO | due: 2026-12-23}} n");
    expect(strip()).toBeNull();
    act(() => { editor().blur(); });
    expect(texts()).toEqual(["n"]);
  });

  it("its words, and another device's change elsewhere, show at once",
    async () => {
      const { sync } = await mount(TODOS);
      act(() => { editor().focus(); });
      write(sync, "now", "{{TODO | due: 2026-12-23}} now or never");
      expect(texts()).toContain("now or never");
      act(() => sync.emit({ client_id: clientIdOf("other"), ts: NOON, ops: [
        { op: "update_text", uid: uidOf("tuid-late"),
          text: "{{DONE | due: 2026-12-20}} late" }] }));
      expect(texts()).toEqual(["also late", "now or never"]);
    });

  it("a press that ends the typing is over before a row moves", async () => {
    const { sync } = await mount(TODOS);
    act(() => { editor().focus(); });
    write(sync, "now", "{{TODO | due: 2026-12-29}} now");
    fireEvent.mouseDown(box("late"));
    act(() => { editor().blur(); });
    expect(texts()).toContain("now");
    fireEvent.mouseUp(box("late"));
    fireEvent.click(box("late"));
    await wait();
    expect(texts()).toEqual(["also late"]);
  });
});
