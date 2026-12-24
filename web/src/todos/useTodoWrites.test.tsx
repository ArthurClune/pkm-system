import { act, cleanup, fireEvent, render, screen,
         within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalTitle, IsoDate } from "../api/brands";
import { setOfflineGateway } from "../api/client";
import type { BlockOp } from "../api/ops";
import type { BlockNode, TodosPayload } from "../api/payloads";
import { EditableBlockTree } from "../components/EditableBlockTree";
import { UndoRedoKeys } from "../components/UndoRedoKeys";
import { TEXT_LENGTH_NOTICE } from "../grammar/textLimits";
import { todoOf } from "../grammar/todo";
import { trackActiveOutlineWrite } from "../outline/outlineSessions";
import { applyOps, findNode } from "../outline/tree";
import { resetHistory } from "../outline/undoManager";
import { useOutline } from "../outline/useOutline";
import { handleLocalApi } from "../replica/localApi/router";
import { enqueueBatch, pendingCount } from "../replica/queue";
import { sha256Hex } from "../replica/sha256";
import { subtreeHash } from "../replica/subtreeHash";
import { openTestDb } from "../replica/testDb";
import { MAX_OPS_PER_BATCH } from "../sync/batchLimits";
import type { DeliveryOutcome } from "../sync/opQueue";
import { SyncContext, type SyncStatus } from "../sync/SyncProvider";
import { WriteNotice } from "../tables/WriteNotice";
import { batchIdOf, block, canonicalTitleOf, clientIdOf, confirmYes, defer,
         isoDateOf as iso, jsonResponse, makeSync, orderIdxOf, pageIdOf,
         pagePayload, ticketIdOf, uidOf, type SyncFake } from "../test-helpers";
import type { TodoEntry } from "./sections";
import { TodoFeedProvider, useTodoEntries } from "./TodoFeedProvider";
import { TodoRow } from "./TodoRow";
import { useTodoWrites } from "./useTodoWrites";

const A = uidOf("tuid-a");
const B = uidOf("tuid-b");
const ALPHA = canonicalTitleOf("Alpha");
const BETA = canonicalTitleOf("Beta");
const TODO = canonicalTitleOf("TODO");
const TODAY = iso("2026-12-23");
const TOGGLE = { kind: "toggle" } as const;
const dueOn = (due: IsoDate | null) => ({ kind: "due", due }) as const;

const at = (raw: string, text: string, n: number, children: BlockNode[] = []) =>
  block(raw, text, { order_idx: orderIdxOf(n), children });

/** The server: its pages with every batch the tab sent applied, but for the
 * batches in `refused`. */
interface Server {
  pages: Map<string, BlockNode[]>;
  refused: Set<BlockOp[]>;
  /** Page reads answer 500. */
  down: boolean;
  /** Runs before each page or block read answers. */
  hold: (() => Promise<void>) | null;
  asked: string[];
}

function serve(sync: SyncFake, pages: Record<string, BlockNode[]>): Server {
  const server: Server = {
    pages: new Map(Object.entries(pages)), refused: new Set(),
    down: false, hold: null, asked: [],
  };
  const now = () => {
    const ops = sync.sent.filter((b) => !server.refused.has(b)).flat();
    const titles = new Set(server.pages.keys());
    for (const op of ops) if (op.op === "create") titles.add(op.page_title);
    return new Map([...titles].map((t) => [t, applyOps(
      server.pages.get(t) ?? [], ops, canonicalTitleOf(t))]));
  };
  const flat = (nodes: BlockNode[]): BlockNode[] =>
    nodes.flatMap((n) => [n, ...flat(n.children)]);
  const todos = (done: boolean): TodosPayload => {
    const groups = [...now()].map(([title, blocks]) => ({
      page_id: pageIdOf(1), page_title: canonicalTitleOf(title),
      items: flat(blocks).filter((n) => {
        const todo = todoOf(n.text);
        return todo !== null && (todo.state === "DONE") === done;
      }).map(({ uid, text }) => ({ uid, text, created_at: 1, updated_at: 1 })),
    })).filter((g) => g.items.length > 0);
    return { total: groups.length, groups };
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://app.test");
    server.asked.push(url.pathname);
    if (url.pathname === "/api/todos") {
      return jsonResponse(todos(url.searchParams.get("status") === "done"));
    }
    if (url.pathname === "/api/block-refs") {
      if (server.hold) await server.hold();
      if (server.down) return jsonResponse({ detail: "down" }, 500);
      const uids = url.searchParams.get("uids")!.split(",").map(uidOf);
      const found = [...now()].flatMap(([title, blocks]) =>
        uids.flatMap((uid) => {
          const node = findNode(blocks, uid);
          return node ? [[uid, { text: node.text, page_title: title }]] : [];
        }));
      return jsonResponse(
        { block_ref_texts: Object.fromEntries(found) as unknown });
    }
    const title = decodeURIComponent(url.pathname.slice("/api/page/".length));
    const blocks = now().get(title);
    if (server.hold) await server.hold();
    if (server.down) return jsonResponse({ detail: "down" }, 500);
    return blocks === undefined ? jsonResponse({ detail: "not found" }, 404)
      : jsonResponse(pagePayload(canonicalTitleOf(title), blocks));
  }));
  return server;
}

const NOW = new Date(2026, 11, 23, 12).getTime();

let writes: ReturnType<typeof useTodoWrites>;
let entries: readonly TodoEntry[];

/** A list of the open todos, as a page or a strip shows them. */
function Surface() {
  writes = useTodoWrites();
  entries = useTodoEntries() ?? [];
  return (
    <section aria-label="list">
      {writes.notice && (
        <div ref={writes.noticeRef}>
          <WriteNotice key={writes.notice.id} message={writes.notice.message}
                       onUndo={writes.notice.undo}
                       onDismiss={writes.dismiss} />
        </div>
      )}
      {entries.filter((e) => todoOf(e.text)?.state !== "DONE").map((e) => (
        <TodoRow key={e.uid} entry={e}
                 onChange={(change) => writes.change([e], change)} />
      ))}
    </section>
  );
}

function Page({ title, blocks }: {
  title: CanonicalTitle; blocks: BlockNode[];
}) {
  const outline = useOutline(title, blocks, confirmYes);
  return (
    <section aria-label={title}><EditableBlockTree {...outline} /></section>
  );
}

/** Changes which pages' outlines are on screen. */
let show: (titles: CanonicalTitle[]) => void;
/** Takes the list off the screen, or puts it back. */
let showList: (on: boolean) => void;
let path: string;

function List() {
  const [on, setOn] = useState(true);
  showList = (next) => act(() => setOn(next));
  path = useLocation().pathname;
  return on && <Surface />;
}

function Outlines({ first, pages }: {
  first: CanonicalTitle[]; pages: Record<string, BlockNode[]>;
}) {
  const [titles, setTitles] = useState(first);
  show = (next) => act(() => setTitles(next));
  return titles.map((t) => <Page key={t} title={t} blocks={pages[t]} />);
}

const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

interface Mounted { sync: SyncFake; server: Server }

/** The list, with `open` pages' outlines beside it. */
async function mount(
  pages: Record<string, BlockNode[]>, open: CanonicalTitle[] = [],
  status: SyncStatus = "connected",
): Promise<Mounted> {
  const sync = makeSync(status, { canEdit: true });
  const server = serve(sync, pages);
  render(
    <SyncContext.Provider value={sync}>
      <MemoryRouter>
        <TodoFeedProvider>
          <UndoRedoKeys />
          <Outlines first={open} pages={pages} />
          <List />
        </TodoFeedProvider>
      </MemoryRouter>
    </SyncContext.Provider>);
  await wait();
  return { sync, server };
}

const list = () => within(screen.getByRole("region", { name: "list" }));
const page = (title: CanonicalTitle) => screen.getByRole("region", { name: title });
const notice = () => screen.queryByRole("status")?.textContent
  .replace(/(Undo)?Dismiss$/, "");
const undo = () => fireEvent.click(screen.getByRole("button", { name: "Undo" }));
const textarea = () => screen.getByRole<HTMLTextAreaElement>("textbox");
const update = (text: string, base: string, uid = A, title = ALPHA) => ({
  op: "update_text", uid, text, base_text_hash: sha256Hex(base),
  page_title: title,
});
const textOf = (uid = A) => entries.find((e) => e.uid === uid)?.text;

/** Opens the block holding `text` in Alpha's outline and types `next`,
 * leaving it focused and unsaved. */
function type(text: string, next: string) {
  fireEvent.click(within(page(ALPHA)).getByText(text));
  fireEvent.change(textarea(), { target: { value: next } });
}

/** Another device's batch, which the server has. */
function remote(server: Server, sync: SyncFake, ops: BlockOp[]) {
  for (const [title, blocks] of server.pages) {
    server.pages.set(title, applyOps(blocks, ops, canonicalTitleOf(title)));
  }
  act(() => sync.emit({ client_id: clientIdOf("other"), ops, ts: Date.now() }));
}

/** From now on each batch is delivered as `outcomes` says, in order. */
function deliverAs(sync: SyncFake, server: Server,
                   ...outcomes: Promise<DeliveryOutcome>[]) {
  let n = 0;
  sync.enqueue = (ops, scope = []) => {
    sync.sent.push(ops);
    server.refused.add(ops);
    const delivered = outcomes.shift()
      ?? Promise.resolve<DeliveryOutcome>({ status: "delivered" });
    void delivered.then((o) => {
      if (o.status === "delivered") server.refused.delete(ops);
    });
    const ticket = {
      id: ticketIdOf(`held-${n++}`), scope, delivered,
      settled: Promise.resolve({ status: "persisted" as const, pending: 1 }),
    };
    sync.tickets.push(ticket);
    trackActiveOutlineWrite(ticket, ops);
    sync.emitLocal({ ticket, ops });
    return ticket;
  };
}

let release: (() => void)[] = [];

/** Not delivered before the test ends. A page's session lasts as long as a
 * write to it is out, so the next test must not find one. */
function undelivered(): Promise<DeliveryOutcome> {
  const out = defer<DeliveryOutcome>();
  release.push(() => out.resolve({ status: "delivered" }));
  return out.promise;
}

const failed = (error: string): Promise<DeliveryOutcome> =>
  Promise.resolve({ status: "failed", error });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(async () => {
  cleanup();
  release.forEach((deliver) => deliver());
  release = [];
  await vi.advanceTimersByTimeAsync(0);
  resetHistory();
  setOfflineGateway(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a change to a todo being typed into in its outline", () => {
  const PAGES = { Alpha: [at("tuid-a", "{{TODO}} milk", 0)] };
  const DRAFT = "{{TODO}} milk and bread";

  it.each([
    ["a tick", TOGGLE, "{{DONE}} milk and bread"],
    ["a date", dueOn(TODAY), "{{TODO | due: 2026-12-23}} milk and bread"],
  ])("%s keeps the unsaved words, and their save does not undo it",
    async (_, change, after) => {
      const { sync } = await mount(PAGES, [ALPHA]);
      type("milk", DRAFT);
      act(() => writes.change(entries, change));

      const sent = [[update(DRAFT, "{{TODO}} milk")], [update(after, DRAFT)]];
      expect(sync.sent).toEqual(sent);
      expect(textarea().value).toBe(after);
      await wait(2000);
      expect(sync.sent).toEqual(sent);

      fireEvent.change(textarea(), { target: { value: `${after}!` } });
      await wait(2000);
      expect(sync.sent[2]).toEqual([update(`${after}!`, after)]);
    });

  it("keeps a draft whose save waits on a half-typed link", async () => {
    const { sync } = await mount(PAGES, [ALPHA]);
    type("milk", "{{TODO}} milk [[Shop");
    await wait(2000);
    act(() => writes.change(entries, TOGGLE));
    expect(sync.sent.flat().at(-1))
      .toMatchObject({ text: "{{DONE}} milk [[Shop" });
  });

  it("changes nothing, and says so, while the draft may not be saved",
    async () => {
      const { sync } = await mount(PAGES, [ALPHA]);
      fireEvent.click(within(page(ALPHA)).getByText("milk"));
      const refused = "{{TODO}} milk [[a#b]]";
      // with the caret inside the title, which a page cannot have
      fireEvent.change(textarea(), { target: {
        value: refused, selectionStart: 18, selectionEnd: 18 } });
      act(() => writes.change(entries, TOGGLE));
      expect(sync.sent).toEqual([]);
      expect(notice()).toMatch(/^A block on Alpha/);
      expect(textarea().value).toBe(refused);
    });

  it("Undo keeps words typed since", async () => {
    const { sync } = await mount(PAGES, [ALPHA]);
    fireEvent.click(list().getByRole("checkbox"));
    type("milk", "{{DONE}} oat milk");
    undo();
    expect(sync.sent.slice(1)).toEqual([
      [update("{{DONE}} oat milk", "{{DONE}} milk")],
      [update("{{TODO}} oat milk", "{{DONE}} oat milk")],
    ]);
    expect(notice()).toBeUndefined();
  });
});

describe("a change", () => {
  it("is made from the open outline's text", async () => {
    const { sync } = await mount({ Alpha: [at("tuid-a", "{{TODO}} milk", 0)] });
    cleanup();
    render(
      <SyncContext.Provider value={sync}>
        <MemoryRouter>
          <TodoFeedProvider>
            <Page title={ALPHA} blocks={[at("tuid-a", "{{TODO}} oat milk", 0)]} />
            <Surface />
          </TodoFeedProvider>
        </MemoryRouter>
      </SyncContext.Provider>);
    await wait();
    act(() => writes.change(entries, TOGGLE));
    expect(sync.sent).toEqual([[update("{{DONE}} oat milk", "{{TODO}} oat milk")]]);
    expect(within(page(ALPHA)).getByRole("checkbox")).toBeChecked();
  });

  it("is made from the feed's text, not the last render's", async () => {
    const { sync } = await mount({ Alpha: [at("tuid-a", "{{TODO}} milk", 0)] });
    const rendered = entries;
    act(() => {
      sync.emit({ client_id: clientIdOf("other"), ts: 1, ops: [
        { op: "update_text", uid: A, text: "{{TODO}} oat milk" }] });
      writes.change(rendered, TOGGLE);
    });
    expect(sync.sent).toEqual([[update("{{DONE}} oat milk", "{{TODO}} oat milk")]]);
  });

  describe("on a page left with a write undelivered", () => {
    const PAGES = {
      Alpha: [at("tuid-a", "{{TODO}} milk", 0), at("tuid-b", "tea", 1)],
    };
    const leave = async (text: string, next: string) => {
      const { sync, server } = await mount(PAGES, [ALPHA]);
      deliverAs(sync, server, undelivered());
      type(text, next);
      show([]);
      expect(sync.sent).toHaveLength(1);
      return { sync, server };
    };

    it("keeps another device's words", async () => {
      const { sync, server } = await leave("tea", "green tea");
      remote(server, sync, [
        { op: "update_text", uid: A, text: "{{TODO}} oat milk" }]);
      fireEvent.click(list().getByRole("checkbox"));
      expect(sync.sent.slice(1)).toEqual([
        [update("{{DONE}} oat milk", "{{TODO}} oat milk")]]);
      undo();
      expect(sync.sent.slice(2)).toEqual([
        [update("{{TODO}} oat milk", "{{DONE}} oat milk")]]);
    });

    it("keeps the words this device typed there", async () => {
      const { sync } = await leave("milk", "{{TODO}} oat milk");
      fireEvent.click(list().getByRole("checkbox"));
      expect(sync.sent.slice(1)).toEqual([
        [update("{{DONE}} oat milk", "{{TODO}} oat milk")]]);
    });
  });

  it("follows an edit that is not delivered yet", async () => {
    const { sync, server } =
      await mount({ Alpha: [at("tuid-a", "{{TODO}} milk", 0)] });
    deliverAs(sync, server, undelivered());
    act(() => writes.change(entries, dueOn(TODAY)));
    act(() => writes.change(entries, TOGGLE));
    const dated = "{{TODO | due: 2026-12-23}} milk";
    expect(sync.sent).toEqual([
      [update(dated, "{{TODO}} milk")],
      [update("{{DONE | due: 2026-12-23}} milk", dated)],
    ]);
  });

  it("of several is one write and one notice, whose Undo is one write",
    async () => {
      const { sync } = await mount({
        Alpha: [at("tuid-a", "{{TODO}} milk", 0)],
        Beta: [at("tuid-b", "> {{TODO | due: 2026-12-01}} bread", 0)],
      }, [BETA]);
      act(() => writes.change(entries, dueOn(TODAY)));
      expect(sync.tickets.map((t) => t.scope)).toEqual([["page", "Alpha", "Beta"]]);
      expect(sync.sent).toEqual([[
        update("{{TODO | due: 2026-12-23}} milk", "{{TODO}} milk"),
        update("> {{TODO | due: 2026-12-23}} bread",
               "> {{TODO | due: 2026-12-01}} bread", B, BETA),
      ]]);
      expect(within(page(BETA)).getByText("Today")).toBeInTheDocument();
      expect(notice()).toBe("2 todos due today");
      undo();
      expect(sync.sent.slice(1)).toEqual([[
        update("{{TODO}} milk", "{{TODO | due: 2026-12-23}} milk"),
        update("> {{TODO | due: 2026-12-01}} bread",
               "> {{TODO | due: 2026-12-23}} bread", B, BETA),
      ]]);
    });

  it("past a batch's size is split under one notice and one Undo", async () => {
    const many = Array.from({ length: MAX_OPS_PER_BATCH + 1 },
                            (_, i) => at(`tuid-n${i}`, `{{TODO}} ${i}`, i));
    const { sync } = await mount({ Alpha: many });
    act(() => writes.change(entries, dueOn(TODAY)));
    expect(sync.sent.map((b) => b.length)).toEqual([MAX_OPS_PER_BATCH, 1]);
    expect(notice()).toBe(`${MAX_OPS_PER_BATCH + 1} todos due today`);
    undo();
    expect(sync.sent.map((b) => b.length))
      .toEqual([MAX_OPS_PER_BATCH, 1, MAX_OPS_PER_BATCH, 1]);
    expect(notice()).toBeUndefined();
  });

  describe("past a batch's size, when a part is refused", () => {
    const last = `${MAX_OPS_PER_BATCH}`;
    const big = async (...outcomes: Promise<DeliveryOutcome>[]) => {
      const { sync, server } = await mount({ Alpha: Array.from(
        { length: MAX_OPS_PER_BATCH + 1 },
        (_, i) => at(`tuid-n${i}`, `{{TODO}} ${i}`, i)) });
      deliverAs(sync, server, ...outcomes);
      act(() => writes.change(entries, dueOn(TODAY)));
      return sync;
    };
    const landed = Promise.resolve<DeliveryOutcome>({ status: "delivered" });

    it("names the part, and Undo puts back the others", async () => {
      const sync = await big(landed, failed("no room"));
      await wait();
      expect(notice()).toBe(`The change to "${last}" failed: no room`);
      undo();
      await wait();
      expect(sync.sent.slice(2).map((b) => b.length))
        .toEqual([MAX_OPS_PER_BATCH]);
      expect(notice()).toBeUndefined();
    });

    it("counts every refused part, with nothing to undo", async () => {
      await big(failed("no room"), failed("no room"));
      await wait();
      expect(notice()).toBe(
        `The change to ${MAX_OPS_PER_BATCH + 1} todos failed: no room`);
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });

    it("offers a refused part of an Undo again, alone", async () => {
      const sync = await big(landed, landed, landed, failed("no room"));
      await wait();
      undo();
      await wait();
      expect(notice()).toBe(`The Undo for "${last}" failed: no room`);
      undo();
      await wait();
      expect(sync.sent.slice(4)).toEqual([[update(
        `{{TODO}} ${last}`, `{{TODO | due: 2026-12-23}} ${last}`,
        uidOf(`tuid-n${last}`))]]);
      expect(notice()).toBeUndefined();
    });

    it("tells the same when the refusal comes during a press on Undo",
      async () => {
        const refusal = defer<DeliveryOutcome>();
        const sync = await big(landed, refusal.promise);
        const button = screen.getByRole("button", { name: "Undo" });
        fireEvent.mouseDown(button);
        refusal.resolve({ status: "failed", error: "no room" });
        await act(() => refusal.promise);
        fireEvent.mouseUp(button);
        fireEvent.click(button);
        expect(sync.sent.slice(2).map((b) => b.length))
          .toEqual([MAX_OPS_PER_BATCH]);
        await wait();
        expect(notice()).toBe(`The change to "${last}" failed: no room`);
      });
  });

  it("that changes nothing sends nothing and says nothing", async () => {
    const { sync } = await mount({ Alpha: [at("tuid-a", "{{TODO}} milk", 0)] });
    act(() => writes.change(entries, dueOn(null)));
    act(() => writes.change([{ ...entries[0], uid: B }], TOGGLE));
    expect(sync.sent).toEqual([]);
    expect(notice()).toBeUndefined();
  });

  it("that is refused names itself", async () => {
    const { sync, server } =
      await mount({ Alpha: [at("tuid-a", "{{TODO}} milk", 0)] });
    deliverAs(sync, server, failed("no room"));
    act(() => writes.change(entries, TOGGLE));
    await wait();
    expect(notice()).toBe('The change to "milk" failed: no room');
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(textOf()).toBe("{{TODO}} milk");
  });
});

describe("Undo", () => {
  const PAGES = { Alpha: [at("tuid-a", "{{DOING}} milk", 0)] };

  it("runs once", async () => {
    const { sync } = await mount(PAGES);
    act(() => writes.change(entries, TOGGLE));
    const run = writes.notice!.undo!;
    act(() => { run(); run(); });
    expect(sync.sent.slice(1)).toEqual([
      [update("{{DOING}} milk", "{{DONE}} milk")]]);
    expect(notice()).toBeUndefined();
  });

  it("reads a todo that has left the list, and keeps its new words",
    async () => {
      const { sync, server } = await mount(PAGES);
      fireEvent.click(list().getByRole("checkbox"));
      await wait(1000);
      expect(entries).toEqual([]);
      remote(server, sync, [
        { op: "update_text", uid: A, text: "{{DONE}} oat milk" }]);
      server.pages.set("Alpha", [at("tuid-a", "{{DONE}} oat milk", 0)]);
      sync.sent.length = 0;
      await wait(1000);

      expect(notice()).toBe('Done: "milk"');
      undo();
      await wait();
      expect(sync.sent).toEqual([
        [update("{{DOING}} oat milk", "{{DONE}} oat milk")]]);
      expect(list().getByText(/oat milk/)).toBeInTheDocument();
    });

  it("can be tried again when that read fails", async () => {
    const { sync, server } = await mount(PAGES);
    act(() => writes.change(entries, TOGGLE));
    await wait(1000);
    server.down = true;
    undo();
    await wait();
    expect(notice()).toMatch(/^Undo failed: /);
    server.down = false;
    undo();
    await wait();
    expect(sync.sent.slice(1)).toEqual([
      [update("{{DOING}} milk", "{{DONE}} milk")]]);
  });

  it("saves a draft typed while it was reading", async () => {
    const { sync, server } = await mount({
      Alpha: [at("tuid-a", "{{TODO}} milk", 0)],
      Beta: [at("tuid-b", "{{TODO}} tea", 0)],
    }, [ALPHA]);
    act(() => writes.change(entries, dueOn(TODAY)));
    await wait();
    // finished elsewhere, so the next load leaves it out
    remote(server, sync, [
      { op: "update_text", uid: B, text: "{{DONE | due: 2026-12-23}} tea" }]);
    server.pages.set("Beta", [at("tuid-b", "{{DONE | due: 2026-12-23}} tea", 0)]);
    const [first] = sync.sent.splice(0);
    server.pages.set("Alpha", applyOps(server.pages.get("Alpha")!, first, ALPHA));
    await wait(1000);
    expect(entries.map((e) => e.uid)).toEqual([A]);

    const read = defer();
    server.hold = () => read.promise;
    undo();
    const draft = "{{TODO | due: 2026-12-23}} oat milk";
    type("milk", draft);
    read.resolve();
    await wait();
    expect(sync.sent).toEqual([
      [update(draft, "{{TODO | due: 2026-12-23}} milk")],
      [update("{{TODO}} oat milk", draft),
       update("{{DONE}} tea", "{{DONE | due: 2026-12-23}} tea", B, BETA)],
    ]);
    await wait(2000);
    expect(sync.sent).toHaveLength(2);
  });

  it("that is refused says so, and can be tried again", async () => {
    const { sync, server } = await mount(PAGES);
    act(() => writes.change(entries, TOGGLE));
    await wait();
    server.pages.set("Alpha", [at("tuid-a", "{{DONE}} milk", 0)]);
    sync.sent.length = 0;
    deliverAs(sync, server, failed("no room"));
    undo();
    await wait();
    expect(notice()).toBe('The Undo for "milk" failed: no room');
    undo();
    await wait();
    const back = [update("{{DOING}} milk", "{{DONE}} milk")];
    expect(sync.sent).toEqual([back, back]);
    expect(notice()).toBeUndefined();
  });

  it("says so when nothing is left to undo", async () => {
    const { sync, server } = await mount(PAGES);
    act(() => writes.change(entries, TOGGLE));
    await wait();
    remote(server, sync, [{ op: "update_text", uid: A, text: "{{TODO}} milk" }]);
    undo();
    expect(sync.sent).toHaveLength(1);
    expect(notice()).toMatch(/^Nothing to undo/);
  });

  it("of several says which part was left alone", async () => {
    const { sync, server } = await mount({
      Alpha: [at("tuid-a", "{{TODO}} milk", 0), at("tuid-b", "{{TODO}} tea", 1)],
    });
    act(() => writes.change(entries, dueOn(TODAY)));
    await wait();
    remote(server, sync, [{ op: "update_text", uid: B, text: "tea" }]);
    server.pages.set("Alpha", [at("tuid-a", "{{TODO | due: 2026-12-23}} milk", 0),
                               at("tuid-b", "tea", 1)]);
    sync.sent.length = 0;
    undo();
    await wait();
    expect(sync.sent).toEqual([
      [update("{{TODO}} milk", "{{TODO | due: 2026-12-23}} milk")]]);
    expect(notice()).toBe("1 of 2 put back. The rest have changed since.");
  });

  it("undoes its own change when a new notice comes during its press",
    async () => {
      const { sync } = await mount({ ...PAGES, TODO: [] });
      act(() => writes.change(entries, TOGGLE));
      const button = screen.getByRole("button", { name: "Undo" });
      fireEvent.mouseDown(button);
      act(() => { writes.add("bread", null); });
      fireEvent.mouseUp(button);
      fireEvent.click(button);
      expect(sync.sent.at(-1)).toEqual([
        update("{{DOING}} milk", "{{DONE}} milk")]);
      await wait();
      expect(notice()).toBe('Added to TODO: "bread"');
    });
});

describe("Cmd-Z", () => {
  const PAGES = {
    Alpha: [at("tuid-a", "{{TODO}} milk", 0), at("tuid-b", "{{TODO}} tea", 1)],
  };
  const press = async (shiftKey = false, on: Element | Window = window) => {
    fireEvent.keyDown(on, { key: "z", metaKey: true, shiftKey });
    await wait();
  };
  const tick = async (n: number) => {
    act(() => writes.change([entries[n]], TOGGLE));
    await wait();
  };
  const both = () => [textOf(A), textOf(B)];

  it("undoes the list's changes, newest first, and Shift-Cmd-Z makes them again",
    async () => {
      const { sync } = await mount(PAGES);
      await tick(0);
      await tick(1);
      expect(both()).toEqual(["{{DONE}} milk", "{{DONE}} tea"]);
      await press();
      expect(both()).toEqual(["{{DONE}} milk", "{{TODO}} tea"]);
      expect(notice()).toBeUndefined();
      await press();
      expect(both()).toEqual(["{{TODO}} milk", "{{TODO}} tea"]);
      expect(sync.sent.at(-1)).toEqual(
        [update("{{TODO}} milk", "{{DONE}} milk")]);

      await press(true);
      expect(both()).toEqual(["{{DONE}} milk", "{{TODO}} tea"]);
      expect(notice()).toBe('Done: "milk"');
      undo();
      await wait();
      expect(both()).toEqual(["{{TODO}} milk", "{{TODO}} tea"]);
      expect(path).toBe("/");
    });

  it("goes by when each was made, in the list or in an outline", async () => {
    const { sync } = await mount(PAGES, [ALPHA]);
    type("milk", "{{TODO}} oat milk");
    act(() => writes.change([entries[0]], TOGGLE));
    type("tea", "{{TODO}} green tea");
    fireEvent.blur(textarea());
    await wait();
    await press();
    expect(both()).toEqual(["{{DONE}} oat milk", "{{TODO}} tea"]);
    await press();
    expect(both()).toEqual(["{{TODO}} oat milk", "{{TODO}} tea"]);
    await press();
    expect(both()).toEqual(["{{TODO}} milk", "{{TODO}} tea"]);
    await press(true);
    await press(true);
    expect(both()).toEqual(["{{DONE}} oat milk", "{{TODO}} tea"]);
    expect(sync.sent.at(-1)).toEqual(
      [update("{{DONE}} oat milk", "{{TODO}} oat milk")]);
  });

  it("from a line being edited shows what it undid", async () => {
    await mount(PAGES, [ALPHA]);
    await tick(0);
    fireEvent.click(within(page(ALPHA)).getByText("tea"));
    await press(false, textarea());
    expect(both()).toEqual(["{{TODO}} milk", "{{TODO}} tea"]);
    // the due strip stands still while a line is edited
    expect(document.activeElement).not.toBeInstanceOf(HTMLTextAreaElement);
  });

  it("does not undo again what the notice's Undo did", async () => {
    const { sync } = await mount(PAGES);
    await tick(0);
    await tick(1);
    undo();
    await wait();
    await press();
    expect(both()).toEqual(["{{TODO}} milk", "{{TODO}} tea"]);
    expect(sync.sent).toHaveLength(4);
    await press();
    expect(sync.sent).toHaveLength(4);
  });

  it("with the list gone goes to the Todos page, which says what it undid",
    async () => {
      const { sync } = await mount(PAGES);
      await tick(0);
      showList(false);
      await press();
      expect(sync.sent.at(-1)).toEqual(
        [update("{{TODO}} milk", "{{DONE}} milk")]);
      expect(path).toBe("/todos");
      showList(true);
      await wait();
      expect(notice()).toBe('Undone: "milk"');
      showList(false);
      showList(true);
      expect(notice()).toBeUndefined();
    });

  it("waits to say that an Undo was refused once no list is left", async () => {
    const { sync, server } = await mount(PAGES);
    await tick(0);
    const answer = defer<DeliveryOutcome>();
    deliverAs(sync, server, answer.promise);
    await press();
    showList(false);
    answer.resolve({ status: "failed", error: "no room" });
    await wait();
    expect(path).toBe("/");
    showList(true);
    expect(notice()).toBe('The Undo for "milk" failed: no room');
  });

  it("on another list says what it undid, which may not be listed there",
    async () => {
      await mount(PAGES);
      await tick(0);
      showList(false);
      showList(true);
      await press();
      expect(notice()).toBe('Undone: "milk"');
      expect(path).toBe("/");
    });

  it("says so when nothing is left of a change, and goes on to the one before",
    async () => {
      const { sync, server } = await mount(PAGES);
      await tick(0);
      await tick(1);
      remote(server, sync, [{ op: "update_text", uid: B, text: "tea" }]);
      server.pages.set("Alpha", [at("tuid-a", "{{DONE}} milk", 0),
                                 at("tuid-b", "tea", 1)]);
      sync.sent.length = 0;
      await press();
      expect(notice()).toMatch(/^Nothing to undo/);
      await press();
      expect(textOf(A)).toBe("{{TODO}} milk");
      await press(true);
      await press(true);
      expect(sync.sent.map((b) => b.map((op) => op.op === "update_text"
        && op.text))).toEqual([["{{TODO}} milk"], ["{{DONE}} milk"]]);
    });

  it("can be pressed again when the todo could not be read", async () => {
    const { sync, server } = await mount(PAGES);
    await tick(0);
    await wait(1000);
    server.down = true;
    await press();
    expect(notice()).toMatch(/^Undo failed: /);
    server.down = false;
    await press();
    expect(sync.sent.slice(1)).toEqual([
      [update("{{TODO}} milk", "{{DONE}} milk")]]);
    expect(notice()).toBeUndefined();
  });

  it("skips a change the server refused", async () => {
    const { sync, server } = await mount(PAGES);
    await tick(0);
    deliverAs(sync, server, failed("no room"));
    await tick(1);
    await press();
    expect(sync.sent.at(-1)).toEqual(
      [update("{{TODO}} milk", "{{DONE}} milk")]);
  });

  it("says on the next list that a change or an add was refused", async () => {
    const { sync, server } = await mount({ ...PAGES, TODO: [] });
    const ticked = defer<DeliveryOutcome>();
    const added = defer<DeliveryOutcome>();
    deliverAs(sync, server, ticked.promise, added.promise);
    await tick(0);
    showList(false);
    ticked.resolve({ status: "failed", error: "no room" });
    await wait();
    expect(path).toBe("/");
    showList(true);
    expect(notice()).toMatch(/milk.*no room$/);

    act(() => { writes.add("precious words", null); });
    showList(false);
    added.resolve({ status: "failed", error: "no room" });
    await wait();
    showList(true);
    expect(notice()).toBe('"precious words" was not added: no room');
  });

  it("says that a redone add was refused, on a list other than its own",
    async () => {
      const { sync, server } = await mount({ TODO: [] });
      act(() => { writes.add("milk", null); });
      await wait();
      await press();
      showList(false);
      showList(true);
      deliverAs(sync, server, failed("no room"));
      await press(true);
      await wait();
      expect(notice()).toBe('"milk" was not added: no room');
    });

  it("says that an add could not be queued again or taken away", async () => {
    const { sync } = await mount({ TODO: [] });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    act(() => { writes.add("milk", null); });
    await wait();
    const { enqueue } = sync;
    const broken = () => { throw new Error("disposed"); };
    sync.enqueue = broken;
    await press();
    expect(notice()).toMatch(/^Undo failed: .*disposed/);
    sync.enqueue = enqueue;
    await press();
    expect(entries).toEqual([]);
    sync.enqueue = broken;
    await press(true);
    expect(notice()).toMatch(/^"milk" was not added: .*disposed/);
    sync.enqueue = enqueue;
    await press(true);
    expect(entries.map((e) => e.text)).toEqual(["{{TODO}} milk"]);
  });

  it("does not bring back a user who left while the todo was read",
    async () => {
      const { sync, server } = await mount(PAGES);
      await tick(0);
      await wait(1000);
      const gate = defer<void>();
      server.hold = () => gate.promise;
      await press();
      showList(false);
      gate.resolve();
      await wait();
      expect(sync.sent).toHaveLength(2);
      expect(path).toBe("/");
      showList(true);
      expect(notice()).toBe('Undone: "milk"');
    });

  it("then Shift-Cmd-Z, when the undo fails, leaves it to undo", async () => {
    const { sync, server } = await mount(PAGES);
    await tick(0);
    await wait(1000);
    const gate = defer<void>();
    server.hold = () => gate.promise;
    server.down = true;
    await press();
    await press(true);
    gate.resolve();
    await wait();
    server.down = false;
    server.hold = null;
    expect(notice()).toMatch(/^Undo failed: /);
    await press();
    expect(sync.sent.slice(1)).toEqual([
      [update("{{TODO}} milk", "{{DONE}} milk")]]);
  });

  it("reads this device's copy while a write to the page is on its way",
    async () => {
      const { sync, server } = await mount(PAGES, [ALPHA]);
      type("tea", "{{TODO}} green tea");
      fireEvent.blur(textarea());
      await wait();
      show([]);
      // The server has neither the tick nor its undo while they are read.
      deliverAs(sync, server, undelivered(), undelivered());
      const local = vi.fn(async () => ({
        handled: true, body: pagePayload(ALPHA, applyOps(
          PAGES.Alpha, sync.sent.flat(), ALPHA)),
      }));
      setOfflineGateway({ offline: () => false, handle: local });
      act(() => writes.change([entries[1]], TOGGLE));
      await wait();
      await press();
      await press();
      expect(sync.sent.slice(1)).toEqual([
        [update("{{DONE}} green tea", "{{TODO}} green tea", B)],
        [update("{{TODO}} green tea", "{{DONE}} green tea", B)],
        [update("{{TODO}} tea", "{{TODO}} green tea", B)]]);
      expect(local).toHaveBeenCalled();
    });

  it("does not take a todo for gone that this device has not heard of",
    async () => {
      const { sync, server } = await mount(PAGES);
      await tick(0);
      await wait(1000);
      const answer = defer<DeliveryOutcome>();
      deliverAs(sync, server, answer.promise, answer.promise);
      act(() => writes.change(entries.filter((e) => e.uid === B), TOGGLE));
      await press();
      setOfflineGateway({ offline: () => false, handle: async () => ({
        handled: true, body: { block_ref_texts: {} },
        behindUntil: new Promise(() => undefined),
      }) });
      await press();
      answer.resolve({ status: "delivered" });
      await wait();
      expect(notice()).toBeUndefined();
      expect(sync.sent.at(-1)).toEqual(
        [update("{{TODO}} milk", "{{DONE}} milk")]);
    });

  it("takes an added todo away, and Shift-Cmd-Z adds it again", async () => {
    const { sync } = await mount({ TODO: [] });
    act(() => { writes.add("milk", null); });
    await wait();
    await press();
    expect(entries).toEqual([]);
    await press(true);
    expect(entries.map((e) => e.text)).toEqual(["{{TODO}} milk"]);
    expect(notice()).toBe('Added to TODO: "milk"');
    expect(sync.sent[2]).toEqual(sync.sent[0]);
    await press();
    expect(entries).toEqual([]);
  });
});

describe("add", () => {
  const added = (sync: SyncFake) => sync.sent.flat().map((op) => {
    if (op.op !== "create") throw new Error(`not a create: ${op.op}`);
    const { uid: _uid, ...rest } = op;
    return rest;
  });
  const last = (text: string, n: number) => ({
    op: "create", page_title: "TODO", parent_uid: null, order_idx: n, text });
  const KEPT = [at("tuid-x", "one", 0), at("tuid-y", "two", 6)];
  const add = (line: string, due?: IsoDate | null) => {
    let ok: boolean | undefined;
    act(() => { ok = writes.add(line, due); });
    return ok;
  };

  it.each<[string, Record<string, BlockNode[]>, CanonicalTitle[]]>([
    ["closed", { TODO: KEPT }, []],
    ["open", { TODO: KEPT }, [TODO]],
    ["open and empty", { TODO: [] }, [TODO]],
    ["missing", {}, []],
  ])("puts the todo last on a TODO page that is %s",
    async (_, pages, open) => {
      const { sync } = await mount(pages, open);
      expect(add("milk")).toBe(true);
      expect(added(sync)).toEqual([last("{{TODO | due: 2026-12-23}} milk", NOW)]);
      expect(sync.tickets[0].scope).toEqual(["page", "TODO"]);
      expect(entries.map((e) => e.text))
        .toEqual(["{{TODO | due: 2026-12-23}} milk"]);
      expect(notice()).toBe('Added to TODO, due today: "milk"');
      if (open.length > 0) {
        expect(within(page(TODO)).getByText(/milk/)).toBeInTheDocument();
      }
    });

  describe.each(["with a replica", "with no replica"])(
    "while the network and %s never answer", (how) => {
      const never = () => new Promise<never>(() => undefined);
      beforeEach(() => {
        if (how === "with a replica") {
          setOfflineGateway({ offline: () => false, handle: never });
        }
      });

      it("is queued before the key press ends", async () => {
        const { sync, server } = await mount({ TODO: KEPT });
        server.hold = never;
        act(() => { writes.add("milk", null); });
        expect(added(sync)).toEqual([last("{{TODO}} milk", NOW)]);
        expect(notice()).toBe('Added to TODO: "milk"');
      });

      it("keeps the order typed", async () => {
        const { sync, server } = await mount({ TODO: KEPT });
        server.hold = never;
        act(() => {
          writes.add("first", null);
          writes.add("second", null);
        });
        expect(added(sync)).toEqual(
          [last("{{TODO}} first", NOW), last("{{TODO}} second", NOW + 1)]);
      });
    });

  it("lands after a line of another device's that this one has not heard of",
    async () => {
      const { sync, server } = await mount({ TODO: KEPT }, [TODO]);
      server.pages.set("TODO", [...KEPT, at("tuid-z", "theirs", 30)]);
      add("milk", null);
      expect(applyOps(server.pages.get("TODO")!, sync.sent[0], TODO)
        .map((b) => b.text)).toEqual(["one", "two", "theirs", "{{TODO}} milk"]);
    });

  it("lands after a line this tab holds from a clock that is ahead",
    async () => {
      const { sync } = await mount(
        { TODO: [...KEPT, at("tuid-z", "ahead", NOW + 500)] }, [TODO]);
      add("milk", null);
      expect(added(sync)).toEqual([last("{{TODO}} milk", NOW + 501)]);
    });

  it("says why when it cannot be queued", async () => {
    const { sync } = await mount({ TODO: KEPT });
    vi.spyOn(sync, "enqueue").mockImplementationOnce(() => {
      throw new Error("no queue");
    });
    expect(add("milk", null)).toBe(false);
    expect(notice()).toMatch(/^"milk" was not added: .*no queue/);
    expect(add("milk", null)).toBe(true);
    expect(added(sync)).toEqual([last("{{TODO}} milk", NOW)]);
  });

  it("sends nothing for a text over the limit or an empty line", async () => {
    const { sync, server } = await mount({ TODO: KEPT });
    server.asked.length = 0;
    expect(add("x".repeat(1_100_000))).toBe(false);
    expect(notice()).toBe(TEXT_LENGTH_NOTICE);
    expect(add("  ")).toBe(false);
    expect(server.asked).toEqual([]);
    expect(sync.sent).toEqual([]);
  });

  it("names itself when it is refused", async () => {
    const { sync, server } = await mount({ TODO: KEPT });
    deliverAs(sync, server, failed("no room"));
    expect(add("milk", null)).toBe(true);
    await wait();
    expect(notice()).toBe('"milk" was not added: no room');
  });

  it("Undo deletes the block, guarded by its text", async () => {
    const { sync } = await mount({ TODO: KEPT }, [TODO]);
    add("milk", null);
    const [created] = sync.sent[0];
    if (created.op !== "create") throw new Error("no create");
    undo();
    await wait();
    expect(sync.sent.slice(1)).toEqual([[{
      op: "delete", uid: created.uid,
      base_subtree_hash: subtreeHash([[created.uid, "{{TODO}} milk"]]),
    }]]);
    expect(screen.queryByText(/milk/)).toBeNull();
  });

  it("Undo keeps words being typed into the added todo", async () => {
    const { sync } = await mount({ TODO: KEPT }, [TODO]);
    add("milk", null);
    fireEvent.click(within(page(TODO)).getByText("milk"));
    fireEvent.change(textarea(), { target: { value: "{{TODO}} oat milk" } });
    undo();
    await wait();
    expect(sync.sent.slice(1)).toMatchObject([
      [{ op: "update_text", text: "{{TODO}} oat milk" }]]);
    expect(notice()).toBe('"milk" has changed since it was added, so it stays.');
  });

  it("an Undo that is refused can be tried again", async () => {
    const { sync, server } = await mount({ TODO: KEPT });
    add("milk", null);
    await wait();
    server.pages.set("TODO", applyOps(KEPT, sync.sent[0], TODO));
    sync.sent.length = 0;
    deliverAs(sync, server, failed("no room"));
    undo();
    await wait(1000);
    expect(notice()).toBe("Undo failed: no room");
    undo();
    await wait();
    expect(sync.sent.map((b) => b.map((op) => op.op)))
      .toEqual([["delete"], ["delete"]]);
    expect(notice()).toBeUndefined();
  });

  it.each(["edited", "given a line under it"])(
    "Undo leaves an added todo that was %s since", async (how) => {
      const { sync, server } = await mount({ TODO: KEPT }, [TODO]);
      add("milk", null);
      const [created] = sync.sent[0];
      if (created.op !== "create") throw new Error("no create");
      server.pages.set("TODO", applyOps(KEPT, sync.sent[0], TODO));
      sync.sent.length = 0;
      remote(server, sync, how === "edited"
        ? [{ op: "update_text", uid: created.uid, text: "{{TODO}} oat milk" }]
        : [{ op: "create", uid: uidOf("tuid-z"), page_title: TODO,
             parent_uid: created.uid, order_idx: orderIdxOf(0), text: "2 pt" }]);
      undo();
      await wait();
      expect(sync.sent).toEqual([]);
      expect(notice()).toBe('"milk" has changed since it was added, so it stays.');
    });

  it("offline, makes the page in this device's copy and keeps the order",
    async () => {
      const t = await openTestDb();
      try {
        const sync = makeSync("reconnecting", { canEdit: true });
        let n = 0;
        const plain = sync.enqueue;
        sync.enqueue = (ops, scope) => {
          enqueueBatch(t.db, ops, Date.now(), batchIdOf(`b${n++}`));
          return { ...plain(ops, scope), delivered: new Promise(() => undefined) };
        };
        const local = (path: string) => handleLocalApi(
          t.db, { method: "GET", path, nowMs: Date.now() },
          { newBatchId: () => batchIdOf("none") });
        setOfflineGateway({
          offline: () => true,
          handle: async (path) => local(path),
        });
        vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
        render(
          <SyncContext.Provider value={sync}>
            <MemoryRouter>
              <TodoFeedProvider><Surface /></TodoFeedProvider>
            </MemoryRouter>
          </SyncContext.Provider>);
        await wait();
        await act(() => Promise.all(
          [writes.add("first", null), writes.add("second", null)]));
        await wait(1000);

        expect(pendingCount(t.db)).toBe(2);
        const stored = local("/api/page/TODO");
        expect(stored).toMatchObject({ status: 200, body: { blocks: [
          { text: "{{TODO}} first" }, { text: "{{TODO}} second" }] } });
        expect(entries.map((e) => e.text))
          .toEqual(["{{TODO}} first", "{{TODO}} second"]);
      } finally {
        t.close();
      }
    });
});
