import { act, render } from "@testing-library/react";
import { StrictMode, useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockUid } from "../api/brands";
import { setOfflineGateway } from "../api/offlineGateway";
import type { BlockOp } from "../api/ops";
import type { TodosPayload } from "../api/payloads";
import { QueueDisposedError, type DeliveryOutcome, type WriteOutcome,
         type WriteTicket } from "../sync/opQueue";
import { SyncContext, type SyncStatus } from "../sync/SyncProvider";
import { canonicalTitleOf, clientIdOf, defer, jsonResponse, makeSync,
         orderIdxOf, pageIdOf, rawTitleOf, ticketIdOf, uidOf,
         type SyncFake } from "../test-helpers";
import { TodoFeedProvider, useOverdueCount, useTodoEntries, useTodoFeedError,
         useTodoFeedHoldsDone, useTodoFeedRefresh, useTodoFeedRetry,
         useTodoText } from "./TodoFeedProvider";

const RELOAD_MS = 300;
const A = uidOf("tuid-a");
const B = uidOf("tuid-b");
const HOUR = 3_600_000;

type Row = [uid: BlockUid, text: string];

const payload = (rows: readonly Row[]): TodosPayload => ({
  total: rows.length,
  groups: rows.length === 0 ? [] : [{
    page_id: pageIdOf(1), page_title: canonicalTitleOf("Alpha"),
    items: rows.map(([uid, text]) =>
      ({ uid, text, created_at: 1, updated_at: 1 })),
  }],
});

/** `/api/todos`: `open` and `done` are what it answers now; `fail` answers
 * 500; `hold` keeps every answer back until it resolves. */
interface TodoServer {
  open: Row[];
  done: Row[];
  fail: boolean;
  hold: Promise<void> | null;
  /** The status each request asked for, in order. */
  asked: string[];
  /** Runs once, as the next request leaves. */
  onRequest: (() => void) | null;
}

function serveTodos(): TodoServer {
  const server: TodoServer = {
    open: [[A, "{{TODO}} milk"], [B, "{{TODO}} bread"]],
    done: [], fail: false, hold: null, asked: [], onRequest: null,
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://app.test");
    if (url.pathname !== "/api/todos") return jsonResponse({}, 404);
    const status = url.searchParams.get("status") ?? "open";
    server.asked.push(status);
    const answer = server.fail ? jsonResponse({ detail: "down" }, 500)
      : jsonResponse(payload(status === "done" ? server.done : server.open));
    const onRequest = server.onRequest;
    server.onRequest = null;
    onRequest?.();
    if (server.hold) await server.hold;
    return answer;
  }));
  return server;
}

const update = (uid: BlockUid, text: string): BlockOp =>
  ({ op: "update_text", uid, text });
const create = (uid: BlockUid, text: string): BlockOp => ({
  op: "create", uid, page_title: rawTitleOf("Alpha"), parent_uid: null,
  order_idx: orderIdxOf(9), text,
});
const del = (uid: BlockUid): BlockOp => ({ op: "delete", uid });

let nextWrite = 1;

/** A write whose two outcomes the test decides. */
function openWrite(scope: readonly string[] = ["page", "Alpha"]) {
  const settled = defer<WriteOutcome>();
  const delivered = defer<DeliveryOutcome>();
  const ticket: WriteTicket = {
    id: ticketIdOf(`open-${nextWrite++}`), scope,
    settled: settled.promise, delivered: delivered.promise,
  };
  return { ticket, settled, delivered };
}

const PERSISTED: WriteOutcome = { status: "persisted", pending: 1 };
const DELIVERED: DeliveryOutcome = { status: "delivered" };

/** Lets answers and tickets land, and `ms` pass. */
const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

let texts: string[] | undefined;
let holdsDone: boolean;
let error: string | null;
let overdue: number;
let renders: number;
let textOf: (uid: BlockUid) => string | null;
let retry: () => void;

function Probe() {
  texts = useTodoEntries()?.map((e) => e.text);
  holdsDone = useTodoFeedHoldsDone();
  error = useTodoFeedError();
  textOf = useTodoText();
  retry = useTodoFeedRetry();
  return null;
}

function CountProbe() {
  overdue = useOverdueCount();
  renders += 1;
  return null;
}

function View({ done }: { done: boolean }) {
  useTodoFeedRefresh({ done });
  return null;
}

const tree = (sync: SyncFake, children: ReactNode = null) => (
  <SyncContext.Provider value={sync}>
    <TodoFeedProvider><Probe />{children}</TodoFeedProvider>
  </SyncContext.Provider>
);

/** The provider mounted and its first load landed. */
async function mounted(status: SyncStatus = "connected",
                       children: ReactNode = null, server = serveTodos()) {
  const sync = makeSync(status);
  const view = render(tree(sync, children));
  await wait();
  const asked = server.asked.length;
  return {
    server, sync, ...view,
    /** Requests since the first load. */
    since: () => server.asked.slice(asked),
    show: (next: ReactNode, resyncGeneration = 0) =>
      view.rerender(tree({ ...sync, resyncGeneration }, next)),
    connection: (to: SyncStatus) =>
      view.rerender(tree({ ...sync, status: to }, children)),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 5, 10, 12));
  renders = 0;
});
afterEach(() => {
  setOfflineGateway(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the first load", () => {
  it("is one request, sent after the children's own", async () => {
    const server = serveTodos();
    let askedBefore: number | null = null;
    function Child() {
      useEffect(() => { askedBefore = server.asked.length; }, []);
      return null;
    }
    render(tree(makeSync(), <Child />));

    expect(askedBefore).toBe(0);
    expect(server.asked).toEqual(["open"]);
    expect(texts).toBeUndefined();
    await wait();
    expect(texts).toEqual(["{{TODO}} milk", "{{TODO}} bread"]);
    expect(server.asked).toEqual(["open"]);
  });

  it("is shared with a view that mounts with the app", async () => {
    const { server } = await mounted("connected", <View done={false} />);
    expect(server.asked).toEqual(["open"]);
  });

  it("is one request when StrictMode replays the effects", async () => {
    const server = serveTodos();
    render(<StrictMode>{tree(makeSync(), <View done={false} />)}</StrictMode>);
    await wait();
    expect(server.asked).toEqual(["open"]);
    expect(texts).toHaveLength(2);
  });
});

describe("this tab's edits", () => {
  it("show at once, and reload once delivered", async () => {
    const { server, sync, since } = await mounted();
    const write = openWrite();

    act(() => sync.emitLocal({
      ticket: write.ticket, ops: [update(A, "{{DONE}} milk")] }));
    expect(texts).toEqual(["{{DONE}} milk", "{{TODO}} bread"]);

    write.settled.resolve(PERSISTED);
    await wait(HOUR);
    expect(since()).toEqual([]);

    server.open = [[B, "{{TODO}} bread"]];
    write.delivered.resolve(DELIVERED);
    await wait(RELOAD_MS - 1);
    expect(since()).toEqual([]);
    await wait(1);
    expect(since()).toEqual(["open"]);
    expect(texts).toEqual(["{{TODO}} bread"]);
  });

  it("make one reload for a burst", async () => {
    const { server, sync, since } = await mounted();
    server.open = [[A, "{{TODO}} milk 5"]];
    for (let i = 1; i <= 5; i++) {
      act(() => { sync.enqueue([update(A, `{{TODO}} milk ${i}`)]); });
      await wait(RELOAD_MS - 100);
    }
    expect(since()).toEqual([]);
    await wait(HOUR);
    expect(since()).toEqual(["open"]);
  });

  it("go when the queue drops them, and reload", async () => {
    const { sync, since } = await mounted();
    const write = openWrite();
    act(() => sync.emitLocal({
      ticket: write.ticket, ops: [update(A, "{{DONE}} milk")] }));

    write.settled.resolve({ status: "failed", error: new Error("refused") });
    write.delivered.resolve({ status: "failed", error: new Error("refused") });
    await wait();
    expect(texts).toEqual(["{{TODO}} milk", "{{TODO}} bread"]);
    await wait(RELOAD_MS);
    expect(since()).toEqual(["open"]);
  });

  it("stay, with no request, while the queue reports nothing", async () => {
    const { sync, since } = await mounted();
    act(() => sync.emitLocal({
      ticket: openWrite().ticket, ops: [update(A, "{{DONE}} milk")] }));
    await wait(24 * HOUR);
    expect(texts).toEqual(["{{DONE}} milk", "{{TODO}} bread"]);
    expect(since()).toEqual([]);
  });

  it("stay when the queue is disposed, which drops nothing", async () => {
    const { sync, since } = await mounted();
    const write = openWrite();
    act(() => sync.emitLocal({
      ticket: write.ticket, ops: [update(A, "{{DONE}} milk")] }));
    write.delivered.resolve(
      { status: "failed", error: new QueueDisposedError() });
    await wait(HOUR);
    expect(texts).toEqual(["{{DONE}} milk", "{{TODO}} bread"]);
    expect(since()).toEqual([]);
  });

  it("make no request for plain typing", async () => {
    const { sync, since } = await mounted();
    act(() => {
      sync.enqueue([create(uidOf("tuid-c"), "plain")], ["page", "Alpha"]);
      sync.enqueue([update(uidOf("tuid-c"), "plain words")],
                   ["page", "Alpha"]);
    });
    await wait(HOUR);
    expect(since()).toEqual([]);
  });

  it("list a block made a todo on the one page its write is scoped to",
     async () => {
    const { sync } = await mounted();
    const plain = uidOf("tuid-c");
    act(() => sync.emitLocal({
      ticket: openWrite(["page", "Alpha", "Beta"]).ticket,
      ops: [update(plain, "{{TODO}} eggs")] }));
    expect(textOf(plain)).toBeNull();
    act(() => sync.emitLocal({
      ticket: openWrite(["page", "Beta", "Beta"]).ticket,
      ops: [update(plain, "{{TODO}} eggs")] }));
    expect(textOf(plain)).toBe("{{TODO}} eggs");
  });

  it("are read by useTodoText before React renders them", async () => {
    const { sync } = await mounted();
    const read = textOf;
    act(() => {
      sync.emitLocal({
        ticket: openWrite().ticket, ops: [update(A, "{{TODO}} oat milk")] });
      expect(texts).toEqual(["{{TODO}} milk", "{{TODO}} bread"]);
      expect(read(A)).toBe("{{TODO}} oat milk");
    });
    expect(textOf).toBe(read);
    expect(read(uidOf("tuid-zz"))).toBeNull();
  });
});

describe("a stored delete", () => {
  const removeA = async (status: SyncStatus, outcome: WriteOutcome) => {
    const rig = await mounted(status);
    const write = openWrite();
    act(() => rig.sync.emitLocal({ ticket: write.ticket, ops: [del(A)] }));
    await wait(RELOAD_MS);
    expect(rig.since()).toEqual([]);
    write.settled.resolve(outcome);
    await wait(HOUR);
    return rig.since();
  };

  it("reloads while not connected", async () => {
    expect(await removeA("reconnecting", PERSISTED)).toEqual(["open"]);
  });

  it("reloads from the replica while the socket is down", async () => {
    const { server, sync } = await mounted("reconnecting");
    const asked = server.asked.length;
    const handle = vi.fn(async (_path: string) => ({
      handled: true, status: 200, body: payload([[B, "{{TODO}} bread"]]) }));
    setOfflineGateway({ offline: () => true, handle });
    const write = openWrite();
    act(() => sync.emitLocal({ ticket: write.ticket, ops: [del(A)] }));
    write.settled.resolve(PERSISTED);
    await wait(HOUR);
    expect(handle.mock.calls.map(([path]) => path))
      .toEqual(["/api/todos?status=open"]);
    expect(texts).toEqual(["{{TODO}} bread"]);
    expect(error).toBeNull();
    expect(server.asked).toHaveLength(asked);
  });

  it("waits for delivery while connected", async () => {
    expect(await removeA("connected", PERSISTED)).toEqual([]);
  });

  it("makes no reload when local storage did not take it", async () => {
    const failed: WriteOutcome =
      { status: "failed", error: new Error("disk full") };
    expect(await removeA("reconnecting", failed)).toEqual([]);
  });
});

describe("other devices and resyncs", () => {
  it("a remote batch shows at once and reloads", async () => {
    const { server, sync, since } = await mounted();
    act(() => sync.emit({ client_id: clientIdOf("other"), ts: 9,
                          ops: [update(A, "{{TODO}} oat milk")] }));
    expect(texts).toEqual(["{{TODO}} oat milk", "{{TODO}} bread"]);
    server.open = [[A, "{{TODO}} oat milk"]];
    await wait(RELOAD_MS);
    expect(since()).toEqual(["open"]);
    expect(texts).toEqual(["{{TODO}} oat milk"]);
  });

  it("news told as a request leaves outlives that request's answer",
     async () => {
    const { server, sync, since } = await mounted();
    server.onRequest = () => sync.emit({
      client_id: clientIdOf("other"), ts: 9,
      ops: [update(A, "{{TODO}} oat milk")] });
    act(() => retry());
    await wait();
    expect(texts).toEqual(["{{TODO}} oat milk", "{{TODO}} bread"]);
    await wait(RELOAD_MS);
    expect(since()).toEqual(["open", "open"]);
  });

  it("every load is a request of its own, past the browser's cache",
     async () => {
    await mounted("connected", <View done />);
    const inits = vi.mocked(fetch).mock.calls.map(([, init]) => init?.cache);
    expect(inits).toEqual(["no-store", "no-store"]);
  });

  it("a resync brings what no batch told of", async () => {
    const { server, show, since } = await mounted();
    server.open = [[B, "{{TODO}} rye bread"]];
    show(null, 1);
    await wait(HOUR);
    expect(texts).toEqual(["{{TODO}} rye bread"]);
    expect(since()).toEqual(["open"]);
  });

  it("a write that is no batch, as a page delete, reloads once per burst",
     async () => {
    const { server, sync, since } = await mounted();
    server.open = [[B, "{{TODO}} bread"]];
    act(() => {
      sync.emitOtherWrite();
      sync.emitOtherWrite();
    });
    await wait(RELOAD_MS - 1);
    expect(since()).toEqual([]);
    await wait(HOUR);
    expect(since()).toEqual(["open"]);
    expect(texts).toEqual(["{{TODO}} bread"]);
  });

  it("a reconnect reloads, as an offline answer can lack a batch it covers",
     async () => {
    const { server, sync, connection, since } = await mounted();
    act(() => sync.emit({ client_id: clientIdOf("other"), ts: 9,
                          ops: [update(A, "{{TODO}} oat milk")] }));
    connection("reconnecting");
    await wait(HOUR);
    expect(texts).toEqual(["{{TODO}} milk", "{{TODO}} bread"]);
    expect(since()).toEqual(["open"]);

    server.open = [[A, "{{TODO}} oat milk"]];
    connection("connected");
    await wait(HOUR);
    expect(texts).toEqual(["{{TODO}} oat milk"]);
    expect(since()).toEqual(["open", "open"]);
  });

  it("a reconnect during a load reloads once that load lands", async () => {
    const { server, connection, since, sync } = await mounted("reconnecting");
    const held = defer();
    server.hold = held.promise;
    act(() => sync.emit({ client_id: clientIdOf("other"), ts: 9,
                          ops: [update(A, "{{TODO}} oat milk")] }));
    await wait(RELOAD_MS);
    server.hold = null;
    connection("connected");
    await wait(HOUR);
    expect(since()).toEqual(["open"]);
    held.resolve();
    await wait(RELOAD_MS);
    expect(since()).toEqual(["open", "open"]);
  });

  it("the first connection makes no second request", async () => {
    const { connection, since } = await mounted("connecting");
    connection("connected");
    await wait(HOUR);
    expect(since()).toEqual([]);
  });

  it("the first connection reloads once after a load that failed", async () => {
    const server = serveTodos();
    server.fail = true;
    const { connection } = await mounted("connecting", null, server);
    expect(error).not.toBeNull();
    server.fail = false;
    connection("connected");
    await wait(HOUR);
    expect(server.asked).toEqual(["open", "open"]);
    expect(texts).toEqual(["{{TODO}} milk", "{{TODO}} bread"]);
    expect(error).toBeNull();
  });

  it("a resync reloads at once, replacing a load in flight", async () => {
    const { server, show, since } = await mounted();
    const held = defer();
    server.hold = held.promise;
    server.open = [[A, "{{TODO}} stale"]];
    show(null, 1);
    server.hold = null;
    server.open = [[A, "{{TODO}} fresh"]];
    show(null, 2);
    await wait();
    expect(since()).toEqual(["open", "open"]);
    held.resolve();
    await wait(HOUR);
    expect(texts).toEqual(["{{TODO}} fresh"]);
    expect(since()).toHaveLength(2);
  });
});

describe("views", () => {
  it("a mounting view reloads at once", async () => {
    const { show, since } = await mounted();
    show(<View done={false} />);
    expect(since()).toEqual(["open"]);
  });

  it("a view of finished todos adds them while it is mounted", async () => {
    const { server, sync, show, since } = await mounted();
    server.done = [[uidOf("tuid-d"), "{{DONE}} eggs"]];
    show(<View done />);
    expect(since()).toEqual(["open", "done"]);
    await wait();
    expect(texts).toEqual(
      ["{{TODO}} milk", "{{TODO}} bread", "{{DONE}} eggs"]);

    show(null);
    act(() => { sync.enqueue([del(B)]); });
    await wait(RELOAD_MS);
    expect(since()).toEqual(["open", "done", "open"]);
  });

  it("finished todos do not wait for a load without them", async () => {
    const { server, show, since } = await mounted();
    server.hold = new Promise(() => undefined);
    show(<View key="strip" done={false} />);
    server.hold = null;
    server.done = [[uidOf("tuid-d"), "{{DONE}} eggs"]];
    show(<View key="page" done />);
    await wait();
    expect(since()).toEqual(["open", "open", "done"]);
    expect(texts).toContain("{{DONE}} eggs");
  });

  it("the feed says whether it holds the finished todos", async () => {
    const { server, show } = await mounted();
    expect(holdsDone).toBe(false);
    const held = defer<void>();
    server.hold = held.promise;
    show(<View done />);
    await wait();
    expect(holdsDone).toBe(false);
    held.resolve();
    await wait();
    expect(holdsDone).toBe(true);
  });

  it("a load of finished todos that failed gave none", async () => {
    const { server, show } = await mounted();
    server.fail = true;
    show(<View done />);
    await wait();
    expect(error).not.toBeNull();
    expect(holdsDone).toBe(false);
  });

  it("a component reading an unchanged value does not re-render", async () => {
    const { sync } = await mounted("connected", <CountProbe />);
    expect(overdue).toBe(0);
    const before = renders;
    act(() => { sync.enqueue([update(A, "{{TODO}} oat milk")]); });
    await wait(RELOAD_MS);
    expect(renders).toBe(before);

    act(() => {
      sync.enqueue([update(A, "{{TODO | due: 2026-06-09}} milk")]);
    });
    expect(overdue).toBe(1);
    expect(renders).toBe(before + 1);
  });
});

describe("a first load that fails", () => {
  const failingFirst = (status: SyncStatus) => {
    const server = serveTodos();
    server.fail = true;
    const held = defer();
    server.hold = held.promise;
    const sync = makeSync(status);
    const view = render(tree(sync));
    return { server, held, connection: (to: SyncStatus) =>
      view.rerender(tree({ ...sync, status: to })) };
  };

  it("is tried again when the connection came up during it", async () => {
    const { server, held, connection } = failingFirst("connecting");
    connection("connected");
    held.resolve();
    await wait(RELOAD_MS - 1);
    expect(server.asked).toHaveLength(1);
    expect(error).toContain("down");
    server.fail = false;
    await wait(1);
    expect(server.asked).toHaveLength(2);
    expect(error).toBeNull();
    expect(texts).toHaveLength(2);
  });

  it("is not, until the connection is up", async () => {
    const { server, held, connection } = failingFirst("connecting");
    held.resolve();
    await wait(HOUR);
    expect(server.asked).toHaveLength(1);
    // The reload for the connection, and its one more try.
    connection("connected");
    await wait(HOUR);
    expect(server.asked).toHaveLength(3);
  });

  it("is not once a list has landed", async () => {
    const { server, since } = await mounted();
    server.fail = true;
    act(() => retry());
    await wait(HOUR);
    expect(since()).toHaveLength(1);
  });
});

describe("a failing server", () => {
  /** The first load and its one more try have failed, and a day has
   * passed. */
  const failing = async () => {
    const server = serveTodos();
    server.fail = true;
    const sync = makeSync();
    const view = render(tree(sync));
    await wait(24 * HOUR);
    expect(server.asked).toEqual(["open", "open"]);
    expect(error).toContain("down");
    return { server, sync, view,
             /** Requests since. */
             since: () => server.asked.slice(2) };
  };

  it("gets one more request per edit, and none after", async () => {
    const { sync, since } = await failing();
    act(() => sync.emitLocal({
      ticket: openWrite().ticket, ops: [update(A, "{{TODO}} x")] }));
    await wait(24 * HOUR);
    expect(since()).toHaveLength(1);
    act(() => sync.emit({ client_id: clientIdOf("other"), ts: 9,
                          ops: [del(B)] }));
    await wait(24 * HOUR);
    expect(since()).toHaveLength(2);
  });

  it("gets one more request per write that is no batch", async () => {
    const { sync, since } = await failing();
    act(() => sync.emitOtherWrite());
    await wait(24 * HOUR);
    expect(since()).toHaveLength(1);
  });

  it.each<[string, (sync: SyncFake) => void]>([
    ["a write that is no batch", (sync) => sync.emitOtherWrite()],
    ["another device's edit", (sync) => sync.emit({
      client_id: clientIdOf("other"), ts: 9, ops: [del(B)] })],
  ])("gets one more request for %s told during a load that fails",
     async (_name, tell) => {
    const { server, sync, since } = await failing();
    const held = defer();
    server.hold = held.promise;
    act(() => retry());
    act(() => tell(sync));
    held.resolve();
    await wait(RELOAD_MS - 1);
    expect(since()).toHaveLength(1);
    await wait(1);
    expect(since()).toHaveLength(2);
    await wait(24 * HOUR);
    expect(since()).toHaveLength(2);
  });

  it("is asked again for a delete stored after the failure", async () => {
    const { server, sync, view, since } = await failing();
    view.rerender(tree({ ...sync, status: "reconnecting" }));
    const held = defer();
    server.hold = held.promise;
    act(() => retry());
    const write = openWrite();
    act(() => sync.emitLocal({ ticket: write.ticket, ops: [del(A)] }));
    held.resolve();
    await wait(HOUR);
    expect(since()).toHaveLength(1);
    write.settled.resolve(PERSISTED);
    await wait(24 * HOUR);
    expect(since()).toHaveLength(2);
  });

  it("gets no request for a batch the feed does not keep", async () => {
    const { sync, since } = await failing();
    act(() => {
      sync.enqueue([{ op: "set_collapsed", uid: A, collapsed: true }]);
      sync.emit({ client_id: clientIdOf("other"), ts: 9,
                  ops: [update(uidOf("tuid-c"), "plain")] });
    });
    await wait(24 * HOUR);
    expect(since()).toHaveLength(0);
  });

  it.each<[string, (view: { rerender: (ui: ReactNode) => void },
                    sync: SyncFake) => void]>([
    ["Retry", () => act(() => retry())],
    ["a resync", (view, sync) =>
      view.rerender(tree({ ...sync, resyncGeneration: 1 }))],
    ["a reconnect", (view, sync) => {
      view.rerender(tree({ ...sync, status: "reconnecting" }));
      view.rerender(tree(sync));
    }],
    ["a view mounting", (view, sync) =>
      view.rerender(tree(sync, <View done={false} />))],
  ])("is asked again by %s, and the error goes", async (_name, again) => {
    const { server, sync, view, since } = await failing();
    server.fail = false;
    again(view, sync);
    await wait(RELOAD_MS);
    expect(since()).toHaveLength(1);
    expect(error).toBeNull();
    expect(texts).toHaveLength(2);
  });

  it("keeps the last list when a reload fails", async () => {
    const { server } = await mounted();
    server.fail = true;
    act(() => retry());
    await wait();
    expect(error).toContain("down");
    expect(texts).toHaveLength(2);
  });
});

it("an idle app makes no request", async () => {
  const { since } = await mounted("connected", <View done />);
  await wait(24 * HOUR);
  expect(since()).toEqual([]);
});

it("unmounting leaves no timer, and later news starts none", async () => {
  const { sync, since, unmount } = await mounted();
  const write = openWrite();
  act(() => {
    sync.emitLocal({ ticket: write.ticket, ops: [del(A)] });
    sync.enqueue([del(B)]);
  });
  await wait();
  expect(vi.getTimerCount()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  write.delivered.resolve(DELIVERED);
  await wait(HOUR);
  expect(since()).toEqual([]);
});

it("outside the provider the hooks read an empty feed", () => {
  serveTodos();
  render(<><Probe /><CountProbe /><View done /></>);
  act(() => retry());
  expect(texts).toBeUndefined();
  expect(error).toBeNull();
  expect(overdue).toBe(0);
  expect(textOf(A)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
