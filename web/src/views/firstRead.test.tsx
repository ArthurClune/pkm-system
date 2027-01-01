import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalTitle } from "../api/brands";
import { setOfflineGateway } from "../api/offlineGateway";
import type { BlockOp } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import { EditableSidebarPanel } from "../components/EditableSidebarPanel";
import { DndProvider, useDnd } from "../dnd/DndContext";
import { acquireOutlineSession, isOutlineSessionActive,
         peekOutlineSession, repairActiveOutlineSessions, retryPutOffReads,
         trackActiveOutlineWrite, trackLeftoverWrite }
  from "../outline/outlineSessions";
import { applyOps } from "../outline/tree";
import { performUndo, resetHistory } from "../outline/undoManager";
import { handleLocalApi } from "../replica/localApi/router";
import { enqueueBatch } from "../replica/queue";
import { sha256Hex } from "../replica/sha256";
import { openTestDb, type TestDb } from "../replica/testDb";
import type { DeliveryOutcome, WriteOutcome } from "../sync/opQueue";
import { SyncContext } from "../sync/SyncProvider";
import { batchIdOf, block, canonicalTitleOf, clientIdOf, defer, isoDateOf,
         journalBacklinks, jsonResponse, makeSync, orderIdxOf, pageIdOf,
         pagePayload, ticketIdOf, uidOf, type SyncFake } from "../test-helpers";
import { TodoFeedProvider } from "../todos/TodoFeedProvider";
import { useTodoWrites } from "../todos/useTodoWrites";
import { Journal } from "./Journal";
import { PageView } from "./PageView";

const NOTES = canonicalTitleOf("Notes");
const MILK = uidOf("tuid-milk");
const START = "Click to start writing…";

const at = (raw: string, text: string, n: number) =>
  block(raw, text, { order_idx: orderIdxOf(n) });
const notes = () => [
  at("tuid-intro", "intro", 0), at("tuid-milk", "{{TODO}} milk", 1),
  at("tuid-last", "last line", 2),
];

let minted = 0;
const undelivered: (() => void)[] = [];

/** The writes the replica holds, oldest first. */
let stored: BlockOp[][] = [];
const PERSISTED: WriteOutcome = { status: "persisted", pending: 1 };
/** What becomes of a write that the replica would not take. */
const IN_MEMORY: WriteOutcome = { status: "failed", error: new Error("full") };

/** A queue that holds every write back, announced as SyncProvider does.
 * `storing` says when the replica has the next write, or that it does not. */
function holdingSync(onEnqueue: (ops: BlockOp[]) => void = () => undefined) {
  const delivered = defer<DeliveryOutcome>();
  const sync = makeSync("connected", { canEdit: true });
  const plain = sync.enqueue;
  const queue = {
    sync, storing: Promise.resolve(PERSISTED),
    deliver: () => act(async () => {
      resolve();
      await vi.advanceTimersByTimeAsync(0);
    }),
  };
  sync.enqueue = (ops, scope) => {
    onEnqueue(ops);
    const settled = queue.storing.then((outcome) => {
      if (outcome.status === "persisted") stored.push(ops);
      return outcome;
    });
    const ticket = { ...plain(ops, scope), settled,
                     delivered: delivered.promise,
                     id: ticketIdOf(`held-${minted++}`) };
    trackActiveOutlineWrite(ticket, ops);
    return ticket;
  };
  const resolve = () => {
    stored = [];
    delivered.resolve({ status: "delivered" });
  };
  undelivered.push(resolve);
  return queue;
}

interface Server {
  pages: Record<string, BlockNode[]>;
  /** Runs before each page read answers. */
  hold: (() => Promise<void>) | null;
  /** Runs before the journal is sent, its blocks already read. */
  holdJournal: (() => Promise<void>) | null;
  /** Page reads answer 500, from the replica too. */
  down: boolean;
  /** The replica answers. */
  replica: boolean;
  /** The socket is known to be down. */
  offline: boolean;
  /** Requests fail, though the socket still counts as connected. */
  unreachable: boolean;
  /** This device made its page, and the server has not told it so. */
  madeHere: CanonicalTitle[];
  /** Runs before the replica's answer is sent, already read. */
  holdReplica: (() => Promise<void>) | null;
  /** The pull did not finish in time: the replica's own older pages, and
   * when a pull has caught it up. */
  behind: { pages: Server["pages"]; until: Promise<void> } | null;
  reads: number;
  replicaReads: number;
}

const titleIn = (path: string) => canonicalTitleOf(
  decodeURIComponent(path.slice("/api/page/".length)));

const TODAY = canonicalTitleOf("December 23rd, 2026");

const journalOf = (pages: Server["pages"]) => ({
  days: [{ date: isoDateOf("2026-12-23"), title: TODAY, exists: true,
           blocks: pages[TODAY] ?? [], backlinks: journalBacklinks() }],
  block_ref_texts: {},
});

/** The replica's page: the server's, with every stored write on it. */
async function askReplica(server: Server, path: string, caughtUp = false) {
  if (!server.replica) return { handled: false as const };
  server.replicaReads++;
  if (server.down) return { handled: true as const, status: 500, body: {} };
  if (path.startsWith("/api/journal")) {
    return { handled: true as const, status: 200,
             body: journalOf(server.behind?.pages ?? server.pages) };
  }
  const title = titleIn(path);
  const own = server.madeHere.includes(title)
    ? { page: { id: pageIdOf(-1), title, created_at: 1, updated_at: 1 } } : {};
  const pages = server.behind?.pages ?? server.pages;
  const behindUntil = caughtUp ? server.behind?.until : undefined;
  const made = title in pages || stored.flat().some(
    (op) => op.op === "create" && op.page_title === title);
  const blocks = stored.reduce((tree, ops) => applyOps(tree, ops, title),
                               pages[title] ?? []);
  if (server.holdReplica) await server.holdReplica();
  return made
    ? { handled: true as const, status: 200, body: pagePayload(title, blocks, own),
        behindUntil }
    : { handled: true as const, status: 404, body: { detail: "not found" },
        behindUntil };
}

function serve(pages: Server["pages"]): Server {
  const server: Server = {
    pages, hold: null, holdJournal: null, down: false, replica: true,
    offline: false, unreachable: false, madeHere: [],
    holdReplica: null, behind: null, reads: 0, replicaReads: 0,
  };
  setOfflineGateway({
    offline: () => server.offline,
    handle: (path, _init, opts) => askReplica(server, path, opts?.caughtUp),
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://app.test");
    if (url.pathname === "/api/journal") {
      const answer = jsonResponse(journalOf(server.pages));
      if (server.holdJournal) await server.holdJournal();
      if (server.unreachable) throw new TypeError("Failed to fetch");
      return answer;
    }
    if (url.pathname === "/api/todos") {
      const groups = Object.entries(server.pages).map(([title, blocks]) => ({
        page_id: pageIdOf(1), page_title: canonicalTitleOf(title),
        items: blocks.filter((b) => b.text.startsWith("{{TODO}}"))
          .map(({ uid, text }) => ({
            uid, text, created_at: 1, updated_at: 1,
          })),
      }));
      return jsonResponse({ total: groups.length, groups });
    }
    if (!url.pathname.startsWith("/api/page/")) return jsonResponse({}, 404);
    server.reads++;
    if (server.hold) await server.hold();
    if (server.unreachable) throw new TypeError("Failed to fetch");
    if (server.down) return jsonResponse({ detail: "down" }, 500);
    const title = titleIn(url.pathname);
    return title in server.pages
      ? jsonResponse(pagePayload(title, server.pages[title]))
      : jsonResponse({ detail: "not found" }, 404);
  }));
  return server;
}

/** The server, whose first page read answers late with `blocks`. */
function heldPage(server: Server, blocks: BlockNode[], until: Promise<void>) {
  const plain = globalThis.fetch;
  let first = true;
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!first || !String(input).startsWith("/api/page/")) {
      return plain(input, init);
    }
    first = false;
    server.reads++;
    await until;
    return jsonResponse(pagePayload(NOTES, blocks));
  });
}

let writes: ReturnType<typeof useTodoWrites>;
function TodoList() {
  writes = useTodoWrites();
  return <Link to="/page/Notes">open the page</Link>;
}

const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Returns what a skipped op does: every view refetches. */
async function mountList(sync: SyncFake, beside: React.ReactNode = null) {
  const tree = () => (
    <SyncContext.Provider value={{ ...sync }}>
      <MemoryRouter>
        <TodoFeedProvider><DndProvider>
          <Routes>
            <Route path="/" element={<TodoList />} />
            <Route path="/journal" element={<Journal />} />
            <Route path="/page/*" element={<PageView />} />
          </Routes>
          <Link to="/journal">open the journal</Link>
          <Link to="/">back to the list</Link>
          {beside}
        </DndProvider></TodoFeedProvider>
      </MemoryRouter>
    </SyncContext.Provider>);
  const { rerender } = render(tree());
  await wait();
  return async () => {
    sync.resyncGeneration++;
    rerender(tree());
    await wait();
  };
}

const milkOn = (page_title: CanonicalTitle) => ({
  uid: MILK, page_title, text: "{{TODO}} milk", created_at: 1, updated_at: 1,
});

function tick(title: CanonicalTitle = NOTES) {
  act(() => { void writes.change([milkOn(title)], { kind: "toggle" }); });
}

const open = async (name: string) => {
  fireEvent.click(screen.getByRole("link", { name }));
  await wait();
};

const rows = (within_: ParentNode = document) =>
  [...within_.querySelectorAll(".block-text")].map((el) => el.textContent);

let db: TestDb | null = null;

class NoopIntersectionObserver {
  observe(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
  vi.useFakeTimers({ now: new Date("2026-12-23T12:00:00") });
  resetHistory();
});

afterEach(async () => {
  cleanup();
  // The registry of unresolved writes outlives a test.
  for (const deliver of undelivered.splice(0)) deliver();
  await vi.advanceTimersByTimeAsync(0);
  setOfflineGateway(null);
  stored = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
  db?.close();
  db = null;
});

it.each([
  ["lacks the tick", false], ["already holds the tick", true],
])("a page opened while a tick waits shows its blocks, ticked, when the read %s",
   async (_name, landed) => {
     const server = serve({ [NOTES]: notes() });
     const { sync, deliver } = holdingSync();
     await mountList(sync);
     tick();
     expect(sync.sent).toHaveLength(1);
     const after = applyOps(notes(), sync.sent[0], NOTES);
     if (landed) server.pages[NOTES] = after;
     await open("open the page");

     expect(screen.queryByText(START)).toBeNull();
     expect(rows()).toHaveLength(3);
     expect(screen.getByRole("checkbox")).toBeChecked();

     server.pages[NOTES] = [...after, at("tuid-other", "from elsewhere", 3)];
     await deliver();
     expect(screen.getByText("from elsewhere")).toBeInTheDocument();
   });

it("offline, the page shows this device's copy once, with a new line in place",
   async () => {
     const t = db = await openTestDb();
     let n = 0;
     const store = (ops: BlockOp[]) =>
       enqueueBatch(t.db, ops, Date.now(), batchIdOf(`b${n++}`));
     store(notes().map(({ uid, text, order_idx }) => ({
       op: "create", uid, text, order_idx, parent_uid: null, page_title: NOTES,
     })));
     serve({});
     const local = (path: string) => handleLocalApi(
       t.db, { method: "GET", path, nowMs: Date.now() },
       { newBatchId: () => batchIdOf("none") });
     setOfflineGateway({
       offline: () => true, handle: async (path) => local(path),
     });
     const { sync } = holdingSync(store);
     await mountList(sync);
     tick();
     // An undo or an agent's batch with no outline open: a move, then a line
     // put in where it landed.
     act(() => {
       sync.enqueue([{ op: "move", uid: uidOf("tuid-last"), parent_uid: null,
                       order_idx: orderIdxOf(1) }], ["page", NOTES]);
       sync.enqueue([{ op: "create", uid: uidOf("tuid-new"), parent_uid: null,
                       order_idx: orderIdxOf(1), text: "put in",
                       page_title: NOTES }], ["page", NOTES]);
     });
     await open("open the page");

     expect(screen.queryByText(START)).toBeNull();
     expect(rows()).toEqual(["intro", "put in", "last line", "milk"]);
     expect(screen.getByRole("checkbox")).toBeChecked();
     // A key off the stored one would put the next line in the wrong place.
     const handle = acquireOutlineSession(NOTES, null);
     expect(local("/api/page/Notes")).toMatchObject({ status: 200, body: {
       blocks: handle.getSnapshot().blocks.map(
         ({ uid, order_idx }) => ({ uid, order_idx })),
     } });
     handle.release();
   });

it("a sidebar panel shows the page with the waiting tick", async () => {
  serve({ [NOTES]: notes() });
  const { sync } = holdingSync();
  await mountList(sync);
  tick();
  render(
    <SyncContext.Provider value={sync}>
      <MemoryRouter><EditableSidebarPanel onMoved={vi.fn()} title={NOTES} /></MemoryRouter>
    </SyncContext.Provider>);
  await wait();
  expect(screen.queryByText(START)).toBeNull();
  expect(rows()).toHaveLength(3);
  expect(screen.getByRole("checkbox")).toBeChecked();
});

it("the journal shows a day with the waiting tick", async () => {
  serve({ [TODAY]: notes() });
  const { sync } = holdingSync();
  await mountList(sync);
  tick(TODAY);
  await open("open the journal");
  expect(screen.queryByText(START)).toBeNull();
  expect(rows()).toHaveLength(3);
  expect(screen.getByRole("checkbox")).toBeChecked();
});

it("a page that is empty offers to start writing while a write to it waits",
   async () => {
     serve({ [NOTES]: [] });
     const { sync } = holdingSync();
     await mountList(sync);
     tick();
     await open("open the page");
     expect(screen.getByRole("button", { name: START })).toBeEnabled();
   });

it("a followed link writes no template into a page whose tick waits",
   async () => {
     const book = canonicalTitleOf("Book/Emma");
     serve({ [book]: notes() });
     const { sync } = holdingSync();
     await mountList(sync,
                     <Link to={`/page/${book}`} state={{ seedTemplate: true }}>
                       open the book
                     </Link>);
     tick(book);
     await open("open the book");
     expect(rows()).toHaveLength(3);
     expect(sync.sent).toHaveLength(1);
   });

it("a daily page nobody has made shows the line that waits to make it",
   async () => {
     const day = canonicalTitleOf("December 20th, 2026");
     serve({});
     const { sync } = holdingSync();
     await mountList(sync, <Link to={`/page/${day}`}>open the day</Link>);
     act(() => {
       sync.enqueue([{ op: "create", uid: uidOf("tuid-new"), parent_uid: null,
                       order_idx: orderIdxOf(0), text: "first line",
                       page_title: day }], ["page", day]);
     });
     await open("open the day");
     expect(screen.queryByText(START)).toBeNull();
     expect(rows()).toEqual(["first line"]);
   });

it("a first read that fails shows the error, and a later visit the page",
   async () => {
     const server = serve({ [NOTES]: notes() });
     server.down = true;
     const { sync } = holdingSync();
     await mountList(sync);
     tick();
     await open("open the page");
     expect(screen.getByText(/Could not load "Notes"/)).toBeInTheDocument();
     expect(screen.queryByText(START)).toBeNull();

     await open("back to the list");
     // The waiting write keeps the session, which has still read nothing.
     expect(isOutlineSessionActive(NOTES)).toBe(true);
     server.down = false;
     await open("open the page");
     expect(rows()).toHaveLength(3);
     expect(screen.getByRole("checkbox")).toBeChecked();
   });

it("a page closed and opened again while the tick waits still shows its blocks",
   async () => {
     const server = serve({ [NOTES]: notes() });
     const { sync, deliver } = holdingSync();
     await mountList(sync);
     tick();
     await open("open the page");
     await open("back to the list");
     await open("open the page");
     expect(rows()).toHaveLength(3);
     expect(screen.getByRole("checkbox")).toBeChecked();
     server.pages[NOTES] = applyOps(notes(), sync.sent[0], NOTES);
     await deliver();
     expect(rows()).toHaveLength(3);
     expect(screen.getByRole("checkbox")).toBeChecked();
   });

describe("a page left while an edit to it waits, and changed elsewhere", () => {
  const EDITED = ["my intro", "oat milk", "last line"];

  /** Leaves the page with its first line's draft unsent, which saves it. */
  async function editAndLeave() {
    const server = serve({ [NOTES]: notes() });
    const held = holdingSync();
    await mountList(held.sync);
    await open("open the page");
    fireEvent.click(screen.getByText("intro"));
    fireEvent.change(screen.getByRole("textbox"),
                     { target: { value: "my intro" } });
    await open("back to the list");
    expect(held.sync.sent).toHaveLength(1);
    server.pages[NOTES] = notes().map((b) =>
      b.uid === MILK ? { ...b, text: "{{TODO}} oat milk" } : b);
    return { ...held, server };
  }

  it("shows both edits when opened again", async () => {
    const { sync, server, deliver } = await editAndLeave();
    await open("open the page");
    expect(rows()).toEqual(EDITED);

    server.pages[NOTES] = [
      ...applyOps(server.pages[NOTES], sync.sent[0], NOTES),
      at("tuid-other", "from elsewhere", 3),
    ];
    await deliver();
    expect(rows()).toEqual([...EDITED, "from elsewhere"]);
  });

  it("is ticked from a list by its new text", async () => {
    const { sync } = await editAndLeave();
    await open("open the page");
    tick();
    expect(sync.sent[1]).toMatchObject([
      { op: "update_text", uid: MILK, text: "{{DONE}} oat milk" }]);
  });

  it("undoes this device's edit alone", async () => {
    const { sync } = await editAndLeave();
    await open("open the page");
    act(() => { performUndo(sync); });
    expect(sync.sent[1]).toMatchObject([
      { op: "update_text", uid: "tuid-intro", text: "intro" }]);
    // The undo puts the caret back in the line it changed.
    expect(screen.getByRole("textbox")).toHaveValue("intro");
    expect(rows()).toEqual(["oat milk", "last line"]);
  });

  it("is undone from the list by the edit that still waits", async () => {
    const { sync } = await editAndLeave();
    act(() => { performUndo(sync); });
    await wait();
    // Stamped by the server's copy, which lacks the edit, it would come back
    // as a conflict.
    expect(sync.sent[1]).toMatchObject([{
      op: "update_text", text: "intro", base_text_hash: sha256Hex("my intro"),
    }]);
  });
});

it("a journal day whose page is still being read offers nothing to type into",
   async () => {
     const server = serve({ [TODAY]: notes() });
     const read = defer();
     server.hold = () => read.promise;
     const { sync } = holdingSync();
     // The panel's session opens after the journal's request went out, so
     // the day waits for a read of its own.
     await mountList(sync);
     fireEvent.click(screen.getByRole("link", { name: "open the journal" }));
     const panel = render(
       <SyncContext.Provider value={sync}>
         <MemoryRouter><EditableSidebarPanel onMoved={vi.fn()} title={TODAY} /></MemoryRouter>
       </SyncContext.Provider>);
     await wait();
     const day = document.querySelector<HTMLElement>(".journal-day")!;
     expect(within(day).queryByText(START)).toBeNull();

     await act(async () => { read.resolve(); await wait(); });
     expect(rows(day)).toHaveLength(3);
     fireEvent.click(within(day).getByText("intro"));
     expect(within(day).getByRole("textbox")).toHaveValue("intro");
     panel.unmount();
   });

const BOOK = canonicalTitleOf("Book/Emma");
const openBook = (
  <Link to={`/page/${BOOK}`} state={{ seedTemplate: true }}>open the book</Link>
);
const typeInto = (value: string) =>
  fireEvent.change(screen.getByRole("textbox"), { target: { value } });
const press = (key: string, more = {}) =>
  fireEvent.keyDown(screen.getByRole("textbox"), { key, ...more });

it("a line put under one that another device deletes is still on the page",
   async () => {
     const server = serve({ [BOOK]: [at("tuid-chapter", "chapter", 0)] });
     const { sync, deliver } = holdingSync();
     await mountList(sync, openBook);
     await open("open the book");
     fireEvent.click(screen.getByText("chapter"));
     press("Enter");
     await wait();
     typeInto("my note");
     press("Tab");
     await open("back to the list");
     const sent = sync.sent.length;
     expect(sync.sent.flat().map(({ op }) => op))
       .toEqual(["create", "update_text", "move"]);

     server.pages[BOOK] = [];
     await open("open the book");
     expect(rows()).toEqual(["my note"]);

     server.pages[BOOK] = sync.sent.reduce<BlockNode[]>(
       (tree, ops) => applyOps(tree, ops, BOOK), []);
     await deliver();
     expect(rows()).toEqual(["my note"]);
     expect(sync.sent).toHaveLength(sent);
   });

describe("a block moved twice", () => {
  const C = uidOf("tuid-c");
  const letters = () =>
    ["a", "b", "c", "d"].map((text, n) => at(`tuid-${text}`, text, n));
  const moveC = (n: number): BlockOp[] =>
    [{ op: "move", uid: C, parent_uid: null, order_idx: orderIdxOf(n) }];
  const MOVES = [moveC(0), moveC(2)];

  it("is where it was put, and a line added by it is stored there", async () => {
    serve({ [NOTES]: letters() });
    const { sync } = holdingSync();
    await mountList(sync);
    act(() => {
      for (const ops of MOVES) sync.enqueue(ops, ["page", NOTES]);
    });
    await open("open the page");
    expect(rows()).toEqual(["a", "c", "b", "d"]);

    fireEvent.click(screen.getByText("b"));
    press("Enter");
    await wait();
    typeInto("new");
    await open("back to the list");
    const kept = sync.sent.reduce(
      (tree, ops) => applyOps(tree, ops, NOTES), letters());
    expect(kept.map((b) => b.text)).toEqual(["a", "c", "b", "new", "d"]);
  });

  it("stays there through the repair after a refused write", async () => {
    serve({ [NOTES]: letters() });
    const { sync } = holdingSync();
    await mountList(sync);
    await open("open the page");
    await act(async () => {
      const page = peekOutlineSession(NOTES)!;
      for (const ops of MOVES) {
        page.applyLocal(sync.enqueue(ops, ["page", NOTES]), ops);
      }
      page.release();
      await repairActiveOutlineSessions();
    });
    expect(rows()).toEqual(["a", "c", "b", "d"]);
  });
});

describe("a page the replica cannot answer for", () => {
  const loading = () => {
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText(START)).toBeNull();
    expect(rows()).toEqual([]);
  };

  /** Splits "first half" in two and adds a line, on a page not open. */
  const SPLIT: BlockOp[] = [
    { op: "update_text", uid: uidOf("tuid-half"), text: "first" },
    { op: "create", uid: uidOf("tuid-rest"), parent_uid: null, text: "half",
      order_idx: orderIdxOf(1), page_title: NOTES },
  ];
  const LINE: BlockOp[] = [
    { op: "create", uid: uidOf("tuid-line"), parent_uid: null, text: "line",
      order_idx: orderIdxOf(2), page_title: NOTES },
  ];

  it("loads until a write kept in memory is delivered", async () => {
    const server = serve({ [NOTES]: [at("tuid-half", "first half", 0)] });
    const queue = holdingSync();
    await mountList(queue.sync);
    act(() => {
      queue.storing = Promise.resolve(IN_MEMORY);
      queue.sync.enqueue(SPLIT, ["page", NOTES]);
      queue.storing = Promise.resolve(PERSISTED);
      queue.sync.enqueue(LINE, ["page", NOTES]);
    });
    await open("open the page");
    loading();
    expect(server.reads).toBe(0);

    server.pages[NOTES] = [SPLIT, LINE].reduce(
      (tree, ops) => applyOps(tree, ops, NOTES), server.pages[NOTES]);
    await queue.deliver();
    expect(rows()).toEqual(["first", "half", "line"]);
  });

  it("loads until the writes settle when the replica is not ready", async () => {
    const server = serve({ [NOTES]: notes() });
    server.replica = false;
    const { sync, deliver } = holdingSync();
    await mountList(sync);
    tick();
    await open("open the page");
    loading();
    server.pages[NOTES] = applyOps(notes(), sync.sent[0], NOTES);
    await deliver();
    expect(server.reads).toBe(1);
    expect(rows()).toHaveLength(3);
    expect(screen.getByRole("checkbox")).toBeChecked();
  });

  it("loads until the replica answers, though the writes still wait",
     async () => {
       const server = serve({ [NOTES]: notes() });
       server.replica = false;
       const { sync } = holdingSync();
       await mountList(sync);
       tick();
       await open("open the page");
       loading();
       server.replica = true;
       await act(async () => { retryPutOffReads(); await wait(); });
       expect(rows()).toHaveLength(3);
       expect(screen.getByRole("checkbox")).toBeChecked();
     });

  it("loads until a line is stored on it, if it was empty and behind",
     async () => {
       const server = serve({ [NOTES]: [] });
       server.behind = { pages: { [NOTES]: [] }, until: new Promise(() => {}) };
       const { sync } = holdingSync();
       await mountList(sync);
       act(() => { sync.enqueue([{ op: "delete", uid: MILK }],
                                ["page", NOTES]); });
       await open("open the page");
       loading();
       act(() => { sync.enqueue([
         { op: "create", uid: uidOf("tuid-line"), parent_uid: null,
           text: "line", order_idx: orderIdxOf(0), page_title: NOTES },
       ], ["page", NOTES]); });
       await wait();
       expect(rows()).toEqual(["line"]);
     });

  it("lets a journal day be edited once the replica answers", async () => {
    const server = serve({ [TODAY]: notes() });
    const { sync } = holdingSync();
    await mountList(sync);
    await open("open the journal");
    fireEvent.click(screen.getByText("intro"));
    typeInto("my intro");
    await open("back to the list");
    server.replica = false;
    await open("open the journal");
    fireEvent.click(screen.getByText("last line"));
    expect(screen.queryByRole("textbox")).toBeNull();

    server.replica = true;
    await act(async () => { retryPutOffReads(); await wait(); });
    expect(rows()).toEqual(["my intro", "milk", "last line"]);
    fireEvent.click(screen.getByText("last line"));
    expect(screen.getByRole("textbox")).toHaveValue("last line");
  });

  it("loads in every view of the page until the writes settle", async () => {
    const server = serve({ [NOTES]: notes() });
    server.replica = false;
    const { sync, deliver } = holdingSync();
    await mountList(sync);
    tick();
    fireEvent.click(screen.getByRole("link", { name: "open the page" }));
    const panel = render(
      <SyncContext.Provider value={sync}>
        <MemoryRouter><EditableSidebarPanel onMoved={vi.fn()} title={NOTES} /></MemoryRouter>
      </SyncContext.Provider>);
    await wait();
    expect(screen.queryByText(/Could not load/)).toBeNull();
    expect(screen.queryByText(START)).toBeNull();
    expect(rows()).toEqual([]);
    server.pages[NOTES] = applyOps(notes(), sync.sent[0], NOTES);
    await deliver();
    expect(rows()).toHaveLength(6);
    panel.unmount();
  });

  it("reads when the writes settle while it is being asked", async () => {
    const server = serve({ [NOTES]: notes() });
    const asked = defer();
    const { sync, deliver } = holdingSync();
    setOfflineGateway({ offline: () => false, handle: async () => {
      await asked.promise;
      return { handled: false };
    } });
    await mountList(sync);
    tick();
    await open("open the page");
    server.pages[NOTES] = applyOps(notes(), sync.sent[0], NOTES);
    await deliver();
    await act(async () => { asked.resolve(); await wait(); });
    expect(rows()).toHaveLength(3);
  });

  it("keeps a journal day's old blocks, and lets nobody edit them", async () => {
    const server = serve({ [TODAY]: notes() });
    const queue = holdingSync();
    await mountList(queue.sync);
    await open("open the journal");
    queue.storing = Promise.resolve(IN_MEMORY);
    fireEvent.click(screen.getByText("intro"));
    typeInto("my intro");
    await open("back to the list");
    await open("open the journal");
    expect(rows()).toEqual(["my intro", "milk", "last line"]);
    fireEvent.click(screen.getByText("last line"));
    expect(screen.queryByRole("textbox")).toBeNull();

    server.pages[TODAY] = applyOps(notes(), queue.sync.sent[0], TODAY);
    await queue.deliver();
    fireEvent.click(screen.getByText("last line"));
    expect(screen.getByRole("textbox")).toHaveValue("last line");
  });
});

describe("a page opened again just as the network drops", () => {
  const LINE = uidOf("tuid-line");
  const never = new Promise<void>(() => undefined);

  /** Leaves the page with its only line deleted, and opens it again while the
   * pull that the read waits for hangs. */
  async function emptyAndReopen() {
    const server = serve({ [NOTES]: [at(LINE, "only line", 0)] });
    const { sync, deliver } = holdingSync();
    await mountList(sync);
    await open("open the page");
    fireEvent.click(screen.getByText("only line"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Backspace" });
    await open("back to the list");
    expect(sync.sent.flat().at(-1)).toMatchObject({ op: "delete", uid: LINE });
    server.behind = { pages: server.pages, until: never };
    await open("open the page");
    return { server, sync, deliver };
  }
  const drop = (server: Server) => act(async () => {
    server.offline = true;
    retryPutOffReads();
    await wait();
  });

  it("is empty once the socket is known to be down", async () => {
    const { server } = await emptyAndReopen();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    await drop(server);
    expect(screen.getByRole("button", { name: START })).toBeEnabled();
  });

  it("is empty when the read ends after that", async () => {
    const { server } = await emptyAndReopen();
    await open("back to the list");
    const answer = defer();
    server.holdReplica = () => answer.promise;
    await open("open the page");
    await drop(server);
    await act(async () => { answer.resolve(); await wait(); });
    expect(screen.getByRole("button", { name: START })).toBeEnabled();
  });

  it("is not empty when another device has put a line on it", async () => {
    const { server, sync, deliver } = await emptyAndReopen();
    const theirs: BlockOp[] = [{
      op: "create", uid: uidOf("tuid-theirs"), parent_uid: null,
      text: "from elsewhere", order_idx: orderIdxOf(0), page_title: NOTES }];
    act(() => { sync.emit({ client_id: clientIdOf("other"), ts: 1,
                            ops: theirs }); });
    await drop(server);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText(START)).toBeNull();

    server.offline = false;
    server.pages[NOTES] = applyOps([], theirs, NOTES);
    server.behind = null;
    await act(async () => { retryPutOffReads(); await wait(); });
    expect(rows()).toEqual(["from elsewhere"]);
    await deliver();
    expect(rows()).toEqual(["from elsewhere"]);
  });

  it("shows the line a pull brought just before that", async () => {
    const { server, sync } = await emptyAndReopen();
    const theirs: BlockOp[] = [{
      op: "create", uid: uidOf("tuid-theirs"), parent_uid: null,
      text: "from elsewhere", order_idx: orderIdxOf(0), page_title: NOTES }];
    act(() => { sync.emit({ client_id: clientIdOf("other"), ts: 1,
                            ops: theirs }); });
    await open("back to the list");
    const [answer, pulled] = [defer(), defer()];
    server.behind = { pages: { ...server.pages }, until: pulled.promise };
    server.holdReplica = () => answer.promise;
    await open("open the page");
    server.behind = null;
    server.pages[NOTES] = applyOps(server.pages[NOTES], theirs, NOTES);
    pulled.resolve();
    await drop(server);
    await act(async () => { answer.resolve(); await wait(); });
    expect(rows()).toEqual(["from elsewhere"]);
  });

  it("is not empty when it had a line this device's copy lacks", async () => {
    const server = serve({ [NOTES]: notes() });
    const { sync } = holdingSync();
    await mountList(sync);
    await open("open the page");
    act(() => { sync.enqueue([{ op: "delete", uid: uidOf("tuid-none") }],
                             ["page", NOTES]); });
    await open("back to the list");
    server.offline = true;
    server.behind = { pages: { [NOTES]: [] }, until: never };
    await open("open the page");
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText(START)).toBeNull();
  });
});

it("a page waits for a write to be stored before it is read", async () => {
  serve({ [NOTES]: notes() });
  const queue = holdingSync();
  const storing = defer<WriteOutcome>();
  queue.storing = storing.promise;
  await mountList(queue.sync);
  tick();
  await open("open the page");
  expect(screen.getByText("Loading…")).toBeInTheDocument();
  await act(async () => { storing.resolve(PERSISTED); await wait(); });
  expect(rows()).toHaveLength(3);
  expect(screen.getByRole("checkbox")).toBeChecked();
});

it("a write made while the page is being read is on it", async () => {
  const server = serve({ [NOTES]: notes() });
  const answer = defer();
  server.holdReplica = () => answer.promise;
  const { sync } = holdingSync();
  await mountList(sync);
  tick();
  await open("open the page");
  const ops: BlockOp[] =
    [{ op: "update_text", uid: uidOf("tuid-last"), text: "changed" }];
  act(() => { sync.enqueue(ops, ["page", NOTES]); });
  await act(async () => { answer.resolve(); await wait(); });
  expect(rows()).toEqual(["intro", "milk", "changed"]);
  expect(screen.getByRole("checkbox")).toBeChecked();
  expect(server.replicaReads).toBe(2);
});

it("a journal day shows another device's text though a write landed while the "
   + "journal was being read", async () => {
     const server = serve({ [TODAY]: notes() });
     const { sync, deliver } = holdingSync();
     await mountList(sync);
     await open("open the journal");
     fireEvent.click(screen.getByText("intro"));
     typeInto("my intro");
     await open("back to the list");
     expect(sync.sent).toHaveLength(1);

     const journal = defer();
     server.holdJournal = () => journal.promise;
     server.pages[TODAY] = applyOps(notes(), [
       { op: "update_text", uid: uidOf("tuid-intro"), text: "their intro" },
     ], TODAY);
     await open("open the journal");
     await deliver();
     await act(async () => { journal.resolve(); await wait(); });
     expect(rows()).toEqual(["their intro", "milk", "last line"]);
   });

it("a journal day shows a write that landed while the journal was being read",
   async () => {
     const server = serve({ [TODAY]: notes() });
     const { sync, deliver } = holdingSync();
     await mountList(sync);
     tick(TODAY);
     const journal = defer();
     server.holdJournal = () => journal.promise;
     await open("open the journal");
     server.pages[TODAY] = applyOps(notes(), sync.sent[0], TODAY);
     await deliver();
     await act(async () => { journal.resolve(); await wait(); });
     expect(rows()).toHaveLength(3);
     expect(screen.getByRole("checkbox")).toBeChecked();
   });

it("a journal day from the replica, for a server out of reach, is read again",
   async () => {
     const server =
       serve({ [TODAY]: [at("tuid-other", "from elsewhere", 0)] });
     server.behind = { pages: { [TODAY]: [] }, until: new Promise(() => {}) };
     server.unreachable = true;
     await mountList(holdingSync().sync);
     await open("open the journal");
     expect(rows()).toEqual([]);

     server.unreachable = false;
     await wait(1_000);
     expect(rows()).toEqual(["from elsewhere"]);
   });

it("a journal day that cannot be read says so, and tries again when asked",
   async () => {
     const server = serve({ [TODAY]: notes() });
     server.down = true;
     const { sync } = holdingSync();
     await mountList(sync);
     tick(TODAY);
     await open("open the journal");
     expect(screen.getByText(/Could not load "December 23rd, 2026"/))
       .toBeInTheDocument();
     expect(screen.queryByText(START)).toBeNull();
     expect(screen.queryByText("Loading…")).toBeNull();

     server.down = false;
     const answer = defer();
     server.holdReplica = () => answer.promise;
     fireEvent.click(screen.getByRole("button", { name: "Try again" }));
     await wait();
     expect(screen.getByText("Loading…")).toBeInTheDocument();
     expect(screen.queryByText(/Could not load/)).toBeNull();
     await act(async () => { answer.resolve(); await wait(); });
     expect(rows()).toHaveLength(3);
     expect(screen.queryByText(/Could not load/)).toBeNull();
   });

it("a page still loading when every view refetches shows once its write lands",
   async () => {
     const server = serve({ [NOTES]: notes() });
     const { sync, deliver } = holdingSync();
     const refetch = await mountList(sync);
     tick();
     const answered = defer();
     server.hold = server.holdReplica = () => answered.promise;
     await open("open the page");
     await refetch();
     server.pages[NOTES] = applyOps(notes(), sync.sent[0], NOTES);
     await deliver();
     server.hold = server.holdReplica = null;
     await act(async () => { answered.resolve(); await wait(); });
     expect(rows()).toEqual(["intro", "milk", "last line"]);
   });

describe("a batch that arrives late, after a read that has it and a newer one",
         () => {
  const older = (sync: SyncFake) => sync.emit({
    client_id: clientIdOf("other"), ts: 1, ops: [{
      op: "update_text", uid: uidOf("tuid-intro"), text: "older" }] });

  for (const [name, title, view] of [
    ["page", NOTES, "open the page"], ["journal day", TODAY, "open the journal"],
  ] as const) {
    it(`leaves a ${name} as it was read until its outline mounts`, async () => {
      const newest = notes();
      newest[0].text = "newest";
      const server = serve({ [title]: newest });
      const { sync } = holdingSync();
      await mountList(sync);
      const answered = defer();
      server.hold = server.holdJournal = () => answered.promise;
      await open(view);
      server.hold = server.holdJournal = null;
      await act(async () => {
        answered.resolve();
        // act() renders at its end, so the read is in and no outline is
        await vi.waitFor(() => {
          const session = peekOutlineSession(title);
          session?.release();
          expect(session?.getSnapshot().blocks[0]?.text).toBe("newest");
        });
        older(sync);
        expect(rows()).toEqual([]);
      });
      expect(rows()[0]).toBe("newest");
      await wait();
      expect(rows()).toEqual(["newest", "milk", "last line"]);
    });
  }
});

describe("while another device keeps writing", () => {
  const SLOW = 300;
  const slowly = () =>
    new Promise<void>((resolve) => { setTimeout(resolve, SLOW); });

  /** A batch every 200 ms, faster than a read. */
  async function writing(sync: SyncFake, title: CanonicalTitle,
                         times: number) {
    for (let i = 0; i < times; i++) {
      act(() => sync.emit({ client_id: clientIdOf("other"), ts: i, ops: [{
        op: "create", uid: uidOf(`tuid-other${i}`), page_title: title,
        parent_uid: null, order_idx: orderIdxOf(3 + i), text: `other ${i}`,
      }] }));
      await wait(200);
    }
  }

  /** The page open, with a write of its own just refused. */
  async function repairing() {
    const server = serve({ [NOTES]: notes() });
    const { sync } = holdingSync();
    await mountList(sync);
    await open("open the page");
    const delivered = defer<DeliveryOutcome>();
    const ops: BlockOp[] = [
      { op: "update_text", uid: uidOf("tuid-intro"), text: "refused" }];
    const ticket = {
      id: ticketIdOf("refused"), scope: ["page", NOTES],
      settled: Promise.resolve(IN_MEMORY), delivered: delivered.promise,
    };
    act(() => {
      trackActiveOutlineWrite(ticket, ops);
      const session = peekOutlineSession(NOTES);
      session?.applyLocal(ticket, ops);
      session?.release();
    });
    expect(rows()[0]).toBe("refused");
    server.hold = slowly;
    const stable = vi.fn();
    await act(async () => {
      delivered.resolve({ status: "failed", error: new Error("no") });
      void repairActiveOutlineSessions(stable);
      await vi.advanceTimersByTimeAsync(0);
    });
    return { server, sync, stable, before: server.reads };
  }

  it("to other pages, a journal day is read once and can be edited",
     async () => {
       const server = serve({ [TODAY]: notes() });
       const { sync } = holdingSync();
       await mountList(sync);
       await open("open the journal");
       tick(TODAY);
       await open("back to the list");
       server.holdReplica = slowly;
       await open("open the journal");
       await writing(sync, canonicalTitleOf("Elsewhere"), 10);
       expect(server.replicaReads).toBe(1);
       fireEvent.click(screen.getByText("last line"));
       expect(screen.getByRole("textbox")).toBeInTheDocument();
     });

  it("to other pages, a repair takes one read", async () => {
    const { server, sync, stable, before } = await repairing();
    await writing(sync, canonicalTitleOf("Elsewhere"), 10);
    expect(stable).toHaveBeenCalledTimes(1);
    expect(server.reads - before).toBeLessThanOrEqual(1);
    expect(rows()).toEqual(["intro", "milk", "last line"]);
  });

  it("to this page, a repair still finishes, and the page has it all",
     async () => {
       const { server, sync, stable } = await repairing();
       await writing(sync, NOTES, 3);
       expect(stable).toHaveBeenCalledTimes(1);
       expect(rows()[0]).toBe("intro");
       server.pages[NOTES] = [
         ...notes(), at("tuid-other0", "other 0", 3),
         at("tuid-other1", "other 1", 4), at("tuid-other2", "other 2", 5)];
       await wait(2 * SLOW);
       expect(rows()).toEqual([
         "intro", "milk", "last line", "other 0", "other 1", "other 2"]);
     });
});

describe("a page read while the pull before it does not finish", () => {
  const edited = () =>
    [...notes(), at("tuid-other", "from elsewhere", 3)];

  /** The server has a line the replica has not pulled. */
  async function openBehind(older = notes()) {
    const server = serve({ [NOTES]: edited() });
    const pulled = defer();
    server.behind = { pages: { [NOTES]: older }, until: pulled.promise };
    const queue = holdingSync();
    await mountList(queue.sync);
    tick();
    await open("open the page");
    const finishPull = () => act(async () => {
      server.behind = null;
      pulled.resolve();
      await vi.advanceTimersByTimeAsync(0);
    });
    return { server, finishPull, ...queue };
  }

  it("shows the replica's page, and the rest once a pull finishes", async () => {
    const { finishPull, server } = await openBehind();
    expect(rows()).toEqual(["intro", "milk", "last line"]);
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(server.replicaReads).toBe(1);
    await wait(60_000);
    expect(server.replicaReads).toBe(1);

    await finishPull();
    expect(rows()).toEqual(["intro", "milk", "last line", "from elsewhere"]);
    expect(screen.getByRole("checkbox")).toBeChecked();
  });

  it("shows the rest once the writes settle, if that is sooner", async () => {
    const { deliver, server, sync } = await openBehind();
    server.pages[NOTES] = applyOps(edited(), sync.sent[0], NOTES);
    await deliver();
    expect(rows()).toEqual(["intro", "milk", "last line", "from elsewhere"]);
  });

  it("is read again at once when no write waits by then", async () => {
    const server = serve({ [NOTES]: notes() });
    const queue = holdingSync();
    await mountList(queue.sync);
    tick();
    const answer = defer();
    server.behind = { pages: { [NOTES]: notes() }, until: defer().promise };
    server.holdReplica = () => answer.promise;
    await open("open the page");
    server.pages[NOTES] = applyOps(edited(), queue.sync.sent[0], NOTES);
    await queue.deliver();
    await act(async () => { answer.resolve(); await wait(); });
    expect(rows()).toEqual(["intro", "milk", "last line", "from elsewhere"]);
  });

  it("keeps what was typed while the later read was out", async () => {
    const { finishPull, server } = await openBehind();
    const answer = defer();
    server.holdReplica = () => answer.promise;
    await finishPull();
    fireEvent.click(screen.getByText("intro"));
    const box = document.querySelector("textarea")!;
    fireEvent.change(box, { target: { value: "intro, typed" } });
    await wait(600);
    server.holdReplica = null;
    await act(async () => { answer.resolve(); await wait(); });
    fireEvent.blur(box);
    await wait();
    expect(rows()).toEqual(
      ["intro, typed", "milk", "last line", "from elsewhere"]);
  });

  it.each([["has no blocks for it", { [NOTES]: [] }], ["has no such page", {}]])(
    "is not taken for empty when the replica %s", async (_name, pages) => {
      const server = serve({ [NOTES]: edited() });
      const pulled = defer();
      server.behind = { pages, until: pulled.promise };
      const { sync } = holdingSync();
      await mountList(sync);
      tick();
      await open("open the page");
      expect(screen.queryByText(START)).toBeNull();
      expect(screen.getByText("Loading…")).toBeInTheDocument();
      await wait(60_000);
      expect(server.replicaReads).toBe(1);

      await act(async () => {
        server.behind = null;
        pulled.resolve();
        await wait();
      });
      expect(rows()).toEqual(["intro", "milk", "last line", "from elsewhere"]);
      expect(sync.sent).toHaveLength(1);
    });
});

it("a journal day the replica has not heard of loads until it has",
   async () => {
     const server = serve({ [TODAY]: notes() });
     const pulled = defer();
     server.behind = { pages: {}, until: pulled.promise };
     const { sync } = holdingSync();
     await mountList(sync);
     tick(TODAY);
     await open("open the journal");
     expect(screen.queryByText(START)).toBeNull();
     expect(rows()).toEqual([]);
     await act(async () => {
       server.behind = null;
       pulled.resolve();
       await wait();
     });
     expect(rows()).toEqual(["intro", "milk", "last line"]);
     expect(screen.getByRole("checkbox")).toBeChecked();
   });

describe("another device's batch that comes before the outline is there", () => {
  const added = (page_title: CanonicalTitle): BlockOp => ({
    op: "create", uid: uidOf("tuid-other"), page_title, parent_uid: null,
    order_idx: orderIdxOf(3), text: "from elsewhere",
  });

  it.each([["no write waits", false], ["a write waits", true]])(
    "is on the page when %s", async (_name, waiting) => {
      const server = serve({ [NOTES]: notes() });
      const { sync } = holdingSync();
      await mountList(sync);
      if (waiting) tick();
      const answer = defer();
      const blocks = notes();
      vi.stubGlobal("fetch", heldPage(server, blocks, answer.promise));
      server.holdReplica = () => answer.promise;
      await open("open the page");
      server.pages[NOTES] = applyOps(notes(), [added(NOTES)], NOTES);
      act(() => sync.emit({ client_id: clientIdOf("other"), ts: 1,
                            ops: [added(NOTES)] }));
      await act(async () => { answer.resolve(); await wait(); });
      expect(rows()).toEqual(["intro", "milk", "last line", "from elsewhere"]);
    });

  it("is on a journal day that is read but not yet drawn", async () => {
    const server = serve({ [TODAY]: notes() });
    const { sync } = holdingSync();
    await mountList(sync);
    const journal = defer();
    server.holdJournal = () => journal.promise;
    await open("open the journal");
    await act(async () => {
      journal.resolve();
      while (!isOutlineSessionActive(TODAY)) await Promise.resolve();
      expect(rows()).toEqual([]);
      server.pages[TODAY] = applyOps(notes(), [added(TODAY)], TODAY);
      sync.emit({ client_id: clientIdOf("other"), ts: 1, ops: [added(TODAY)] });
    });
    await wait();
    expect(rows()).toEqual(["intro", "milk", "last line", "from elsewhere"]);
  });

  it("is on a journal day", async () => {
    const server = serve({ [TODAY]: notes() });
    const { sync } = holdingSync();
    await mountList(sync);
    const journal = defer();
    server.holdJournal = () => journal.promise;
    await open("open the journal");
    server.pages[TODAY] = applyOps(notes(), [added(TODAY)], TODAY);
    act(() => sync.emit({ client_id: clientIdOf("other"), ts: 1,
                          ops: [added(TODAY)] }));
    await act(async () => { journal.resolve(); await wait(); });
    expect(rows()).toEqual(["intro", "milk", "last line", "from elsewhere"]);
  });
});

/** The page or the sidebar panel that a followed link opens. */
const SURFACES = ["a page", "a sidebar panel"] as const;
type Surface = typeof SURFACES[number];

async function mountBook(surface: Surface, sync: SyncFake) {
  if (surface === "a page") {
    const refetch = await mountList(sync, openBook);
    return { refetch, openIt: () => open("open the book"),
             leave: () => open("back to the list") };
  }
  function Panel() {
    const [shown, setShown] = useState(false);
    const [seed, setSeed] = useState(true);
    return <>
      <button onClick={() => setShown(!shown)}>panel</button>
      {shown && <EditableSidebarPanel onMoved={vi.fn()} title={BOOK} seedTemplate={seed}
        onSeedTemplateHandled={() => setSeed(false)} />}
    </>;
  }
  const refetch = await mountList(sync, <Panel />);
  const toggle = async () => {
    fireEvent.click(screen.getByRole("button", { name: "panel" }));
    await wait();
  };
  return { refetch, openIt: toggle, leave: toggle };
}

const theirLine: BlockOp[] = [{
  op: "create", uid: uidOf("tuid-theirs"), page_title: BOOK, parent_uid: null,
  order_idx: orderIdxOf(0), text: "from elsewhere" }];

describe.each(SURFACES)("another device's line that %s lacks", (surface) => {
  /** Opens the book, empty, and has a line put on it once it is read and
   * before it is drawn. The read that follows the batch fails. */
  async function openInTheGap(server: Server) {
    const { sync } = holdingSync();
    const view = await mountBook(surface, sync);
    const answer = defer();
    server.hold = () => answer.promise;
    await view.openIt();
    await act(async () => {
      answer.resolve();
      for (let read = false; !read;) {
        await Promise.resolve();
        const session = peekOutlineSession(BOOK);
        read = session !== null;
        session?.release();
      }
      server.hold = null;
      server.down = true;
      server.pages[BOOK] = applyOps([], theirLine, BOOK);
      sync.emit({ client_id: clientIdOf("other"), ts: 1, ops: theirLine });
    });
    await wait();
    return { ...view, sync };
  }

  it("is read again after a read that failed, with no template above it",
     async () => {
       const server = serve({ [BOOK]: [] });
       const { sync } = await openInTheGap(server);
       expect(server.reads).toBe(2);
       expect(rows()).toEqual([]);
       server.down = false;
       await wait(1_000);
       expect(rows()).toEqual(["from elsewhere"]);
       expect(sync.sent).toEqual([]);
       await wait(60_000);
       expect(server.reads).toBe(3);
     });

  it("is asked for only so many times", async () => {
    const server = serve({ [BOOK]: [] });
    await openInTheGap(server);
    await wait(600_000);
    expect(server.reads).toBe(5);
  });

  it("is not asked for once the page is left", async () => {
    const server = serve({ [BOOK]: [] });
    const { leave } = await openInTheGap(server);
    await leave();
    await wait(600_000);
    expect(server.reads).toBe(2);
  });

  it("is not asked for while offline, and is after that", async () => {
    const server = serve({ [BOOK]: [] });
    await openInTheGap(server);
    server.offline = true;
    act(() => { retryPutOffReads(); });
    await wait(600_000);
    expect([server.reads, server.replicaReads]).toEqual([2, 0]);
    Object.assign(server, { offline: false, down: false });
    act(() => { retryPutOffReads(); });
    await wait(1_000);
    expect(rows()).toEqual(["from elsewhere"]);
  });

  it("leaves what is typed meanwhile", async () => {
    const server = serve({ [BOOK]: [] });
    const { sync } = await openInTheGap(server);
    fireEvent.click(screen.getByRole("button", { name: START }));
    typeInto("typed here");
    server.down = false;
    await wait(1_000);
    expect(screen.getByRole("textbox")).toHaveValue("typed here");
    expect(sync.sent.flat().filter((op) => op.op === "create"))
      .toMatchObject([{ text: "" }]);
  });
});

describe.each(SURFACES)("%s whose first read found no source", (surface) => {
  /** Neither the server nor the replica answers, and then the server does. */
  async function openInVain() {
    const server = serve({ [BOOK]: notes() });
    Object.assign(server, { unreachable: true, replica: false });
    const { openIt } = await mountBook(surface, holdingSync().sync);
    await openIt();
    expect(document.querySelector(".error")).toBeInTheDocument();
    const { reads } = server;
    await wait(60_000);
    expect(server.reads).toBe(reads);
    server.unreachable = false;
    return server;
  }

  it("shows the page once a repair has ended", async () => {
    await openInVain();
    await act(() => repairActiveOutlineSessions());
    await wait();
    expect(document.querySelector(".error")).toBeNull();
    expect(rows()).toEqual(["intro", "milk", "last line"]);
  });

  it("shows the page once the socket is back", async () => {
    await openInVain();
    act(() => retryPutOffReads());
    await wait();
    expect(document.querySelector(".error")).toBeNull();
    expect(rows()).toEqual(["intro", "milk", "last line"]);
  });

  it("tries as often as when opened, and says so when that fails too",
     async () => {
       const server = await openInVain();
       server.unreachable = true;
       const { reads } = server;
       act(() => retryPutOffReads());
       await wait(60_000);
       expect(server.reads).toBe(2 * reads);
       expect(document.querySelector(".error")).toBeInTheDocument();
       server.unreachable = false;
       act(() => retryPutOffReads());
       await wait();
       expect(rows()).toEqual(["intro", "milk", "last line"]);
     });
});

it("a page that cannot be read says so in each view of it", async () => {
  const server = serve({ [NOTES]: notes() });
  Object.assign(server, { unreachable: true, replica: false });
  function Panel() {
    const [shown, setShown] = useState(false);
    return shown ? <aside><EditableSidebarPanel onMoved={vi.fn()} title={NOTES} /></aside>
      : <button onClick={() => setShown(true)}>panel</button>;
  }
  await mountList(holdingSync().sync, <Panel />);
  await open("open the page");
  expect(document.querySelectorAll(".error")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "panel" }));
  await wait();
  expect(document.querySelectorAll(".error")).toHaveLength(2);

  server.unreachable = false;
  act(() => retryPutOffReads());
  await wait();
  expect(rows()).toHaveLength(6);
});

describe.each(SURFACES)("a template on %s", (surface) => {
  const sentTexts = (sync: SyncFake) => sync.sent.flat().map(
    (op) => "text" in op ? op.text : op.op);
  const start = () =>
    fireEvent.click(screen.getByRole("button", { name: START }));

  it("is not written while the server cannot be reached, and its blocks show "
     + "once it can", async () => {
    const server = serve({ [BOOK]: applyOps([], theirLine, BOOK) });
    server.behind = { pages: { [BOOK]: [] }, until: new Promise(() => {}) };
    server.unreachable = true;
    const { sync } = holdingSync();
    const { openIt } = await mountBook(surface, sync);
    await openIt();
    expect(screen.getByRole("button", { name: START })).toBeEnabled();
    expect(sync.sent).toEqual([]);
    server.unreachable = false;
    await wait(1_000);
    expect(rows()).toEqual(["from elsewhere"]);
    expect(sync.sent).toEqual([]);
  });

  it("is not written offline on a page made elsewhere, nor by a click",
     async () => {
       const server = serve({ [BOOK]: [] });
       server.offline = true;
       const { sync } = holdingSync();
       const { openIt } = await mountBook(surface, sync);
       await openIt();
       expect(sync.sent).toEqual([]);
       start();
       expect(sentTexts(sync)).toEqual([""]);
     });

  it("is written offline on a page made here", async () => {
    const server = serve({ [BOOK]: [] });
    Object.assign(server, { offline: true, madeHere: [BOOK] });
    const { sync } = holdingSync();
    const { openIt } = await mountBook(surface, sync);
    await openIt();
    expect(sentTexts(sync)).toHaveLength(6);
  });

  it("is not written offline on a page made here that another device has put "
     + "a line on", async () => {
    const server = serve({ [BOOK]: [] });
    Object.assign(server, { offline: true, madeHere: [BOOK] });
    const { sync } = holdingSync();
    const { openIt } = await mountBook(surface, sync);
    const answer = defer();
    server.holdReplica = () => answer.promise;
    await openIt();
    act(() => { sync.emit({ client_id: clientIdOf("other"), ts: 1,
                            ops: theirLine }); });
    await act(async () => { answer.resolve(); await wait(); });
    expect(sync.sent).toEqual([]);
  });

  it("is written once online", async () => {
    serve({ [BOOK]: [] });
    const { sync } = holdingSync();
    const { openIt } = await mountBook(surface, sync);
    await openIt();
    expect(sentTexts(sync)).toHaveLength(6);
  });
});

describe("a page on screen that is read from a replica that is behind", () => {
  const theirs = uidOf("tuid-theirs");
  const lineComes = (sync: SyncFake) => act(() => {
    sync.emit({ client_id: clientIdOf("other"), ts: 2, ops: [
      { op: "create", uid: theirs, page_title: NOTES, parent_uid: null,
        order_idx: orderIdxOf(3), text: "from elsewhere" }] });
  });
  const typeInTheirs = () => {
    fireEvent.click(screen.getByText("from elsewhere"));
    typeInto("from elsewhere, and mine");
  };
  /** A write an earlier page load left, which this one is told of now. */
  const leftover = (...ops: BlockOp[]) => act(async () => {
    const delivered = defer<DeliveryOutcome>();
    undelivered.push(() => delivered.resolve({ status: "delivered" }));
    stored.unshift(ops);
    trackLeftoverWrite({
      id: ticketIdOf(`left-${minted++}`), scope: [],
      settled: Promise.resolve(PERSISTED), delivered: delivered.promise,
    }, ops);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("keeps another device's line, and what is typed in it", async () => {
    const server = serve({ [NOTES]: notes() });
    const { sync } = holdingSync();
    await mountList(sync);
    const answer = defer();
    server.hold = () => answer.promise;
    await open("open the page");
    // A batch lands between the read and the outline, and the next read fails.
    await act(async () => {
      answer.resolve();
      for (let read = false; !read;) {
        await Promise.resolve();
        const session = peekOutlineSession(NOTES);
        read = session !== null;
        session?.release();
      }
      server.hold = null;
      server.down = true;
      sync.emit({ client_id: clientIdOf("other"), ts: 1, ops: [
        { op: "update_text", uid: uidOf("tuid-intro"), text: "theirs" }] });
    });
    await wait();
    lineComes(sync);
    typeInTheirs();
    await wait(600);
    server.down = false;
    server.behind = { pages: { [NOTES]: notes() },
                      until: new Promise(() => undefined) };
    const before = server.replicaReads;
    await wait(15_000);
    expect(server.replicaReads).toBeGreaterThan(before);
    expect(screen.getByRole("textbox")).toHaveValue("from elsewhere, and mine");
  });

  it("keeps them too when a write an earlier page load left is found on it",
     async () => {
       const server = serve({ [NOTES]: notes() });
       const { sync } = holdingSync();
       await mountList(sync);
       await open("open the page");
       lineComes(sync);
       typeInTheirs();
       server.behind = { pages: { [NOTES]: notes() },
                         until: new Promise(() => undefined) };
       await leftover({ op: "update_text", uid: uidOf("tuid-intro"),
                        text: "left" });
       await wait(15_000);
       expect(server.replicaReads).toBeGreaterThan(0);
       expect(screen.getByRole("textbox"))
         .toHaveValue("from elsewhere, and mine");
     });

  it.each([["the line", uidOf("tuid-last")],
           ["the line above it", uidOf("tuid-child")]])(
    "is as a move that was left has it, with %s dragged to another page",
    async (_, moved) => {
      const last = { ...at("tuid-last", "last line", 2),
                     children: [at("tuid-child", "child", 0)] };
      const page = [...notes().slice(0, 2), last];
      serve({ [NOTES]: page });
      const { sync } = holdingSync();
      let dnd: ReturnType<typeof useDnd> | undefined;
      const Drag = () => { dnd = useDnd(); return null; };
      await mountList(sync, <Drag />);
      await open("open the page");
      act(() => dnd?.drop(
        { kind: "blocks", height: 0, uid: last.uid, pageTitle: NOTES },
        { parent_uid: null, order_idx: orderIdxOf(0),
          page_title: canonicalTitleOf("Other") }));
      const dragged = sync.sent.flat();
      expect(dragged).toMatchObject([{ op: "move", uid: last.uid }]);
      const left: BlockOp = { op: "move", uid: moved, parent_uid: null,
                              order_idx: orderIdxOf(0) };
      await leftover(left);
      await wait();
      const places = (blocks: readonly BlockNode[] = []) =>
        blocks.map(({ uid, order_idx }) => [uid, order_idx]);
      const session = peekOutlineSession(NOTES);
      expect(places(session?.getSnapshot().blocks))
        .toEqual(places(applyOps(page, [left, ...dragged], NOTES)));
      session?.release();
    });

  it.each(["late", "offline"])(
    "%s, does not show a line whose delete an earlier page load left",
    async (behind) => {
      const server = serve({ [NOTES]: [at("tuid-intro", "deleted", 0)] });
      const { sync } = holdingSync();
      await mountList(sync);
      await open("open the page");
      expect(rows()).toEqual(["deleted"]);
      server.offline = behind === "offline";
      server.behind = { pages: { ...server.pages },
                        until: new Promise(() => undefined) };
      await leftover({ op: "delete", uid: uidOf("tuid-intro") });
      expect(rows()).toEqual([]);
      expect(screen.getByRole("button", { name: START })).toBeEnabled();
      expect(sync.sent).toEqual([]);
    });
});

describe("a repair that finds a page's blocks nowhere", () => {
  /** Types in a line of the panel while another write waits, and has a repair
   * ask a replica without the page's blocks, with no server in reach. The
   * panel is there before the page, so it has the editor. */
  async function typeThroughRepair(typed: string) {
    const server = serve({ [NOTES]: notes() });
    const { sync } = holdingSync();
    await mountList(sync, <>
      <input aria-label="search" />
      <aside><EditableSidebarPanel onMoved={vi.fn()} title={NOTES} /></aside>
    </>);
    await open("open the page");
    const panel = within(screen.getByRole("complementary"));
    const typeIn = (line: string, value: string) => {
      fireEvent.click(panel.getByText(line));
      const box = panel.getByRole<HTMLTextAreaElement>("textbox");
      fireEvent.change(box, { target: { value } });
      return box;
    };
    typeIn("last line", "last line, waiting");
    await wait(1_000);
    const box = typeIn("intro", typed);
    const pulled = defer();
    Object.assign(server, { unreachable: true, behind: {
      pages: { [NOTES]: [] }, until: pulled.promise } });
    await act(() => repairActiveOutlineSessions());
    const back = () => {
      Object.assign(server, { unreachable: false, behind: null });
      pulled.resolve();
      return wait();
    };
    return { sync, box, back, server };
  }

  it("leaves the box and the caret where someone is typing", async () => {
    const { sync, box, back } =
      await typeThroughRepair("intro and more");
    box.setSelectionRange(9, 9);
    await wait(1_000);
    expect(sync.sent.flat()).toMatchObject([
      { op: "update_text", text: "last line, waiting" },
      { op: "update_text", text: "intro and more" }]);
    await back();
    expect([...document.querySelectorAll("textarea")]).toEqual([box]);
    expect(box).toHaveFocus();
    expect([box.value, box.selectionStart]).toEqual(["intro and more", 9]);
  });

  it("does not take the focus from another field once they are back",
     async () => {
       const { back } = await typeThroughRepair("intro and more");
       await wait(1_000);
       screen.getByLabelText("search").focus();
       await back();
       expect(screen.getByLabelText("search")).toHaveFocus();
     });

  it("has the page read again, though its lines can be edited", async () => {
    const { server, back } = await typeThroughRepair("intro");
    server.pages[NOTES] = [...notes(), at("tuid-other", "from elsewhere", 3)];
    expect(rows()).not.toContain("from elsewhere");
    await back();
    await wait(1_000);
    expect(rows()).toContain("from elsewhere");
  });
});
