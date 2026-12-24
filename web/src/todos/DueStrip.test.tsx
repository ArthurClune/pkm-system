import { act, cleanup, fireEvent, render, screen,
         within } from "@testing-library/react";
import { Profiler } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it,
         vi } from "vitest";
import type { IsoDate } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { TodosPayload } from "../api/payloads";
import { BlockRefProvider } from "../components/BlockRefProvider";
import { todoOf } from "../grammar/todo";
import { DUE_STRIP_STORAGE_KEY } from "../prefKeys";
import { acquireOutlineSession } from "../outline/outlineSessions";
import type { DeliveryOutcome } from "../sync/opQueue";
import { SyncContext } from "../sync/SyncProvider";
import { block, canonicalTitleOf, clientIdOf, defer, isoDateOf, jsonResponse,
         makeSync, pageIdOf, uidOf, type SyncFake } from "../test-helpers";
import { DueStrip, PageDueStrip } from "./DueStrip";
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

/** What other devices wrote. */
let elsewhere: BlockOp[];

/** Answers /api/todos with `todos` and every write applied. */
function serve(sync: SyncFake, todos: Stored) {
  vi.stubGlobal("fetch", vi.fn(async () => {
    const all = new Map(Object.entries(todos));
    for (const op of [...sync.sent.flat(), ...elsewhere]) {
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
          {note !== null && <DueStrip note={note} titleRef={{ current: null }} />}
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

/** Another device's. */
const remote = (sync: SyncFake, tag: string, text: string) => act(() => {
  const ops: BlockOp[] = [
    { op: "update_text", uid: uidOf(`tuid-${tag}`), text }];
  elsewhere.push(...ops);
  sync.emit({ client_id: clientIdOf("other"), ts: NOON, ops });
});

// Once, on the real clock: later mounts start with the loaded rows.
beforeAll(async () => {
  elsewhere = [];
  const sync = makeSync();
  serve(sync, { "tuid-now": due("2000-01-01", "warm") });
  render(tree(sync, "today"));
  await screen.findByRole("region", { name: "Due" });
  cleanup();
});

beforeEach(() => {
  elsewhere = [];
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

  it("scrolls to it for the user's own change only", async () => {
    const { sync } = await mount(TODOS);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    press(box("late"));
    expect(focused()).toBe(box("also late"));
    expect(focus.mock.lastCall).toEqual([{ preventScroll: false }]);
    await wait();
    remote(sync, "later", "{{DONE | due: 2026-12-21}} also late");
    expect(focused()).toBe(box("now"));
    expect(focus.mock.lastCall).toEqual([{ preventScroll: true }]);
    focus.mockRestore();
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
  const type = () => { act(() => { editor().focus(); }); };
  const leave = async () => {
    act(() => { editor().blur(); });
    await wait();
  };

  it("the rows and their order stay, and catch up on leaving", async () => {
    const { sync } = await mount(TODOS);
    type();
    remote(sync, "late", "{{DONE | due: 2026-12-20}} late");
    remote(sync, "later", "{{TODO | due: 2026-12-19}} also late");
    remote(sync, "some", "{{TODO | due: 2026-12-23}} someday");
    write(sync, "now", "{{TODO | due: 2026-12-2}} now");
    expect(texts()).toEqual(["late", "also late", "now"]);
    await wait(1000);
    expect(texts()).toEqual(["late", "also late", "now"]);
    await leave();
    expect(texts()).toEqual(["also late", "someday"]);
  });

  it("what a row says, and the counts, stay live", async () => {
    const { sync } = await mount(TODOS);
    type();
    write(sync, "now", "{{TODO | due: 2026-12-23}} now or never");
    remote(sync, "late", "{{DONE | due: 2026-12-20}} late");
    remote(sync, "later", "{{TODO | due: 2026-12-23}} also late");
    expect(texts()).toEqual(["late", "also late", "now or never"]);
    expect(box("late")).toBeChecked();
    expect(within(row("also late")).getByRole("button", { name: /^Due Today/ }))
      .toBeInTheDocument();
    expect(summary()).toBe("2 today");
  });

  it("a todo made there is listed on leaving", async () => {
    const { sync } = await mount({});
    type();
    write(sync, "now", "{{TODO | due: 2026-12-23}} n");
    await wait(1000);
    expect(strip()).toBeNull();
    await leave();
    expect(texts()).toEqual(["n"]);
  });

  it("a feed that answers late waits", async () => {
    const sync = makeSync();
    serve(sync, TODOS);
    const answer = fetch;
    const late = defer<void>();
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      await late.promise;
      return answer(...args);
    });
    render(tree(sync, "today"));
    type();
    late.resolve();
    await wait();
    expect(strip()).toBeNull();
    await leave();
    expect(texts()).toEqual(["late", "also late", "now"]);
  });

  it("the last row, finished elsewhere, leaves the strip there", async () => {
    const { sync } = await mount({ "tuid-now": TODOS["tuid-now"] });
    type();
    remote(sync, "now", "{{DONE | due: 2026-12-23}} now");
    expect(texts()).toEqual(["now"]);
    expect(summary()).toBe("Nothing left for today");
    await leave();
    expect(strip()).toBeNull();
  });

  it("midnight changes the counts only", async () => {
    await mount({ ...TODOS, "tuid-next": due("2026-12-24", "next") });
    type();
    await wait(12 * 60 * 60 * 1000 + 1000);
    expect(texts()).toEqual(["late", "also late", "now"]);
    expect(summary()).toBe("3 overdue");
    await leave();
    expect(texts()).toEqual(["late", "also late", "now", "next"]);
  });

  it("a change made in the strip shows at once, though the browser leaves"
    + " the focus in the editor", async () => {
    await mount(TODOS);
    type();
    fireEvent.click(box("late"));
    await wait();
    expect(texts()).toEqual(["also late", "now"]);
    expect(notice()).toContain('Done: "late"');
  });

  it("a refusal that comes later waits, like the row it brings back",
    async () => {
      const { sync } = await mount({ "tuid-now": TODOS["tuid-now"] });
      const refusal = defer<DeliveryOutcome>();
      const enqueue = sync.enqueue;
      sync.enqueue = (...args) =>
        ({ ...enqueue(...args), delivered: refusal.promise });
      fireEvent.click(box("now"));
      fireEvent.click(button("Dismiss"));
      expect(strip()).toBeNull();
      type();
      refusal.resolve({ status: "failed", error: new Error("no") });
      await wait(1000);
      expect(strip()).toBeNull();
      await leave();
      expect(notice()).toContain("no");
    });

  it("Dismiss takes down what is shown, not a refusal that waits",
    async () => {
      const { sync } = await mount(TODOS);
      const refusal = defer<DeliveryOutcome>();
      const enqueue = sync.enqueue;
      sync.enqueue = (...args) =>
        ({ ...enqueue(...args), delivered: refusal.promise });
      fireEvent.click(box("late"));
      type();
      refusal.resolve({ status: "failed", error: new Error("no") });
      await wait();
      expect(notice()).toContain('Done: "late"');
      fireEvent.click(button("Dismiss"));
      await wait();
      expect(notice()).toContain("Error: no");
      fireEvent.click(button("Dismiss"));
      expect(notice()).toBeUndefined();
    });

  it("a click on the row of a deleted block writes nothing", async () => {
    const { sync } = await mount(TODOS);
    // The tab still has the block's text, though no outline shows its page.
    const page = acquireOutlineSession(canonicalTitleOf("Beta"), [
      block("tuid-later", TODOS["tuid-later"].text)]);
    type();
    act(() => sync.emit({ client_id: clientIdOf("other"), ts: NOON, ops: [
      { op: "delete", uid: uidOf("tuid-later") }] }));
    expect(texts()).toEqual(["late", "also late", "now"]);
    fireEvent.click(box("also late"));
    await wait();
    expect(sync.sent).toEqual([]);
    expect(notice()).toBeUndefined();
    expect(texts()).toEqual(["late", "now"]);
    page.release();
  });
});

it("a page that is no daily note renders nothing for a press", async () => {
  const rendered = vi.fn();
  const sync = makeSync("connected");
  serve(sync, TODOS);
  render(
    <SyncContext.Provider value={sync}>
      <Profiler id="strip" onRender={rendered}>
        <PageDueStrip title={canonicalTitleOf("Alpha")}
                      titleRef={{ current: null }} />
      </Profiler>
    </SyncContext.Provider>);
  await wait();
  rendered.mockClear();
  fireEvent.mouseDown(document.body);
  await wait();
  fireEvent.mouseUp(document.body);
  await wait();
  expect(rendered).not.toHaveBeenCalled();
});

describe("during a press", () => {
  const down = (el: Element = document.body) => {
    act(() => { fireEvent.mouseDown(el, { buttons: 1 }); });
  };
  const finished = (sync: SyncFake) =>
    remote(sync, "late", "{{DONE | due: 2026-12-20}} late");

  it("no row moves under the pointer before its click", async () => {
    const { sync } = await mount(TODOS);
    down(box("also late"));
    finished(sync);
    await wait(1000);
    expect(texts()).toEqual(["late", "also late", "now"]);
    fireEvent.mouseUp(box("also late"));
    expect(texts()).toEqual(["late", "also late", "now"]);
    fireEvent.click(box("also late"));
    await wait();
    expect(texts()).toEqual(["now"]);
  });

  it("a press that ends the typing holds on after it", async () => {
    const { sync } = await mount(TODOS);
    act(() => { editor().focus(); });
    write(sync, "now", "{{TODO | due: 2026-12-29}} now");
    down(box("late"));
    act(() => { editor().blur(); });
    await wait(1000);
    expect(texts()).toContain("now");
    fireEvent.mouseUp(box("late"));
    fireEvent.click(box("late"));
    await wait();
    expect(texts()).toEqual(["also late"]);
  });

  it("a day picked in a row's date picker takes it away after the press",
    async () => {
      await mount(TODOS);
      fireEvent.click(within(row("late"))
        .getByRole("button", { name: /change date$/ }));
      const day = within(screen.getByRole("dialog", { name: "due date" }))
        .getByRole("button", { name: "Tomorrow" });
      down(day);
      fireEvent.mouseUp(day);
      fireEvent.click(day);
      await wait();
      expect(texts()).toEqual(["also late", "now"]);
    });

  const target = document.body;
  it.each<[string, () => void]>([
    ["the button's release", () => fireEvent.mouseUp(target)],
    ["a context menu", () => fireEvent.contextMenu(target)],
    ["a drop", () => fireEvent.drop(target)],
    ["a key", () => fireEvent.keyDown(target, { key: "x" })],
    ["a move with no button", () => fireEvent.mouseMove(target)],
    ["the window losing the focus", () => fireEvent.blur(window)],
  ])("%s ends it", async (_, end) => {
    const { sync } = await mount(TODOS);
    down();
    finished(sync);
    fireEvent.mouseMove(target, { buttons: 1 });
    fireEvent.blur(target);
    await wait(1000);
    expect(texts()).toContain("late");
    end();
    await wait();
    expect(texts()).toEqual(["also late", "now"]);
  });

  it("a modifier key does not end it: it may be held for the click",
    async () => {
      const { sync } = await mount(TODOS);
      down();
      finished(sync);
      for (const key of ["Shift", "Control", "Alt", "Meta"]) {
        fireEvent.keyDown(target, { key });
      }
      await wait();
      expect(texts()).toContain("late");
    });

  it.each([["mouse", true], ["touch", false]])(
    "a drag by %s is one, though the browser cancels its pointer",
    async (_, mouse) => {
      const { sync } = await mount(TODOS);
      if (mouse) down();
      act(() => { fireEvent.dragStart(target); });
      fireEvent.pointerCancel(target);
      await wait();
      finished(sync);
      expect(texts()).toContain("late");
      fireEvent.dragEnd(target);
      await wait();
      expect(texts()).toEqual(["also late", "now"]);
    });

  it("a drag ends with its handle, though that has left the page", async () => {
    const { sync } = await mount(TODOS);
    const handle = document.createElement("span");
    document.body.append(handle);
    act(() => { fireEvent.dragStart(handle); });
    finished(sync);
    handle.remove();
    await wait();
    expect(texts()).toContain("late");
    fireEvent.dragEnd(handle);
    await wait();
    expect(texts()).toEqual(["also late", "now"]);
  });

  it("one that follows another at once is not ended with it", async () => {
    const { sync } = await mount(TODOS);
    down();
    fireEvent.mouseUp(target);
    down();
    finished(sync);
    await wait();
    expect(texts()).toContain("late");
  });
});

describe("a first load that fails", () => {
  const failing = () =>
    vi.stubGlobal("fetch", async () => jsonResponse({ detail: "down" }, 500));
  const line = () => screen.queryByText(/Could not load what is due/);

  it("leaves one line, whose Retry loads", async () => {
    const sync = makeSync();
    failing();
    render(tree(sync, "today"));
    await wait();
    expect(line()).toBeInTheDocument();
    expect(strip()).toBeNull();
    fireEvent.click(button("Retry"));
    await wait();
    expect(line()).toBeInTheDocument();
    serve(sync, TODOS);
    fireEvent.click(button("Retry"));
    await wait();
    expect(line()).toBeNull();
    expect(texts()).toHaveLength(3);
  });

  it("waits with its line while a block is typed in", async () => {
    failing();
    render(tree(makeSync(), "today"));
    act(() => { editor().focus(); });
    await wait();
    expect(line()).toBeNull();
    act(() => { editor().blur(); });
    await wait();
    expect(line()).toBeInTheDocument();
  });

  it("known before the strip is there waits too", async () => {
    failing();
    const sync = makeSync();
    const { rerender } = render(tree(sync, null));
    await wait();
    act(() => { editor().focus(); });
    rerender(tree(sync, "today"));
    expect(line()).toBeNull();
    act(() => { editor().blur(); });
    await wait();
    expect(line()).toBeInTheDocument();
  });

  it("is not told of a later one: the older rows are there", async () => {
    const { sync } = await mount(TODOS);
    failing();
    act(() => { sync.emitOtherWrite(); });
    await wait(1000);
    expect(line()).toBeNull();
    expect(texts()).toHaveLength(3);
  });
});
