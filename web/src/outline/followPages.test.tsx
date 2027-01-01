// A page renamed elsewhere, from the moment the tab is told until its view
// has left: nothing this tab writes may name the old title.
import { act, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BlockNode } from "../api/payloads";
import type { PageWindow } from "../sync/pageMoves";
import type { DeliveryOutcome, WriteTicket } from "../sync/opQueue";
import { SyncContext } from "../sync/SyncProvider";
import { block, canonicalTitleOf, clientIdOf, confirmYes, defer, makeSync, orderIdxOf,
         pageIdOf, pagePayload, ticketIdOf, typeInto, uidOf,
         type SyncFake } from "../test-helpers";
import { hearPages } from "./followPages";
import { resetKnownPages } from "./knownPages";
import { acquireOutlineSession, forgetLeftoverWrites, hearOutlineBatch,
         attachActiveOutlineWriteReplay, isOutlineSessionActive,
         peekOutlineSession, repairActiveOutlineSessions, trackActiveOutlineWrite,
         trackLeftoverWrite, writesWaitingOn,
         type OutlineSessionHandle } from "./outlineSessions";
import { nothingTo } from "./notices";
import { historyIdle, performRedo, performUndo, registerOutlineHistory,
         resetHistory,
         setHistoryNavigator, setHistoryPageLoader } from "./undoManager";
import { useOutline, type Outline } from "./useOutline";

const A = canonicalTitleOf("Kestrel");
const B = canonicalTitleOf("Kestrel Hill");
const C = canonicalTitleOf("Marsh");
const ab = () => [block("tuid-a", "alpha", { order_idx: orderIdxOf(0) }),
                  block("tuid-b", "beta", { order_idx: orderIdxOf(1) })];

const row = (id: number, name: string, createdAt = id) => ({
  id: pageIdOf(id), title: canonicalTitleOf(name), created_at: createdAt,
  updated_at: 1 });
const windowOf = (...pages: ReturnType<typeof row>[]): PageWindow =>
  ({ pages, blocks: [], tombstones: [], atHead: true, whole: false });

const opened = new Set<OutlineSessionHandle>();
function open(title: typeof A, id: number, blocks: BlockNode[] = ab()) {
  const handle = acquireOutlineSession(title, null);
  opened.add(handle);
  const payload = pagePayload(title, blocks);
  handle.receiveParentAuthoritative(
    handle.beginAuthoritativeRead(),
    { ...payload, page: { ...payload.page, ...row(id, title) } }, false);
  return handle;
}

function Harness({ name, onReady }: {
  name: typeof A; onReady: (o: Outline) => void;
}) {
  const outline = useOutline(name, ab(), confirmYes);
  useEffect(() => onReady(outline));
  return null;
}

function mount(sync: SyncFake, name = A) {
  let outline!: Outline;
  const { unmount } = render(
    <SyncContext.Provider value={sync}>
      <Harness name={name} onReady={(o) => { outline = o; }} />
    </SyncContext.Provider>);
  return { outline: () => outline, unmount };
}

const create = (title: typeof A, name: string) => ({
  op: "create" as const, uid: uidOf(name), page_title: title,
  parent_uid: null, order_idx: orderIdxOf(5), text: name });
function slowWrite(title: typeof A) {
  const delivered = defer<DeliveryOutcome>();
  const ticket: WriteTicket = {
    id: ticketIdOf("slow"), scope: ["page", title],
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
    delivered: delivered.promise,
  };
  return { ticket, delivered };
}

afterEach(() => {
  // A test that failed has not released its own.
  for (const handle of opened) handle.release();
  opened.clear();
  resetHistory();
  resetKnownPages();
});

describe("the session of a page that is renamed elsewhere", () => {
  it("tells its views where to go, and leaves the title to a new page", () => {
    const left = open(A, 1);
    const heard = vi.fn();
    left.subscribe(heard);
    hearPages(windowOf(row(1, B)));
    expect(left.getSnapshot().moved).toEqual({ to: B, isHeld: false });
    expect(heard).toHaveBeenCalledTimes(1);
    const fresh = acquireOutlineSession(A, null);
    expect(fresh.getSnapshot()).toMatchObject({ moved: null, tree: "unread" });
    fresh.release();
    left.release();
  });

  it("is held while a draft is open", () => {
    const left = open(A, 1);
    left.noteDraft(true);
    hearPages(windowOf(row(1, B)));
    expect(left.getSnapshot().moved).toEqual({ to: B, isHeld: true });
    left.noteDraft(false);
    expect(left.getSnapshot().moved).toEqual({ to: B, isHeld: false });
    left.release();
  });

  const ends: [string, DeliveryOutcome][] = [
    ["delivered", { status: "delivered" }],
    ["refused", { status: "failed", error: "no" }],
  ];
  it.each(ends)("is held until a write on its way is %s", async (_, outcome) => {
    const left = open(A, 1);
    const { ticket, delivered } = slowWrite(A);
    trackActiveOutlineWrite(ticket, [create(A, "tuid-c")]);
    hearPages(windowOf(row(1, B)));
    expect(left.getSnapshot().moved).toEqual({ to: B, isHeld: true });
    const told = vi.fn();
    left.subscribe(() => { told(left.getSnapshot().moved); });
    delivered.resolve(outcome);
    await vi.waitFor(() => {
      expect(told).toHaveBeenLastCalledWith({ to: B, isHeld: false });
    });
    left.release();
  });

  it("is held by a write made to the new title since", async () => {
    const left = open(A, 1);
    hearPages(windowOf(row(1, B)));
    const { ticket, delivered } = slowWrite(B);
    trackActiveOutlineWrite(ticket, [create(B, "tuid-c")]);
    expect(left.getSnapshot().moved?.isHeld).toBe(true);
    delivered.resolve({ status: "delivered" });
    await vi.waitFor(() => {
      expect(left.getSnapshot().moved?.isHeld).toBe(false);
    });
    left.release();
  });

  it("is let go when the replica that has an earlier load's write is gone",
     () => {
    const { ticket } = slowWrite(A);
    const left = open(A, 1);
    trackLeftoverWrite(ticket, [create(A, "tuid-c")]);
    hearPages(windowOf(row(1, B)));
    expect(left.getSnapshot().moved?.isHeld).toBe(true);
    forgetLeftoverWrites();
    expect(left.getSnapshot().moved?.isHeld).toBe(false);
    left.release();
  });

  it("is held when the replica that has this load's write is gone, since a "
     + "new view would have nothing to read the page from", async () => {
    const left = open(A, 1);
    const { ticket, delivered } = slowWrite(A);
    trackActiveOutlineWrite(ticket, [create(A, "tuid-c")]);
    await ticket.settled;
    hearPages(windowOf(row(1, B)));
    forgetLeftoverWrites();
    expect(left.getSnapshot().moved?.isHeld).toBe(true);
    const next = acquireOutlineSession(B, null);
    await vi.waitFor(() => { expect(next.readSource()).toBe("replica"); });
    next.release();
    delivered.resolve({ status: "delivered" });
    left.release();
  });

  it("goes on with the page when that is renamed again", () => {
    const left = open(A, 1);
    hearPages(windowOf(row(1, B)));
    hearPages(windowOf(row(1, C)));
    expect(left.getSnapshot().moved?.to).toBe(C);
    left.release();
  });

  it("swaps two open pages at once", () => {
    const first = open(A, 1);
    const second = open(B, 2);
    hearPages(windowOf(row(1, B), row(2, A)));
    expect(first.getSnapshot().moved?.to).toBe(B);
    expect(second.getSnapshot().moved?.to).toBe(A);
    first.release();
    second.release();
  });

  it("reads nothing more under the old title", async () => {
    const left = open(A, 1);
    const load = vi.fn(async () => []);
    left.setAuthoritativeLoader("page", load);
    const late = left.beginAuthoritativeRead();
    hearPages(windowOf(row(1, B)));
    expect(left.receiveAuthoritative(late, [])).toBe(false);
    expect(left.getSnapshot().blocks).toHaveLength(2);
    expect(left.readSource()).toBeNull();
    const again = vi.fn();
    left.putOff("readable", again);
    await left.requestAuthoritative();
    await Promise.resolve();
    expect(again).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    left.release();
  });

  it("still shows what another device writes", () => {
    const left = open(A, 1);
    left.setAuthoritativeLoader("editable", async () => []);
    hearPages(windowOf(row(1, B)));
    hearOutlineBatch({ client_id: clientIdOf("other"), ts: 1,
                       ops: [create(B, "tuid-c")] });
    expect(left.getSnapshot().blocks.map(({ uid }) => uid)).toContain("tuid-c");
    left.release();
  });

  it("hands a write that waits on to the page's new title", () => {
    const left = open(A, 1);
    const { ticket, delivered } = slowWrite(A);
    trackActiveOutlineWrite(ticket, [create(A, "tuid-c")]);
    hearPages(windowOf(row(1, B)));
    expect(writesWaitingOn([A])).toEqual([]);
    const [write] = writesWaitingOn([B]);
    expect(write.putOn(B, []).map(({ uid }) => uid)).toEqual(["tuid-c"]);
    // The new view waits for it as the old one did.
    const next = acquireOutlineSession(B, null);
    expect(next.readSource()).toBeNull();
    delivered.resolve({ status: "delivered" });
    next.release();
    left.release();
  });

  it("hands on the replay captured with a write", () => {
    const left = open(A, 1);
    const { ticket, delivered } = slowWrite(A);
    trackActiveOutlineWrite(ticket, [create(A, "tuid-c")]);
    attachActiveOutlineWriteReplay(
      ticket, A, [{ type: "ops", ops: [create(A, "tuid-captured")] }]);
    hearPages(windowOf(row(1, B)));
    const [write] = writesWaitingOn([B]);
    expect(write.putOn(B, []).map(({ uid }) => uid)).toEqual(["tuid-captured"]);
    delivered.resolve({ status: "delivered" });
    left.release();
  });

  it("hands on a write that an earlier page load left", async () => {
    open(A, 1).release();
    const { ticket, delivered } = slowWrite(A);
    trackLeftoverWrite(ticket, [create(A, "tuid-c")]);
    hearPages(windowOf(row(1, B)));
    const next = acquireOutlineSession(B, null);
    expect(next.readSource()).toBe("replica");
    const other = acquireOutlineSession(A, null);
    expect(other.readSource()).toBe("server");
    const [write] = writesWaitingOn([B]);
    expect(write.putOn(B, []).map(({ uid }) => uid)).toEqual(["tuid-c"]);
    delivered.resolve({ status: "delivered" });
    await vi.waitFor(() => { expect(writesWaitingOn([B])).toEqual([]); });
    next.release();
    other.release();
  });

  it("has an open page that it is merged into read again once the write that "
     + "waited is delivered", async () => {
    const source = open(A, 1, [block("tuid-a", "alpha")]);
    const target = open(B, 2, [block("tuid-b", "beta")]);
    const load = vi.fn(async () => []);
    target.setAuthoritativeLoader("page", load);
    const { ticket, delivered } = slowWrite(A);
    trackActiveOutlineWrite(ticket, [create(A, "tuid-c")]);
    hearPages({ ...windowOf(row(2, B)),
                blocks: [{ uid: uidOf("tuid-a"), page_id: pageIdOf(2) }],
                tombstones: [{ kind: "page", entity_id: "1" }] });
    delivered.resolve({ status: "delivered" });
    await vi.waitFor(() => { expect(load).toHaveBeenCalled(); });
    source.release();
    target.release();
  });

  it("does not fail a repair whose read found nothing under the old title",
     async () => {
    const left = open(A, 1);
    const answer = defer<BlockNode[]>();
    const load = vi.fn(() => answer.promise);
    left.setAuthoritativeLoader("page", load);
    const onStable = vi.fn();
    const repair = repairActiveOutlineSessions(onStable);
    await vi.waitFor(() => { expect(load).toHaveBeenCalled(); });
    hearPages(windowOf(row(1, B)));
    answer.reject(new Error("page not found"));
    await repair;
    expect(onStable).toHaveBeenCalledTimes(1);
    left.release();
  });

  it("is found under the new title until its views have left", () => {
    const left = open(A, 1);
    hearPages(windowOf(row(1, B)));
    const found = peekOutlineSession(B);
    expect(found?.getSnapshot().blocks).toHaveLength(2);
    found?.release();
    left.release();
    expect(peekOutlineSession(B)).toBeNull();
  });
});

describe("an outline still up after its page was renamed elsewhere", () => {
  const sentTitles = (sync: SyncFake) => sync.sent.flat()
    .flatMap((op) => "page_title" in op ? [op.page_title] : []);

  it("sends what is typed to the new title, and then lets go", async () => {
    const delivered = defer<DeliveryOutcome>();
    const sync = makeSync();
    const { enqueue } = sync;
    sync.enqueue = (...args) =>
      Object.assign(enqueue(...args), { delivered: delivered.promise });
    const reading = open(A, 1);
    const { outline } = mount(sync);
    act(() => { typeInto(outline(), uidOf("tuid-a"), "alpha two"); });
    act(() => { hearPages(windowOf(row(1, B))); });
    expect(reading.getSnapshot().moved).toEqual({ to: B, isHeld: true });
    act(() => { outline().handlers.onBlurBlock(uidOf("tuid-a")); });
    expect(sentTitles(sync)).toEqual([B]);
    expect(sync.tickets[0].scope).toEqual(["page", B]);
    expect(outline().blocks[0].text).toBe("alpha two");
    expect(reading.getSnapshot().moved).toEqual({ to: B, isHeld: true });
    await act(async () => { delivered.resolve({ status: "delivered" }); });
    expect(reading.getSnapshot().moved).toEqual({ to: B, isHeld: false });
    reading.release();
  });

  it("sends a new line there, and its undo", () => {
    const sync = makeSync();
    const reading = open(A, 1);
    const { outline } = mount(sync);
    act(() => { hearPages(windowOf(row(1, B))); });
    act(() => { outline().handlers.onSplit(uidOf("tuid-a"), 5); });
    expect(outline().blocks).toHaveLength(3);
    act(() => { outline().handlers.onUndo(); });
    expect(outline().blocks).toHaveLength(2);
    act(() => { outline().handlers.onRedo(); });
    expect(outline().blocks).toHaveLength(3);
    expect(new Set(sentTitles(sync))).toEqual(new Set([B]));
    expect(sync.tickets.map(({ scope }) => scope))
      .toEqual([["page", B], ["page", B], ["page", B]]);
    reading.release();
  });

  it("sends a line there that it makes once it is gone", () => {
    const sync = makeSync();
    const reading = open(A, 1);
    const { outline, unmount } = mount(sync);
    const { handlers } = outline();
    unmount();
    hearPages(windowOf(row(1, B)));
    handlers.onSplit(uidOf("tuid-a"), 5);
    expect(new Set(sentTitles(sync))).toEqual(new Set([B]));
    reading.release();
  });
});

describe("an undo of an edit made before the page was renamed", () => {
  it("goes to the page, and one made on a new page of the old title stays",
     async () => {
    const sync = makeSync();
    const shown: string[] = [];
    const offs = [
      setHistoryPageLoader(async () => ab()),
      setHistoryNavigator((path) => { shown.push(path); })];
    const reading = open(A, 1);
    const before = mount(sync);
    act(() => { before.outline().handlers.onIndent(uidOf("tuid-b")); });
    before.unmount();
    reading.release();
    hearPages(windowOf(row(1, B)));

    const after = mount(sync);
    act(() => { after.outline().handlers.onSplit(uidOf("tuid-a"), 5); });
    after.unmount();
    performUndo(sync);
    await historyIdle();
    performUndo(sync);
    await historyIdle();
    performRedo(sync);
    await historyIdle();
    expect(sync.tickets.map(({ scope }) => scope[1])).toEqual([A, A, A, B, B]);
    offs.forEach((off) => off());
  });

  it("sends nothing to the old title when it is told during the page's read",
     async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sync = makeSync();
    const slow = defer<BlockNode[] | null>();
    const off = setHistoryPageLoader(() => slow.promise);
    open(A, 1).release();
    const { outline, unmount } = mount(sync);
    act(() => { outline().handlers.onSplit(uidOf("tuid-a"), 5); });
    unmount();
    await vi.waitFor(() => { expect(isOutlineSessionActive(A)).toBe(false); });
    performUndo(sync);
    await Promise.resolve();
    hearPages(windowOf(row(1, B)));
    slow.resolve(null);
    await historyIdle();
    expect(sync.tickets.at(-1)?.scope).toEqual(["page", B]);
    expect(warned).toHaveBeenCalledTimes(1);
    warned.mockRestore();
    off();
  });

  it("waits for this tab's own write there, and reads the page where it is",
     async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(pagePayload(B, ab())));
    });
    const sync = makeSync();
    open(A, 1).release();
    const { outline, unmount } = mount(sync);
    act(() => { outline().handlers.onIndent(uidOf("tuid-b")); });
    unmount();
    await vi.waitFor(() => { expect(isOutlineSessionActive(A)).toBe(false); });
    const { ticket, delivered } = slowWrite(A);
    ticket.settled = Promise.resolve({ status: "failed", error: "no" });
    trackActiveOutlineWrite(ticket, [create(A, "tuid-c")]);
    performUndo(sync);
    await Promise.resolve();
    hearPages(windowOf(row(1, B)));
    delivered.resolve({ status: "delivered" });
    await historyIdle();
    expect(new Set(asked)).toEqual(new Set(["/api/page/Kestrel%20Hill"]));
    vi.unstubAllGlobals();
  });

  it("does not take a page's new title for another page", async () => {
    const sync = makeSync();
    const reads = [defer<BlockNode[]>(), defer<BlockNode[]>()];
    let n = 0;
    const offs = [setHistoryPageLoader(() => reads[n++].promise),
                  setHistoryNavigator(() => undefined)];
    open(A, 1).release();
    const { outline, unmount } = mount(sync);
    act(() => { outline().handlers.onIndent(uidOf("tuid-b")); });
    act(() => { typeInto(outline(), uidOf("tuid-a"), "alpha two"); });
    act(() => { outline().handlers.onBlurBlock(uidOf("tuid-a")); });
    unmount();
    await vi.waitFor(() => { expect(isOutlineSessionActive(A)).toBe(false); });
    performUndo(sync);
    performUndo(sync);
    reads[0].resolve([block("tuid-a", "changed since")]);
    await vi.waitFor(() => { expect(n).toBe(2); });
    hearPages(windowOf(row(1, B)));
    reads[1].resolve([block("tuid-a", "changed since", {
      children: [block("tuid-b", "beta")] })]);
    await historyIdle();
    const showNotice = vi.fn();
    registerOutlineHistory(B, {
      flushPending: () => true, applyFocus: () => undefined,
      showNotice, clearNotice: () => undefined })();
    // Not that it was so on "Kestrel", as though that were elsewhere.
    expect(showNotice).toHaveBeenCalledExactlyOnceWith(nothingTo("undo"));
    offs.forEach((off) => off());
  });

  it("says that there is nothing to undo on the page under its new title",
     async () => {
    const sync = makeSync();
    const off = setHistoryPageLoader(
      async () => [block("tuid-a", "changed since")]);
    open(A, 1).release();
    const { outline, unmount } = mount(sync);
    act(() => { typeInto(outline(), uidOf("tuid-a"), "alpha two"); });
    act(() => { outline().handlers.onBlurBlock(uidOf("tuid-a")); });
    unmount();
    await vi.waitFor(() => { expect(isOutlineSessionActive(A)).toBe(false); });
    performUndo(sync);
    await historyIdle();
    hearPages(windowOf(row(1, B)));
    const showNotice = vi.fn();
    const hooks = { flushPending: () => true, applyFocus: () => undefined,
                    showNotice, clearNotice: () => undefined };
    registerOutlineHistory(A, hooks)();
    expect(showNotice).not.toHaveBeenCalled();
    registerOutlineHistory(B, hooks)();
    expect(showNotice).toHaveBeenCalledExactlyOnceWith(nothingTo("undo"));
    off();
  });
});
