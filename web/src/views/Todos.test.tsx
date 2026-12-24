import { act, cleanup, fireEvent, render, screen, waitFor,
         within } from "@testing-library/react";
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

interface Stored {
  text: string; page: string; updated: number;
  /** The line it is under, and the uid of the todo it is under. */
  line?: string; parent?: string;
}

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
          .map(([uid, { text, updated, line, parent }]) => ({
            uid: uidOf(uid), text, created_at: updated, updated_at: updated,
            ...(line === undefined ? {} : {
              section: { uid: uidOf(`${uid}-line`), text: line } }),
            ...(parent === undefined ? {} : { parent: uidOf(parent) }),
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
  render(tree(sync));
  await wait();
  return { sync, server };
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

/** Each group's name and count, without its button. */
const headings = () => screen.queryAllByRole("rowheader").map((h) =>
  [...h.querySelectorAll("span")].map((el) => el.textContent).join(" "));
const section = (name: string) =>
  within(screen.getByRole("rowgroup", { name }));
const row = (text: string) =>
  screen.getByText(text, { selector: ".todo-row-text" }).closest("tr")!;
const box = (text: string) => within(row(text)).getByRole("checkbox");
const button = (text: string, name: string | RegExp) =>
  within(row(text)).getByRole("button", { name });
const notice = () => screen.queryByRole("status")?.textContent;
const sentTexts = (sync: SyncFake) => sync.sent.map(
  (ops: BlockOp[]) => ops.map((op) => "text" in op ? op.text : op.op));
const isOn = (el: Element) => document.activeElement === el;

/** Picks in the open date picker. */
const pick = (name: string) => fireEvent.click(
  within(screen.getByRole("dialog", { name: "due date" }))
    .getByRole("button", { name }));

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
  // Only the loaded page's heading can take the focus.
  await waitFor(() => expect(screen.getByRole("heading", { name: "Todos" }))
    .toHaveAttribute("tabindex", "-1"));
  cleanup();
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
  localStorage.setItem("pkm:todos-sort", "due");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("groups by due date", () => {
  it("come in order, each with its count", async () => {
    const { sync } = await mount(EVERY);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Todos");
    expect(headings()).toEqual([
      "Overdue 2", "Today 1", "Next 7 days 1", "Later 1", "No date 1",
      "Done this week 1",
    ]);
    expect(section("Overdue").getAllByRole("checkbox")).toHaveLength(2);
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
  ])("Set date, then %s, dates an undated row", async (name, day) => {
    const { sync } = await mount(EVERY);
    fireEvent.click(button("someday", "Set date"));
    pick(name);
    expect(sentTexts(sync)).toEqual([[due(day, "someday")]]);
    expect(notice()).toContain("someday");
  });

  it("only an open todo with no date says Set date", async () => {
    await mount({ ...EVERY,
                  "tuid-old": todo("{{DONE}} just finished", "Alpha", NOON) });
    expect(screen.getAllByRole("button", { name: "Set date" })).toHaveLength(1);
    // Nor are the days on the row itself.
    expect(screen.queryByRole("button", { name: "Tomorrow" })).toBeNull();
  });

  it("a dated row's chip opens the picker", async () => {
    const { sync } = await mount(EVERY);
    fireEvent.click(button("soon", /change date$/));
    pick("No date");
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

  it("nothing can be changed where editing is off", async () => {
    await mount(EVERY, { canEdit: false });
    // Only the two that sort
    expect(screen.getAllByRole("button").map((b) => b.textContent))
      .toEqual(["Topic", "Due▲"]);
    expect(row("now").cells[1].textContent).toBe("Alpha");
    expect(row("someday").textContent).not.toContain("Set");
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
    press(button("someday", "Set date"));
    press(within(screen.getByRole("dialog"))
      .getByRole("button", { name: "Today" }));
    expect(isOn(button("someday", /change date$/))).toBe(true);
  });

  it("follows a row whose date went to its Set date", async () => {
    await mount(EVERY);
    press(button("now", /change date$/));
    press(within(screen.getByRole("dialog"))
      .getByRole("button", { name: "No date" }));
    expect(isOn(button("now", "Set date"))).toBe(true);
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

    press(button("someday", "Set date"));
    press(within(screen.getByRole("dialog"))
      .getByRole("button", { name: "Tomorrow" }));
    press(screen.getByRole("button", { name: "Dismiss" }));
    expect(isOn(button("someday", /change date$/))).toBe(true);
  });

  it("Undo of Move all goes to the first row moved back", async () => {
    await mount(EVERY);
    press(screen.getByRole("button", { name: "Move all to today" }));
    press(screen.getByRole("button", { name: "Undo" }));
    expect(isOn(button("late", /change date$/))).toBe(true);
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

  it("stays out of it after a click", async () => {
    await mount(EVERY);
    fireEvent.pointerDown(box("late"));
    box("late").focus();
    fireEvent.click(box("late"));
    expect(document.activeElement).toBe(document.body);
  });
});

const under = (line: string, text: string, more: Partial<Stored> = {}) =>
  ({ ...todo(text, "TODO"), line, ...more });

const NESTED = {
  "tuid-slides": under("Work", due("2026-12-30", "slides")),
  "tuid-photos": under("Work", "{{TODO}} photos", { parent: "tuid-slides" }),
  "tuid-lend": under("Work", "{{TODO | topic: Home}} lend",
                     { parent: "tuid-slides" }),
  "tuid-beds": under("[[Garden]]", "{{WAITING}} beds"),
  "tuid-loose": todo("{{TODO}} loose", "TODO"),
  "tuid-shed": under("Garden", "{{DONE}} shed"),
};

describe("sorted by topic", () => {
  beforeEach(() => { localStorage.removeItem("pkm:todos-sort"); });

  const column = (name: string) => screen.getByRole("columnheader", { name });
  const topicPicker = () =>
    within(screen.getByRole("dialog", { name: "topic" }));
  const pickTopic = (name: string) =>
    fireEvent.click(topicPicker().getByRole("button", { name }));
  function typeTopic(name: string) {
    const field = topicPicker().getByRole("textbox", { name: "New topic" });
    fireEvent.change(field, { target: { value: name } });
    fireEvent.submit(field);
  }

  it("is the first sight, alphabetical, with those with none last", async () => {
    await mount(NESTED);
    expect(headings()).toEqual(
      ["Garden 1", "Home 1", "Work 2", "No topic 1", "Done this week 1"]);
    expect(column("Topic")).toHaveAttribute("aria-sort", "ascending");
    expect(column("Due")).not.toHaveAttribute("aria-sort");
    expect(screen.queryByText(/^under/)).toBeNull();
  });

  it("each heading sorts, and the choice is there the next time", async () => {
    await mount(NESTED);
    fireEvent.click(screen.getByRole("button", { name: "Due" }));
    expect(headings()).toEqual(
      ["Next 7 days 1", "No date 4", "Done this week 1"]);
    expect(column("Due")).toHaveAttribute("aria-sort", "ascending");
    expect(within(row("photos")).getByText("under slides")).toBeInTheDocument();
    cleanup();
    await mount(NESTED);
    expect(headings()[0]).toBe("Next 7 days 1");
    fireEvent.click(screen.getByRole("button", { name: "Topic" }));
    expect(headings()[0]).toBe("Garden 1");
    expect(localStorage.getItem("pkm:todos-sort")).toBe("topic");
  });

  it("indents a todo under its parent, and one of another topic not",
    async () => {
      await mount(NESTED);
      const indent = (text: string) =>
        row(text).style.getPropertyValue("--todo-indent");
      expect(["slides", "photos", "lend"].map(indent))
        .toEqual(["0px", "22px", "0px"]);
    });

  it("shows a long topic whole in its title, on the cell and the heading",
    async () => {
      const long = "Notes from the long meeting about everything there is";
      await mount({ "tuid-a": under(`${long}:`, "{{TODO}} a") });
      expect(screen.getAllByTitle(long).map((el) => el.textContent))
        .toEqual([long, long]);
    });

  it("names the page beside the link, unless it is TODO", async () => {
    await mount({ ...NESTED, "tuid-far": todo("{{TODO}} far", "Alpha") });
    expect(within(row("far")).getByRole("link", { name: "Alpha" }))
      .toHaveAttribute("href", "/page/Alpha#tuid-far");
    expect(within(row("loose")).getByRole("link", { name: "Open on TODO" }))
      .toHaveAttribute("href", "/page/TODO#tuid-loose");
  });

  it("says Waiting beside the words, not the date", async () => {
    await mount(NESTED);
    expect(row("beds").cells[0].textContent).toBe("beds Waiting");
    expect(row("beds").cells[2].textContent).toBe("Set date");
  });

  it("a picked topic moves the row, and Undo brings it back", async () => {
    const { sync } = await mount(NESTED);
    fireEvent.click(button("loose", "Set topic"));
    pickTopic("Work");
    expect(section("Work").getByText("loose")).toBeInTheDocument();
    expect(notice()).toContain('Topic Work: "loose"');
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(section("No topic").getByText("loose")).toBeInTheDocument();
    expect(sentTexts(sync)).toEqual(
      [["{{TODO | topic: Work}} loose"], ["{{TODO}} loose"]]);
  });

  it("a new topic is a new group", async () => {
    const { sync } = await mount(NESTED);
    fireEvent.click(button("beds", /change topic$/));
    typeTopic("Attic");
    expect(headings()[0]).toBe("Attic 1");
    expect(sentTexts(sync)).toEqual([["{{WAITING | topic: Attic}} beds"]]);
  });

  it("clearing goes back to the topic of the place, and says which",
    async () => {
      const { sync } = await mount(NESTED);
      fireEvent.click(button("lend", /change topic$/));
      pickTopic("Use its section: Work");
      expect(section("Work").getByText("lend")).toBeInTheDocument();
      expect(sentTexts(sync)).toEqual([["{{TODO}} lend"]]);
    });

  it("the topic its line gives it already is not written", async () => {
    const { sync } = await mount(NESTED);
    fireEvent.click(button("slides", /change topic$/));
    pickTopic("Work");
    fireEvent.click(button("slides", /change topic$/));
    typeTopic("work");
    expect(sync.sent).toEqual([]);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("the keyboard goes with the row to its topic", async () => {
    await mount(NESTED);
    press(button("loose", "Set topic"));
    press(topicPicker().getByRole("button", { name: "Garden" }));
    expect(section("Garden").getByText("loose")).toBeInTheDocument();
    expect(isOn(button("loose", "Topic Garden, change topic"))).toBe(true);
    press(screen.getByRole("button", { name: "Undo" }));
    expect(isOn(button("loose", "Set topic"))).toBe(true);
  });

  it("each control says which todo it is for", async () => {
    await mount(NESTED);
    const inRow = within(row("loose"));
    for (const el of [inRow.getByRole("button", { name: "Set topic" }),
                      inRow.getByRole("button", { name: "Set date" }),
                      inRow.getByRole("link", { name: "Open on TODO" })]) {
      expect(el).toHaveAccessibleDescription("loose");
    }
    expect(button("slides", /change date$/)).toHaveAccessibleDescription("slides");
  });

  describe("while a popover is open", () => {
    type Mounted = Awaited<ReturnType<typeof mount>>;
    /** Another device's `ops`, told to this tab; `stored` is what the server
     * then answers with. */
    function elsewhere({ sync }: Mounted, ops: BlockOp[],
                       stored: () => void = () => undefined) {
      stored();
      act(() => sync.emit({ client_id: clientIdOf("other"), ts: NOON, ops }));
    }
    const say = (tag: string, text: string): BlockOp =>
      ({ op: "update_text", uid: uidOf(tag), text });
    const gone = (tag: string): BlockOp => ({ op: "delete", uid: uidOf(tag) });
    const order = () => screen.getAllByRole("rowgroup").slice(1).map((group) =>
      [...group.querySelectorAll(".todo-row-text")].map((el) => el.textContent));
    const field = () =>
      topicPicker().getByRole<HTMLInputElement>("textbox", { name: "New topic" });
    /** The picker of `text` by keyboard, with `typed` in its field. */
    function typeIn(text: string, typed: string) {
      press(button(text, /topic$/));
      const el = field();
      el.focus();
      fireEvent.keyDown(el, { key: "B" });
      fireEvent.change(el, { target: { value: typed } });
      return el;
    }
    const heading = () => screen.getByRole("heading", { level: 1 });
    /** A copy that a test may change. */
    const stored = () => structuredClone(NESTED) as Record<string, Stored>;

    const renamed = (todos: Record<string, Stored>, tag: string, line: string) =>
      [say(`${tag}-line`, line), () => { todos[tag].line = line; }] as const;
    const reworded = (todos: Record<string, Stored>, tag: string, text: string) =>
      [say(tag, text), () => { todos[tag].text = text; }] as const;
    const deleted = (todos: Record<string, Stored>, tag: string) =>
      [gone(tag), () => { delete todos[tag]; }] as const;

    it.each([
      ["the line it is under is renamed", (t: Record<string, Stored>) =>
        [renamed(t, "tuid-beds", "Attic")]],
      ["it gets a topic of its own", (t: Record<string, Stored>) =>
        [reworded(t, "tuid-beds", "{{WAITING | topic: Work}} beds")]],
      ["it gets a date", (t: Record<string, Stored>) =>
        [reworded(t, "tuid-beds", "{{WAITING | due: 2026-12-01}} beds")]],
      ["it is finished", (t: Record<string, Stored>) =>
        [reworded(t, "tuid-beds", "{{DONE}} beds")]],
      ["another moves into its group", (t: Record<string, Stored>) =>
        [reworded(t, "tuid-loose", "{{TODO | topic: Garden}} loose")]],
      ["another is deleted", (t: Record<string, Stored>) =>
        [deleted(t, "tuid-loose")]],
      ["every other one is deleted", (t: Record<string, Stored>) =>
        Object.keys(NESTED).filter((tag) => tag !== "tuid-beds")
          .map((tag) => deleted(t, tag))],
      ["it is deleted", (t: Record<string, Stored>) =>
        [deleted(t, "tuid-beds")]],
    ])("nothing moves and no typing is lost when %s", async (_, changes) => {
      const todos = stored();
      const page = await mount(todos);
      const before = order();
      const el = typeIn("beds", "Big");
      for (const [op, store] of changes(todos)) elsewhere(page, [op], store);
      for (const reload of [false, true]) {
        if (reload) {
          const asked = page.server.asked;
          await wait(400);
          expect(page.server.asked).toBeGreaterThan(asked);
        }
        expect(field()).toBe(el);
        expect(el.value).toBe("Big");
        expect(isOn(el)).toBe(true);
        expect(order()).toEqual(before);
      }
      expect(page.sync.sent).toEqual([]);
    });

    it("another that is added shows once it closes", async () => {
      const todos = stored();
      const page = await mount(todos);
      const before = order();
      const el = typeIn("beds", "Big");
      todos["tuid-new"] = under("Garden", "{{TODO}} brand new");
      act(() => page.sync.emitOtherWrite());
      await wait(400);
      expect(order()).toEqual(before);
      expect(isOn(el)).toBe(true);
      fireEvent.keyDown(el, { key: "Escape" });
      expect(section("Garden").getByText("brand new")).toBeInTheDocument();
      expect(isOn(button("beds", /change topic$/))).toBe(true);
    });

    it("the row shows what is new of it, where it was", async () => {
      const page = await mount(stored());
      typeIn("loose", "Big");
      elsewhere(page, [say("tuid-loose",
        "{{TODO | due: 2026-12-24 | topic: Work}} loose ends")]);
      const cells = [...row("loose ends").cells].map((c) => c.textContent.trim());
      expect(cells.slice(0, 3)).toEqual(["loose ends", "Work", "Tomorrow"]);
      expect(section("No topic").getByText("loose ends")).toBeInTheDocument();
    });

    it("what is typed goes to the todo as it now is, which then moves",
      async () => {
        const page = await mount(stored());
        const el = typeIn("beds", "Big");
        elsewhere(page, [say("tuid-beds-line", "Attic"),
                         say("tuid-beds", "{{DOING | due: 2026-12-24}} all beds")]);
        fireEvent.submit(el);
        expect(sentTexts(page.sync)).toEqual(
          [["{{DOING | due: 2026-12-24 | topic: Big}} all beds"]]);
        expect(section("Big").getByText("all beds")).toBeInTheDocument();
        expect(isOn(button("all beds", "Topic Big, change topic"))).toBe(true);
      });

    it("Escape lets the row go where it belongs, with the focus", async () => {
      const page = await mount(stored());
      const el = typeIn("beds", "Big");
      elsewhere(page, [say("tuid-beds-line", "Attic")]);
      expect(headings()).not.toContain("Attic 1");
      fireEvent.keyDown(el, { key: "Escape" });
      expect(section("Attic").getByText("beds")).toBeInTheDocument();
      expect(isOn(button("beds", "Topic Attic, change topic"))).toBe(true);
      expect(page.sync.sent).toEqual([]);
    });

    it.each(["submit", "Escape"])(
      "a deleted todo gets nothing, and %s leaves the focus on no control",
      async (how) => {
        const page = await mount(stored());
        // Another comes after it in its group.
        const el = typeIn("slides", "Big");
        elsewhere(page, [gone("tuid-slides")]);
        if (how === "submit") fireEvent.submit(el);
        else fireEvent.keyDown(el, { key: "Escape" });
        expect(screen.queryByText("slides")).toBeNull();
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(page.sync.sent).toEqual([]);
        expect(isOn(heading())).toBe(true);
      });

    it("a topic no longer in use stays under the focus", async () => {
      const page = await mount(stored());
      press(button("lend", /change topic$/));
      const home = topicPicker().getByRole("button", { name: "Home" });
      expect(isOn(home)).toBe(true);
      elsewhere(page, [say("tuid-lend", "{{TODO}} lend")]);
      expect(isOn(home)).toBe(true);
      const back = topicPicker().getByRole("button", { name: /^Use its section/ });
      back.focus();
      fireEvent.click(back);
      expect(page.sync.sent).toEqual([]);
    });

    it("sorting is still the user's to do, and closes it", async () => {
      const page = await mount(stored());
      typeIn("beds", "Big");
      const sort = screen.getByRole("button", { name: "Due" });
      sort.focus();
      fireEvent.click(sort);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(headings()[0]).toBe("Next 7 days 1");
      expect(isOn(sort)).toBe(true);
      elsewhere(page, [say("tuid-beds", due("2026-12-23", "beds"))]);
      expect(headings()[0]).toBe("Today 1");
    });

    const dates = () =>
      within(screen.getByRole("dialog", { name: "due date" }));

    it.each([
      ["gets a date", "loose", "tuid-loose", due("2026-12-01", "loose")],
      ["loses its date", "slides", "tuid-slides", "{{TODO}} slides"],
      ["gets another date", "slides", "tuid-slides", due("2026-12-01", "slides")],
    ])("the date picker stays, on its button, when its todo %s",
      async (_, text, tag, now) => {
        localStorage.setItem("pkm:todos-sort", "due");
        const page = await mount(stored());
        const before = order();
        press(button(text, /date$/));
        const next = dates().getByRole("button", { name: "next month" });
        next.focus();
        elsewhere(page, [say(tag, now)]);
        expect(isOn(next)).toBe(true);
        expect(order()).toEqual(before);
        press(dates().getByRole("button", { name: "Today" }));
        expect(sentTexts(page.sync)).toEqual([[due("2026-12-23", text)]]);
        expect(section("Today").getByText(text)).toBeInTheDocument();
        expect(isOn(button(text, /change date$/))).toBe(true);
      });

    it("Set date closes when its todo is finished, onto no control",
      async () => {
        const page = await mount(stored());
        press(button("loose", "Set date"));
        dates().getByRole("button", { name: "Today" }).focus();
        elsewhere(page, [say("tuid-loose", "{{DONE}} loose")]);
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(isOn(heading())).toBe(true);
        expect(page.sync.sent).toEqual([]);
      });
  });

  it("has no Move all to today", async () => {
    await mount(EVERY);
    expect(screen.queryByRole("button", { name: "Move all to today" }))
      .toBeNull();
  });
});
