// pattern: Imperative Shell
// Runs one drawn example through the real feed store (feedStore.ts) beside a
// model of what it is told and of the server it reads, written from
// docs/architecture/contracts/frontend.md § The todo feed. The offline
// gateway stands in for the transport, so each request waits until a step
// answers it, and the store's timer and Date.now are vitest's fakes
// (fakeStoreClock), so a run replays from its seed. Stops at the first step
// with a problem and returns every problem found there, each led by the
// invariant it breaks:
//
//   stopped  nothing is requested before start or after its stop
//   cause    a load begins only when something was told since the last one
//            began, which bounds the loads by the events and gives a failing
//            server none that nothing asked for. The one more try of a first
//            load counts as told as that load fails
//   now      a start, a mount, Retry and a resync load at once exactly when
//            their rows say so
//   wait     nothing else loads at once, and a reload waits RELOAD_DELAY_MS
//            from the last news, or from the end of the load it came during,
//            so none begins while a load is live
//   late     news is loaded for by then
//   done     a load reads finished todos exactly when a view needs them
//   stale    only the live load's last answer, or its first failure, changes
//            what the store shows
//   holds    the store says it holds the finished todos exactly when the last
//            load to land read them
//   error    the error is set exactly when the last load to end failed
//   equal    with everything told and delivered, nothing loading or waiting
//            and no error, the list is the server's, finished todos included
//            while a view needs them
//   dispose  a batch whose queue was disposed goes on showing, and has no
//            reload wait for it
//   quiet    once events stop, one more load at most, and the one more try
//            of a first load if that is still to come
import { afterEach, beforeEach, vi } from "vitest";
import type { BlockUid, CanonicalTitle } from "../../api/brands";
import {
  setOfflineGateway, type GatewayResult,
} from "../../api/offlineGateway";
import type { BlockOp } from "../../api/ops";
import type { TodosPayload } from "../../api/payloads";
import { QueueDisposedError, type DeliveryOutcome,
         type WriteOutcome } from "../../sync/opQueue";
import { defer, orderIdxOf, pageIdOf, ticketIdOf,
         uidOf } from "../../test-helpers";
import { createFeedStore, RELOAD_DELAY_MS,
         type FeedStore } from "../../todos/feedStore";
import { applied, isTodoText, todosOf, type Block, type Server } from "./model";
import { PAGES, START, stored, textOf } from "./run";
import type { StoreExample, StoreOpDraw, StoreStep } from "./storeArbitraries";

/** The seam the teeth swap a broken store through. */
export type MakeStore = (connected: () => boolean) => FeedStore;
export const REAL_STORE: MakeStore = createFeedStore;

export interface StoreRunResult {
  readonly problems: readonly string[];
  /** The named paths this example reached, for the suite's tally. */
  readonly reached: ReadonlySet<string>;
}

type Status = "open" | "done";

interface Request {
  readonly status: Status;
  readonly load: Load;
  readonly answer: (result: GatewayResult) => void;
  /** What it read, once it has. */
  body: TodosPayload | null;
  readAt: number;
  answered: boolean;
}

interface Load {
  readonly n: number;
  readonly requests: Request[];
  readonly needsDone: boolean;
  ended: boolean;
}

interface Batch {
  readonly id: string;
  readonly ops: readonly BlockOp[];
  /** The feed kept it, and has not been told how it ended. */
  held: boolean;
  /** Null until local storage reports on it. */
  stored: boolean | null;
  arrived: boolean;
  readonly settled: (outcome: WriteOutcome) => void;
  readonly delivered: (outcome: DeliveryOutcome) => void;
}

const HOUR = 3_600_000;
const flush = () =>
  new Promise<void>((resolve) => { setImmediate(resolve); });

const isDone = (block: Block): boolean => block.text.startsWith("{{DONE");
const reshapes = (ops: readonly BlockOp[]): boolean =>
  ops.some((op) => op.op === "delete" || op.op === "move");
const makesTodo = (op: BlockOp): boolean =>
  (op.op === "create" || op.op === "update_text") && isTodoText(op.text);
/** A batch of these is news once the server has it, whatever is listed. */
const surelyNews = (ops: readonly BlockOp[]): boolean =>
  reshapes(ops) || ops.some(makesTodo);
const keptLocally = (ops: readonly BlockOp[]): boolean =>
  surelyNews(ops) || ops.some((op) => op.op === "update_text");

const listed = (rows: readonly { page: string; uid: BlockUid;
                                 text: string }[]): string =>
  rows.map((r) => `${r.page}/${r.uid}/${r.text}`).join(" | ");

/** Installs the fake clock and takes the gateway down after each test. */
export function fakeStoreClock(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    setOfflineGateway(null);
    vi.useRealTimers();
  });
}

class StoreWorld {
  readonly problems: string[] = [];
  readonly reached = new Set<string>();
  readonly store: FeedStore;

  server = START;
  /** When each block's text last changed. */
  stamps = new Map<BlockUid, number>();
  changes = 1;
  /** The server before the last batch from another device. */
  beforeRemote = START;
  /** What the replica holds of the server while the socket is down. */
  replica = START;
  connected = true;
  untold: (readonly BlockOp[])[] = [];

  queue: Batch[] = [];
  unsettled: Batch[] = [];
  /** Blocks a disposed queue's batches named, whose edits stay shown. */
  limbo = new Set<BlockUid>();
  pool = START.map((b) => b.uid);
  nextId = 0;

  running = false;
  stop: (() => void) | null = null;
  views: (null | (() => void))[] = [];

  loads = 0;
  live: Load | null = null;
  requests: Request[] = [];
  /** Something was told since the last load began, and when. */
  told = false;
  toldAt = 0;
  /** Told news that no load has covered, and when the last came. */
  news = false;
  newsAt = 0;
  /** When the live load last ended. */
  endedAt = 0;
  failed = false;
  landed = false;
  /** The one more try of a first load is spent. */
  triedAgain = false;
  holdsDone = false;
  /** A load failed, and nothing was told since. */
  untoldFailure = false;

  constructor(make: MakeStore) {
    setOfflineGateway({ offline: () => true, handle: (path) => this.ask(path) });
    this.store = make(() => this.connected);
  }

  problem(text: string): void {
    if (!this.problems.includes(text)) this.problems.push(text);
  }

  // ---- the server ---------------------------------------------------------

  receive(ops: readonly BlockOp[]): void {
    this.server = applied(this.server, ops, stored);
    this.changes += 1;
    for (const op of ops) {
      if (op.op === "create" || op.op === "update_text") {
        this.stamps.set(op.uid, this.changes);
      }
    }
  }

  /** What a request reads now: the server, or the replica with this tab's
   * stored batches over it. */
  todos(status: Status): Block[] {
    const from: Server = this.connected ? this.server
      : this.queue.filter((b) => b.stored)
        .reduce((s, b) => applied(s, b.ops, stored), this.replica);
    return todosOf(from).filter((b) => isDone(b) === (status === "done"));
  }

  read(request: Request): void {
    if (request.body !== null) return;
    if (!this.connected) this.reached.add("load answered by the replica");
    const rows = this.todos(request.status);
    const pages = [...new Set(rows.map((b) => b.page))];
    request.readAt = this.changes;
    request.body = {
      total: rows.length,
      groups: pages.map((page_title, i) => ({
        page_id: pageIdOf(i + 1), page_title,
        items: rows.filter((b) => b.page === page_title).map((b) => ({
          uid: b.uid, text: b.text, created_at: 1,
          updated_at: this.stamps.get(b.uid) ?? 1 })),
      })),
    };
  }

  // ---- the store's requests -----------------------------------------------

  ask(path: string): Promise<GatewayResult> {
    const status = path.endsWith("status=done") ? "done" : "open";
    // Each load asks for the open todos first.
    const load = status === "open" ? this.began() : this.live;
    const { promise, resolve } = defer<GatewayResult>();
    if (load === null) this.problem("done: finished todos asked for alone");
    else {
      const request: Request = { status, load, answer: resolve, body: null,
                                 readAt: 0, answered: false };
      load.requests.push(request);
      this.requests.push(request);
    }
    return promise;
  }

  began(): Load {
    const load: Load = { n: this.loads++, requests: [], ended: false,
                         needsDone: this.needsDone() };
    if (!this.running) this.problem(`stopped: load ${load.n} began`);
    if (!this.told) {
      this.problem(`cause: load ${load.n} began with nothing told since ` +
                   "the last one did");
    }
    if (this.live !== null) this.reached.add("load superseded");
    this.live = load;
    this.told = false;
    this.news = false;
    return load;
  }

  needsDone(): boolean { return this.views.some((v) => v !== null); }

  /** Told to the store: `news` when the contract has it want a load. */
  tell(news: boolean): void {
    this.told = true;
    this.untoldFailure = false;
    this.toldAt = Date.now();
    if (!news) return;
    if (!this.running) this.reached.add("news while stopped");
    else if (this.live !== null) this.reached.add("news during a load");
    else if (vi.getTimerCount() > 0) this.reached.add("news before a reload");
    this.news = true;
    this.newsAt = this.toldAt;
  }

  /** Runs `act`, which must begin one load when `now`, and else none. */
  async act(now: boolean, name: string, act: () => void): Promise<void> {
    const before = this.loads;
    act();
    await flush();
    const n = this.loads - before;
    if (now && n !== 1) this.problem(`now: ${name} began ${n} loads, not 1`);
    if (!now && n !== 0) {
      this.problem(`${name === "ask" ? "now" : "wait"}: ${name} began a load`);
    }
  }

  /** The app starting, a view mounting, or Retry. */
  async asks(act: () => void): Promise<void> {
    this.told = true;
    this.untoldFailure = false;
    this.toldAt = Date.now();
    const lacksDone = this.live !== null && this.needsDone()
      && !this.live.needsDone;
    if (this.running && this.live !== null) {
      this.reached.add(lacksDone ? "load replaced for finished todos"
        : "load shared");
    }
    await this.act(this.running && (this.live === null || lacksDone),
                   "ask", act);
  }

  async wait(ms: number): Promise<void> {
    const news = this.news;
    const wasLive = this.live !== null;
    const first = Math.max(this.newsAt, this.endedAt) + RELOAD_DELAY_MS;
    const last = Math.max(this.toldAt, this.endedAt) + RELOAD_DELAY_MS;
    const before = this.loads;
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // Stepped to the two bounds, so a load's place among them shows.
      const next = [first - 1, first, last]
        .find((t) => t > Date.now() && t < until) ?? until;
      vi.advanceTimersByTime(next - Date.now());
      if (news && this.loads > before && Date.now() < first) {
        this.problem("wait: a reload began before the wait was over");
        break;
      }
      this.checkLate();
    }
    await flush();
    if (wasLive && this.loads > before) {
      this.problem("wait: a reload began while a load was live");
    }
    if (this.loads > before + 1) this.problem("wait: one timer, two loads");
  }

  checkLate(): void {
    const last = Math.max(this.toldAt, this.endedAt) + RELOAD_DELAY_MS;
    if (this.running && this.live === null && this.news && Date.now() >= last) {
      this.problem("late: news told and never loaded for");
    }
  }

  async answer(request: Request, ok: boolean): Promise<void> {
    const { load } = request;
    this.read(request);
    request.answered = true;
    this.requests = this.requests.filter((r) => r !== request);
    const ends = !load.ended
      && (!ok || load.requests.every((r) => r.answered));
    load.ended ||= ends;
    const counts = ends && load === this.live;
    if (counts) this.ended(load, ok);
    else if (ends) {
      this.reached.add(ok ? "superseded load answers" : "superseded load fails");
    }
    const entries = this.store.entries();
    const error = this.store.error();
    await this.act(false, "an answer", () => request.answer(ok
      ? { handled: true, status: 200, body: request.body }
      : { handled: true, status: 500, body: { detail: `down ${load.n}` } }));
    if (!counts && (this.store.entries() !== entries
                    || this.store.error() !== error)) {
      this.problem(`stale: load ${load.n} changed what is shown`);
    }
    if (this.store.holdsDone() !== this.holdsDone) {
      this.problem(`holds: ${this.store.holdsDone()} after load ${load.n}`);
    }
  }

  ended(load: Load, ok: boolean): void {
    this.live = null;
    this.endedAt = Date.now();
    this.failed = !ok;
    this.landed ||= ok;
    if (ok) this.holdsDone = load.needsDone;
    this.untoldFailure = !ok;
    if (!ok) {
      this.reached.add(this.news ? "load fails with news told during it"
        : "load fails with no news");
    } else if (this.news) this.reached.add("load lands with news told during it");
    if (!ok && !this.landed && this.running) {
      if (!this.connected) this.reached.add("first load fails offline");
      else if (this.triedAgain) this.reached.add("first load fails again");
      else {
        this.reached.add("first load tried again");
        this.triedAgain = this.told = this.news = true;
      }
    }
    if (ok && new Set(load.requests.map((r) => r.readAt)).size > 1) {
      this.reached.add("the server changes between a load's two reads");
    }
  }

  // ---- this tab's writes --------------------------------------------------

  pageOf(uid: BlockUid): CanonicalTitle {
    return this.server.find((b) => b.uid === uid)?.page ?? PAGES[0];
  }

  opOf(draw: StoreOpDraw, from: readonly BlockUid[]): BlockOp {
    const id = this.nextId++;
    if (draw.t === "create") {
      const uid = uidOf(`tuid-new${id}`);
      return { op: "create", uid, page_title: PAGES[draw.page],
               parent_uid: null, order_idx: orderIdxOf(id),
               text: textOf(draw.mark, id) };
    }
    const uid = from[draw.pick % from.length];
    switch (draw.t) {
      case "text":
        return { op: "update_text", uid, text: textOf(draw.mark, id) };
      case "delete": return { op: "delete", uid };
      case "collapse": return { op: "set_collapsed", uid, collapsed: true };
      case "move":
        return { op: "move", uid, parent_uid: null, order_idx: orderIdxOf(id),
                 page_title: PAGES[draw.page] };
    }
  }

  async local(draws: readonly StoreOpDraw[], onePage: boolean): Promise<void> {
    const ops = draws.map((d) => this.opOf(d, this.pool));
    const uids = ops.flatMap((op) => op.op === "create_page" ? [] : [op.uid]);
    for (const uid of uids) {
      if (!this.pool.includes(uid)) this.pool.push(uid);
    }
    const settled = defer<WriteOutcome>();
    const delivered = defer<DeliveryOutcome>();
    const id = ticketIdOf(`w${this.nextId++}`);
    const batch: Batch = {
      id, ops, held: keptLocally(ops), stored: null, arrived: false,
      settled: settled.resolve, delivered: delivered.resolve,
    };
    this.queue.push(batch);
    this.unsettled.push(batch);
    if (batch.held) this.tell(false);
    const scope = onePage ? ["page", this.pageOf(uids[0])]
      : ["page", PAGES[0], PAGES[1]];
    await this.act(false, "a local batch", () => this.store.local({
      ops, ticket: { id, scope, settled: settled.promise,
                     delivered: delivered.promise } }));
  }

  async settle(batch: Batch, ok: boolean): Promise<void> {
    this.unsettled = this.unsettled.filter((b) => b !== batch);
    batch.stored = ok;
    if (ok && !this.connected && batch.held) {
      const news = reshapes(batch.ops);
      if (news) {
        this.reached.add(this.untoldFailure
          ? "delete or move stored after a failure"
          : "delete or move stored offline");
      }
      this.tell(news);
    }
    await this.act(false, "a stored batch", () => batch.settled(
      ok ? { status: "persisted", pending: 1 }
        : { status: "failed", error: new Error("disk full") }));
  }

  /** The oldest batch the server has not had. Local storage has reported on
   * it by the time the queue is done with it. */
  async next(): Promise<Batch | undefined> {
    const batch = this.queue.find((b) => !b.arrived);
    if (batch?.stored === null) await this.settle(batch, true);
    return batch;
  }

  async ack(): Promise<void> {
    const batch = this.queue.find((b) => b.arrived);
    if (batch === undefined) return;
    this.queue = this.queue.filter((b) => b !== batch);
    if (batch.held) this.tell(surelyNews(batch.ops));
    batch.held = false;
    await this.act(false, "a delivery",
                   () => batch.delivered({ status: "delivered" }));
  }

  async fail(error: Error): Promise<void> {
    const batch = await this.next();
    if (batch === undefined) return;
    this.queue = this.queue.filter((b) => b !== batch);
    const disposed = error instanceof QueueDisposedError;
    const entries = this.store.entries();
    const timers = vi.getTimerCount();
    if (disposed) {
      if (batch.held) this.reached.add("queue disposed with an edit");
      for (const op of batch.ops) {
        if (op.op !== "create_page") this.limbo.add(op.uid);
      }
    } else {
      if (batch.held) {
        this.reached.add("batch refused");
        this.tell(true);
      }
      batch.held = false;
    }
    await this.act(false, "a failed delivery",
                   () => batch.delivered({ status: "failed", error }));
    if (disposed && (this.store.entries() !== entries
                     || vi.getTimerCount() !== timers)) {
      this.problem("dispose: the list or the waiting reload changed");
    }
  }

  // ---- what the provider passes on ----------------------------------------

  remote(draws: readonly StoreOpDraw[]): void {
    const shared = this.server.map((b) => b.uid);
    const ops = draws.map((d) =>
      this.opOf(d, shared.length > 0 ? shared : this.pool));
    this.beforeRemote = this.server;
    this.receive(ops);
    for (const op of ops) {
      if (op.op === "create") this.pool.push(op.uid);
    }
    if (this.connected) this.untold.push(ops);
  }

  async tellRemote(): Promise<void> {
    const ops = this.untold.shift();
    if (ops === undefined) return;
    if (ops.some((op) => op.op !== "set_collapsed")) this.tell(surelyNews(ops));
    await this.act(false, "a remote batch",
                   () => this.store.remote(ops, Date.now()));
  }

  async outdated(): Promise<void> {
    this.tell(true);
    await this.act(false, "an unlisted change", () => this.store.outdated());
  }

  async reconnect(): Promise<void> {
    if (this.connected) return;
    this.connected = true;
    if (this.live !== null) this.reached.add("reconnect during a load");
    await this.outdated();
  }

  async toggle(): Promise<void> {
    if (this.stop === null) {
      this.running = true;
      await this.asks(() => { this.stop = this.store.start(); });
      return;
    }
    if (this.live !== null) this.reached.add("stopped during a load");
    if (vi.getTimerCount() > 0) this.reached.add("stopped before a reload");
    const stop = this.stop;
    await this.act(false, "stop", stop);
    this.stop = null;
    this.running = false;
  }

  async take(step: StoreStep): Promise<void> {
    switch (step.t) {
      case "local": return this.local(step.ops, step.onePage);
      case "remote": return this.remote(step.ops);
      case "tell": return this.tellRemote();
      case "settle":
        if (this.unsettled.length === 0) return;
        return this.settle(this.unsettled[step.pick % this.unsettled.length],
                           step.ok);
      case "arrive": {
        const batch = this.connected ? await this.next() : undefined;
        if (batch === undefined) return;
        this.receive(batch.ops);
        batch.arrived = true;
        return;
      }
      case "ack": return this.connected ? this.ack() : undefined;
      case "refuse":
        return this.connected ? this.fail(new Error("refused")) : undefined;
      case "dispose": return this.fail(new QueueDisposedError());
      case "other": {
        if (this.server.length === 0) return;
        const { uid } = this.server[step.pick % this.server.length];
        this.receive([{ op: "delete", uid }]);
        return this.connected ? this.outdated() : undefined;
      }
      case "resync":
        this.tell(true);
        return this.act(this.running, "a resync", () => this.store.resync());
      case "retry": return this.asks(() => this.store.ask());
      case "mount":
        // Each mounted view that needs finished todos holds a release.
        if (step.done) this.views.push(this.store.needDone());
        return this.asks(() => this.store.ask());
      case "unmount": {
        const release = this.views[step.pick];
        if (!release) return;
        this.views[step.pick] = null;
        return this.act(false, "a view going", release);
      }
      case "toggle": return this.toggle();
      case "drop":
        if (!this.connected) return;
        this.connected = false;
        this.replica = step.lag ? this.beforeRemote : this.server;
        // The server never repeats a batch it sent into a dead socket.
        this.untold = [];
        return;
      case "reconnect": return this.reconnect();
      case "read":
        if (this.requests.length === 0) return;
        return this.read(this.requests[step.pick % this.requests.length]);
      case "answer": {
        if (this.requests.length === 0) return;
        const first = this.requests[step.pick % this.requests.length];
        const others = this.requests.filter((r) =>
          step.whole && r !== first && r.load === first.load);
        for (const r of [first, ...others]) await this.answer(r, step.ok);
        return;
      }
      case "wait": return this.wait(step.ms);
    }
  }

  // ---- what holds after every step ----------------------------------------

  check(): void {
    this.checkLate();
    const live = this.live;
    if (live !== null
        && live.requests.some((r) => r.status === "done") !== live.needsDone) {
      this.problem(`done: load ${live.n} read them: ${!live.needsDone}, ` +
                   `needed: ${live.needsDone}`);
    }
    const shown = this.store.error();
    if ((shown !== null) !== this.failed) {
      this.problem(`error: ${shown ?? "none"} shown, the last load ` +
                   (this.failed ? "failed" : "did not fail"));
    }
    if (!this.running || !this.connected || this.live !== null || this.failed
        || this.untold.length > 0 || this.queue.length > 0
        || vi.getTimerCount() > 0) return;
    this.checkEqual();
  }

  checkEqual(): void {
    const known = (r: { uid: BlockUid }): boolean => !this.limbo.has(r.uid);
    const open = this.todos("open").filter(known);
    const all = [...open, ...this.todos("done").filter(known)];
    const entries = this.store.entries();
    const got = entries === null ? "nothing yet" : listed(entries.filter(known)
      .map((e) => ({ page: e.page_title, uid: e.uid, text: e.text })));
    if (this.needsDone()) this.reached.add("at rest with finished todos needed");
    else this.reached.add("at rest");
    if (got === listed(all)) return;
    // Finished todos may stay listed after the last view that needs them.
    if (!this.needsDone() && got === listed(open)) return;
    this.problem(`equal: ${got}\n  the server has ${listed(all)}` +
                 `\n  finished todos needed: ${this.needsDone()}`);
  }

  // ---- the end ------------------------------------------------------------

  /** Everything still on its way arrives and is told. */
  async deliverAll(): Promise<void> {
    if (!this.running) await this.toggle();
    await this.reconnect();
    while (this.untold.length > 0) await this.tellRemote();
    while (this.queue.length > 0) {
      await this.take({ t: "arrive" });
      await this.ack();
    }
    while (this.unsettled.length > 0) await this.settle(this.unsettled[0], true);
  }

  async answerAll(ok: boolean): Promise<void> {
    // A store that asks again at every answer would keep this going for ever.
    while (this.requests.length > 0 && this.problems.length === 0) {
      await this.answer(this.requests[0], ok);
    }
  }

  async finish(healthy: boolean): Promise<void> {
    const steps: (() => Promise<void>)[] = [
      () => this.deliverAll(),
      async () => {
        const before = this.loads;
        const most = this.landed || this.triedAgain ? 1 : 2;
        await this.answerAll(healthy);
        for (let i = 0; i < most; i++) {
          await this.wait(HOUR);
          await this.answerAll(healthy);
        }
        await this.wait(24 * HOUR);
        const n = this.loads - before;
        if (n > most || this.live !== null || vi.getTimerCount() > 0) {
          this.problem(`quiet: ${n} loads after the last event`);
        }
      },
      async () => {
        if (this.failed) await this.asks(() => this.store.ask());
        await this.answerAll(true);
        if (this.failed || this.live !== null) {
          this.problem("quiet: asked again, a healthy server's answer " +
                       "did not land");
        }
      },
      () => this.toggle(),
      async () => {
        await this.outdated();
        await this.wait(HOUR);
      },
    ];
    for (const step of steps) {
      await step();
      this.check();
      if (this.problems.length > 0) return;
    }
  }
}

/** Runs on the clock `fakeStoreClock` installs. */
export async function runStoreExample(
  example: StoreExample, make: MakeStore = REAL_STORE,
): Promise<StoreRunResult> {
  vi.clearAllTimers();
  const world = new StoreWorld(make);
  const at = (where: string): StoreRunResult => ({
    problems: world.problems.map((p) => `${p} (${where})`),
    reached: world.reached,
  });
  if (example.started) await world.toggle();
  if (!example.connected) await world.take({ t: "drop", lag: false });
  for (const [i, step] of example.steps.entries()) {
    await world.take(step);
    world.check();
    if (world.problems.length > 0) return at(`step ${i}`);
  }
  // The end reaches some paths in every example, so it is not tallied.
  const reached = new Set(world.reached);
  await world.finish(example.healthy);
  return { ...at("at the end"), reached };
}
