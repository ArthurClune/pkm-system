import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockOp } from "../api/ops";
import type { TodosPayload } from "../api/payloads";
import { todoOf } from "../grammar/todo";
import type { DeliveryOutcome, WriteTicket } from "../sync/opQueue";
import { SyncContext } from "../sync/SyncProvider";
import { canonicalTitleOf, clientIdOf, defer, jsonResponse, makeSync,
         pageIdOf, pagePayload, ticketIdOf, uidOf, type SyncFake } from "../test-helpers";
import { TodoFeedProvider } from "../todos/TodoFeedProvider";
import { Todos } from "./Todos";

const DAY = 24 * 60 * 60 * 1000;
const NOON = new Date(2026, 11, 23, 12).getTime(); // a Wednesday

interface Stored { text: string; page: string; updated: number }

/** Answers /api/todos with `todos` and what the tab sent applied. */
function serve(sync: SyncFake, todos: Record<string, Stored>) {
  const server = { down: false, asked: 0,
                   /** Keeps the answer with finished todos back. */
                   holdDone: null as Promise<void> | null };
  const now = () => {
    const all = new Map(Object.entries(todos));
    for (const op of sync.sent.flat()) {
      if (op.op === "update_text") {
        const old = all.get(op.uid)!;
        all.set(op.uid, { ...old, text: op.text, updated: Date.now() });
      } else if (op.op === "create") {
        all.set(op.uid, { text: op.text, page: op.page_title,
                          updated: Date.now() });
      }
    }
    return [...all];
  };
  const answer = (done: boolean): TodosPayload => {
    const rows = now().filter(
      ([, { text }]) => (todoOf(text)?.state === "DONE") === done);
    const pages = [...new Set(rows.map(([, r]) => r.page))].sort();
    return {
      total: rows.length,
      groups: pages.map((page, i) => ({
        page_id: pageIdOf(i + 1), page_title: canonicalTitleOf(page),
        items: rows.filter(([, r]) => r.page === page)
          .map(([uid, { text, updated }]) => ({
            uid: uidOf(uid), text, created_at: updated, updated_at: updated,
          })),
      })),
    };
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://app.test");
    if (url.pathname === "/api/block-refs") {
      return jsonResponse({ block_ref_texts: {
        "tuid-ref": { text: "the plan", page_title: "Plans" },
      } });
    }
    if (url.pathname !== "/api/todos") {
      return jsonResponse(pagePayload(canonicalTitleOf("TODO"), []));
    }
    server.asked += 1;
    const done = url.searchParams.get("status") === "done";
    const response = server.down ? jsonResponse({ detail: "down" }, 500)
      : jsonResponse(answer(done));
    if (done && server.holdDone) await server.holdDone;
    return response;
  }));
  return server;
}

const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

const tree = (sync: SyncFake, page: ReactNode = <Todos />) => (
  <SyncContext.Provider value={sync}>
    <MemoryRouter><TodoFeedProvider>{page}</TodoFeedProvider></MemoryRouter>
  </SyncContext.Provider>
);

async function mount(todos: Record<string, Stored>,
                     { canEdit = true, down = false } = {}) {
  const sync = makeSync("connected", { canEdit });
  const server = serve(sync, todos);
  server.down = down;
  const { rerender } = render(tree(sync));
  await wait();
  return { sync, server, rerender };
}

/** The page opened from another one, whose feed holds only open todos.
 * `before` runs in between. */
async function open(todos: Record<string, Stored>,
                    before: (server: ReturnType<typeof serve>) => void) {
  const sync = makeSync("connected", { canEdit: true });
  const server = serve(sync, todos);
  const { rerender } = render(tree(sync, null));
  await wait();
  before(server);
  rerender(tree(sync));
  await wait();
  return server;
}

/** The next write is refused once `refuse` is called. */
function refuseNext(sync: SyncFake) {
  const out = defer<DeliveryOutcome>();
  const enqueue = sync.enqueue;
  sync.enqueue = (ops, scope = []) => {
    sync.enqueue = enqueue;
    const ticket: WriteTicket = {
      id: ticketIdOf("refused"), scope, delivered: out.promise,
      settled: Promise.resolve({ status: "persisted", pending: 1 }),
    };
    sync.emitLocal({ ticket, ops });
    return ticket;
  };
  return () => act(async () => {
    out.resolve({ status: "failed", error: "no room" });
    await out.promise;
  });
}

const todo = (text: string, page = "Alpha", updated = NOON): Stored =>
  ({ text, page, updated });
const due = (day: string, text: string, state = "TODO") =>
  `{{${state} | due: ${day}}} ${text}`;

const EVERY = {
  "tuid-late": todo(due("2026-12-20", "late")),
  "tuid-later": todo(due("2026-12-21", "also late"), "Beta"),
  "tuid-now": todo(due("2026-12-23", "now")),
  "tuid-soon": todo(due("2026-12-30", "soon")),
  "tuid-far": todo(due("2026-12-31", "far")),
  "tuid-some": todo("{{TODO}} someday"),
  "tuid-done": todo(due("2026-12-22", "finished", "DONE"), "Alpha", NOON - DAY),
  "tuid-old": todo("{{DONE}} long finished", "Alpha", NOON - 8 * DAY),
};

const headings = () =>
  screen.queryAllByRole("heading", { level: 2 }).map((h) => h.textContent);
const section = (name: string) =>
  within(screen.getByRole("region", { name }));
const row = (text: string) => screen.getByText(text).closest("li")!;
const box = (text: string) => within(row(text)).getByRole("checkbox");
const button = (text: string, name: string | RegExp) =>
  within(row(text)).getByRole("button", { name });
const notice = () => screen.queryByRole("status")?.textContent;
const sentTexts = (sync: SyncFake) => sync.sent.map(
  (ops: BlockOp[]) => ops.map((op) => "text" in op ? op.text : op.op));
const isOn = (el: Element) => document.activeElement === el;

/** A press by keyboard: the key goes down on the control, then it acts. */
function press(el: HTMLElement) {
  el.focus();
  fireEvent.keyDown(el, { key: " " });
  fireEvent.click(el);
}

// Once, on the real clock: later mounts start with the loaded page.
beforeAll(async () => {
  render(
    <SyncContext.Provider value={makeSync()}><Todos /></SyncContext.Provider>);
  expect(screen.getByRole("heading", { name: "Todos" })).toBeInTheDocument();
  expect(screen.getByText("Loading…")).toBeInTheDocument();
  await screen.findByRole("textbox", { name: "Add a todo" });
  cleanup();
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("sections", () => {
  it("come in order, each with its count", async () => {
    const { sync } = await mount(EVERY);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Todos");
    expect(headings()).toEqual([
      "Overdue 2", "Today 1", "Next 7 days 1", "Later 1", "No date 1",
      "Done this week 1",
    ]);
    expect(section("Overdue").getAllByRole("listitem")).toHaveLength(2);
    expect(section("Done this week").getByRole("checkbox")).toBeChecked();
    expect(screen.queryByText("long finished")).toBeNull();
    // Looking changes nothing.
    expect(sync.sent).toEqual([]);
  });

  it("are left out when empty", async () => {
    await mount({ "tuid-now": EVERY["tuid-now"] });
    expect(headings()).toEqual(["Today 1"]);
  });

  it("move on at midnight, finished ones too", async () => {
    await mount({ ...EVERY, "tuid-old": todo(
      "{{DONE}} long finished", "Alpha", NOON - 7 * DAY + 60_000) });
    expect(headings()).toContain("Done this week 2");
    await wait(12 * 60 * 60 * 1000 + 1000);
    expect(headings()).toEqual([
      "Overdue 3", "Next 7 days 2", "No date 1", "Done this week 1",
    ]);
  });

  it("one line says so when there are none", async () => {
    await mount({});
    expect(headings()).toEqual([]);
    expect(screen.getByText("No open todos, and none done this week."))
      .toBeInTheDocument();
  });

  it("the line waits until the finished ones were read", async () => {
    const held = defer<void>();
    await open({ "tuid-done": EVERY["tuid-done"] },
               (server) => { server.holdDone = held.promise; });
    expect(screen.queryByText(/^No open todos/)).toBeNull();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    held.resolve();
    await wait();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(headings()).toEqual(["Done this week 1"]);
  });

  it("the line is not shown beside a failure to read them", async () => {
    await open({}, (server) => { server.down = true; });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(/^No open todos/)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("shows what a block ref points to", async () => {
    await mount({ "tuid-now": todo("{{TODO}} do ((tuid-ref))") });
    await wait(10);
    expect(screen.getByText("the plan")).toBeInTheDocument();
  });
});

describe("loading", () => {
  it("says so before the first answer", () => {
    vi.stubGlobal("fetch", () => new Promise(() => undefined));
    render(
      <SyncContext.Provider value={makeSync()}>
        <MemoryRouter>
          <TodoFeedProvider><Todos /></TodoFeedProvider>
        </MemoryRouter>
      </SyncContext.Provider>);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText(/^No open todos/)).toBeNull();
  });

  it("a failed first load offers Retry", async () => {
    const { server } = await mount(EVERY, { down: true });
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load todos");
    expect(screen.queryByText("Loading…")).toBeNull();
    server.down = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await wait();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(headings()).toContain("Overdue 2");
  });

  it("a later failure leaves the list up, and says it may be old", async () => {
    const { sync, server } = await mount(EVERY);
    server.down = true;
    act(() => sync.emit({ client_id: clientIdOf("other"), ts: NOON, ops: [
      { op: "update_text", uid: uidOf("tuid-now"), text: "{{TODO}} now" }] }));
    await wait(400);
    expect(headings()).toContain("No date 2");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not refresh todos");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});

describe("changes", () => {
  it("a tick moves the row to Done this week, and Undo brings it back",
    async () => {
      const { sync } = await mount(EVERY);
      fireEvent.click(box("now"));
      expect(section("Done this week").getByText("now")).toBeInTheDocument();
      expect(headings()).not.toContain("Today 1");
      expect(notice()).toContain('Done: "now"');
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(section("Today").getByText("now")).toBeInTheDocument();
      expect(sentTexts(sync)).toEqual([
        [due("2026-12-23", "now", "DONE")], [due("2026-12-23", "now")]]);
      await wait(400);
      expect(section("Today").getByText("now")).toBeInTheDocument();
    });

  it.each([
    ["Today", "2026-12-23"], ["Tomorrow", "2026-12-24"],
    ["Next week", "2026-12-28"],
  ])("%s dates an undated row", async (name, day) => {
    const { sync } = await mount(EVERY);
    fireEvent.click(button("someday", name));
    expect(sentTexts(sync)).toEqual([[due(day, "someday")]]);
    expect(notice()).toContain("someday");
  });

  it("only undated rows have those buttons", async () => {
    await mount(EVERY);
    expect(screen.getAllByRole("button", { name: "Tomorrow" })).toHaveLength(1);
  });

  it("a dated row's chip opens the picker", async () => {
    const { sync } = await mount(EVERY);
    fireEvent.click(button("soon", /change date$/));
    const dialog = screen.getByRole("dialog", { name: "due date" });
    fireEvent.click(within(dialog).getByRole("button", { name: "No date" }));
    expect(sentTexts(sync)).toEqual([["{{TODO}} soon"]]);
    expect(section("No date").getByText("soon")).toBeInTheDocument();
  });

  it("Move all to today is one change with one Undo", async () => {
    const { sync } = await mount(EVERY);
    fireEvent.click(section("Overdue").getByRole(
      "button", { name: "Move all to today" }));
    expect(headings().slice(0, 2)).toEqual(["Today 3", "Next 7 days 1"]);
    expect(screen.queryByRole("button", { name: "Move all to today" }))
      .toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(headings().slice(0, 2)).toEqual(["Overdue 2", "Today 1"]);
    expect(sentTexts(sync)).toEqual([
      [due("2026-12-23", "late"), due("2026-12-23", "also late")],
      [due("2026-12-20", "late"), due("2026-12-21", "also late")],
    ]);
  });

  it("Move all to today leaves a todo finished meanwhile", async () => {
    const { sync } = await mount(EVERY);
    const all = screen.getByRole("button", { name: "Move all to today" });
    act(() => {
      // In the click's own task, so before the list shows it.
      sync.emit({ client_id: clientIdOf("other"), ts: NOON, ops: [
        { op: "update_text", uid: uidOf("tuid-late"),
          text: due("2026-12-20", "late", "DONE") }] });
      all.click();
    });
    expect(sentTexts(sync)).toEqual([[due("2026-12-23", "also late")]]);
  });

  it("the add line adds to the list", async () => {
    await mount(EVERY);
    const input = screen.getByRole("textbox", { name: "Add a todo" });
    fireEvent.change(input, { target: { value: "ring Sam thu" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    await wait();
    expect(section("Next 7 days").getByText("ring Sam")).toBeInTheDocument();
    expect(notice()).toContain('Added to TODO, due tomorrow: "ring Sam"');
  });

  it("nothing can be changed where editing is off", async () => {
    await mount(EVERY, { canEdit: false });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    for (const el of screen.getAllByRole("checkbox")) expect(el).toBeDisabled();
  });
});

describe("focus after a change by keyboard", () => {
  it("follows a ticked row", async () => {
    await mount(EVERY);
    press(box("late"));
    expect(section("Done this week").getByText("late")).toBeInTheDocument();
    expect(isOn(box("late"))).toBe(true);
  });

  it("follows a dated row to its chip", async () => {
    await mount(EVERY);
    press(button("someday", "Today"));
    expect(isOn(button("someday", /change date$/))).toBe(true);
  });

  it("follows a row whose date went to its first date button", async () => {
    await mount(EVERY);
    press(button("now", /change date$/));
    press(within(screen.getByRole("dialog"))
      .getByRole("button", { name: "No date" }));
    expect(isOn(button("now", "Today"))).toBe(true);
  });

  it("goes to the heading when its button is gone", async () => {
    await mount(EVERY);
    press(screen.getByRole("button", { name: "Move all to today" }));
    expect(isOn(screen.getByRole("heading", { level: 1 }))).toBe(true);
  });

  it("Undo and Dismiss go to the row they were about", async () => {
    await mount(EVERY);
    press(box("late"));
    press(screen.getByRole("button", { name: "Undo" }));
    expect(section("Overdue").getByText("late")).toBeInTheDocument();
    expect(isOn(box("late"))).toBe(true);

    press(button("someday", "Tomorrow"));
    press(screen.getByRole("button", { name: "Dismiss" }));
    expect(isOn(button("someday", /change date$/))).toBe(true);
  });

  it("Undo of Move all goes to the first row moved back", async () => {
    await mount(EVERY);
    press(screen.getByRole("button", { name: "Move all to today" }));
    press(screen.getByRole("button", { name: "Undo" }));
    expect(isOn(button("late", /change date$/))).toBe(true);
  });

  it.each(["Undo", "Dismiss"])("%s of an add goes to the add line",
    async (name) => {
      await mount(EVERY);
      const input = screen.getByRole("textbox", { name: "Add a todo" });
      fireEvent.change(input, { target: { value: "ring Sam" } });
      fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
      press(screen.getByRole("button", { name }));
      await wait();
      expect(isOn(input)).toBe(true);
    });

  it("goes back with a row whose change is refused", async () => {
    const { sync } = await mount(EVERY);
    const refuse = refuseNext(sync);
    press(box("late"));
    expect(section("Done this week").getByText("late")).toBeInTheDocument();
    await refuse();
    expect(section("Overdue").getByText("late")).toBeInTheDocument();
    expect(isOn(box("late"))).toBe(true);
  });

  it("is not taken later when the change altered nothing", async () => {
    const { sync } = await mount(EVERY);
    press(button("now", /change date$/));
    press(within(screen.getByRole("dialog"))
      .getByRole("button", { name: "Today" }));
    expect(sync.sent).toEqual([]);
    // A press on the page itself.
    fireEvent.pointerDown(document.body);
    act(() => { (document.activeElement as HTMLElement).blur(); });
    act(() => sync.emit({ client_id: clientIdOf("other"), ts: NOON, ops: [
      { op: "update_text", uid: uidOf("tuid-now"), text: "{{TODO}} now" }] }));
    expect(section("No date").getByText("now")).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  it("scrolls to the row for the keyboard's own change only", async () => {
    const { sync } = await mount(EVERY);
    const focused = vi.spyOn(HTMLElement.prototype, "focus");
    press(box("late"));
    expect(isOn(box("late"))).toBe(true);
    expect(focused.mock.lastCall?.[0]?.preventScroll ?? false).toBe(false);
    await wait();

    act(() => sync.emit({ client_id: clientIdOf("other"), ts: NOON, ops: [
      { op: "update_text", uid: uidOf("tuid-late"),
        text: due("2026-12-20", "late") }] }));
    expect(section("Overdue").getByText("late")).toBeInTheDocument();
    expect(isOn(box("late"))).toBe(true);
    expect(focused.mock.lastCall).toEqual([{ preventScroll: true }]);
    focused.mockRestore();
  });

  it("goes back to the add line when that was hidden for a while", async () => {
    const { sync, rerender } = await mount(EVERY);
    const line = () => screen.queryByRole("textbox", { name: "Add a todo" });
    act(() => { line()!.focus(); });
    rerender(tree({ ...sync, canEdit: false }));
    expect(line()).toBeNull();
    expect(document.activeElement).toBe(document.body);
    rerender(tree(sync));
    act(() => sync.emit({ client_id: clientIdOf("other"), ts: NOON, ops: [
      { op: "update_text", uid: uidOf("tuid-now"), text: "{{TODO}} now" }] }));
    expect(isOn(line()!)).toBe(true);
  });

  it("stays out of it after a click", async () => {
    await mount(EVERY);
    fireEvent.pointerDown(box("late"));
    box("late").focus();
    fireEvent.click(box("late"));
    expect(document.activeElement).toBe(document.body);
  });
});
