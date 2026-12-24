// pattern: Imperative Shell
// Runs a page-read example against the real session, page loader and outline
// hook in jsdom. The server and the replica are exact: a read answers with
// the page as it was when it was asked, the replica's with every stored write
// on what it last pulled, which is all there is unless the pull hangs. After
// each step the page on screen is judged.
//
// Another device's batch arrives at any point after it is made, whether or
// not a view is there. The one order left out is a batch that arrives after
// a read that has it is on screen, where it would be applied twice.
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { setOfflineGateway } from "../../api/client";
import type { BlockOp } from "../../api/ops";
import type { BlockNode } from "../../api/payloads";
import { loadOutlineBlocks } from "../../outline/loadOutlineBlocks";
import { substituteMissingDaily } from "../../outline/missingPage";
import { acquireOutlineSession, captureActiveOutlineReads,
         isOutlineSessionActive, peekOutlineSession, trackActiveOutlineWrite,
         type OutlineLoader,
         type OutlineSessionHandle } from "../../outline/outlineSessions";
import { resetHistory } from "../../outline/undoManager";
import { useOutline, type Outline } from "../../outline/useOutline";
import { useOutlinePageLoad } from "../../outline/useOutlinePageLoad";
import type { DeliveryOutcome, WriteOutcome,
              WriteTicket } from "../../sync/opQueue";
import { SyncContext } from "../../sync/SyncProvider";
import { clientIdOf, confirmYes, defer, makeSync, pagePayload,
         ticketIdOf } from "../../test-helpers";
import { PAGE_TITLE, type Command } from "./arbitraries";
import { alsoTouched, applyAll, editOf, pageOf, touchedBy, untouchedOf,
         type PageReadExample, type Step } from "./pageRead";

export interface PageReadRun { problems: string[]; labels: string[] }

/** What a teeth check breaks outside the modules it mocks. */
export interface PageReadSeam {
  /** The replica answers with these of the writes it holds. */
  replicaHolds(writes: readonly BlockOp[][]): readonly BlockOp[][];
}
export const REAL_SEAM: PageReadSeam = { replicaHolds: (writes) => writes };

interface Write {
  ops: BlockOp[];
  state: "storing" | "stored" | "memory";
  settled: ReturnType<typeof defer<WriteOutcome>>;
  delivered: ReturnType<typeof defer<DeliveryOutcome>>;
}

/** Another device's, on its way here. */
interface Batch { ops: BlockOp[]; shown: boolean }

/** A read on its way, and the page as it should show it. */
interface Ask {
  source: "server" | "replica" | "journal";
  server: BlockNode[];
  /** The writes that waited when it was asked. */
  waiting: Write[];
  /** How many writes there had been. */
  written: number;
  /** The other devices' batches it has. */
  has: Batch[];
  /** The replica had not caught up. */
  behind: boolean;
  answer(): void;
}

const loader: OutlineLoader = (source, onBehind) =>
  loadOutlineBlocks(PAGE_TITLE, substituteMissingDaily, source, onBehind);

function OutlineView({ initial, outlineRef }: {
  initial: BlockNode[]; outlineRef: { current: Outline | null };
}) {
  const owner = useRef(Symbol("page-read"));
  outlineRef.current =
    useOutline(PAGE_TITLE, initial, confirmYes, owner.current);
  return null;
}

function PageViewStub({ outlineRef }: {
  outlineRef: { current: Outline | null };
}) {
  const { payload } = useOutlinePageLoad(PAGE_TITLE, substituteMissingDaily);
  outlineRef.current = null;
  return payload &&
    <OutlineView initial={payload.blocks} outlineRef={outlineRef} />;
}

let runs = 0;

class PageReads {
  readonly problems: string[] = [];
  readonly labels = new Set<string>();
  private readonly sync = makeSync();
  private readonly prefix = `r${runs++}`;
  private server: BlockNode[];
  private waiting: Write[] = [];
  /** Touched by the writes made since the page last agreed with the server
   * and had every batch. A delivered one may stand in another order here than
   * there, and a refused one stay on the page while a later one waits. */
  private touched: string[] = [];
  /** What other devices did since then, and to which page. */
  private others: { page: BlockNode[]; ops: BlockOp[] }[] = [];
  private written = 0;
  private asks: Ask[] = [];
  private ready = true;
  private batches = 0;
  private late: Batch[] = [];
  private slow = false;
  /** The replica's page without the writes that wait. */
  private pulled: BlockNode[];
  private lacks: Batch[] = [];
  private pulls: (() => void)[] = [];
  /** The page is on screen, and up to date as far as the view knows. */
  private live = false;
  private view: { day: OutlineSessionHandle | null; close(): void } | null
    = null;
  private readonly outlineRef: { current: Outline | null } = { current: null };

  constructor(private readonly example: PageReadExample,
              private readonly seam: PageReadSeam) {
    this.server = this.pulled = example.start;
    setOfflineGateway({
      // Every request comes here; only replicaFetch passes `opts`.
      offline: () => true,
      handle: (_path, _init, opts) =>
        this.ask(opts === undefined ? "server" : "replica"),
    });
  }

  private async ask(source: "server" | "replica") {
    if (source === "replica" && !this.ready) {
      this.labels.add("the replica cannot answer");
      return { handled: false as const };
    }
    if (source === "server") {
      const blocks = this.server;
      await this.sent(source);
      return { handled: true as const, status: 200,
               body: pagePayload(PAGE_TITLE, blocks) };
    }
    const behind = this.slow;
    if (!behind) this.pull();
    const caughtUp = defer();
    if (behind) this.pulls.push(() => caughtUp.resolve());
    const blocks = applyAll(this.pulled, this.seam.replicaHolds(
      this.waiting.filter(({ state }) => state === "stored")
        .map(({ ops }) => ops)));
    await this.sent(source, behind);
    return { handled: true as const, status: 200,
             body: pagePayload(PAGE_TITLE, blocks),
             ...behind ? { behindUntil: caughtUp.promise } : {} };
  }

  private pull(): void {
    this.pulled = this.server;
    this.lacks = [];
    for (const done of this.pulls.splice(0)) done();
  }

  private sent(source: Ask["source"], behind = false): Promise<void> {
    const answered = defer();
    this.asks.push({
      source, behind, server: source === "replica" ? this.pulled : this.server,
      waiting: [...this.waiting], written: this.written,
      has: source === "replica"
        ? this.late.filter((batch) => !this.lacks.includes(batch))
        : [...this.late],
      answer: () => answered.resolve(),
    });
    return answered.promise;
  }

  private tree() {
    const handle = peekOutlineSession(PAGE_TITLE);
    const tree = handle?.getSnapshot().tree ?? "unread";
    handle?.release();
    return tree;
  }

  private canEdit(): Outline | null {
    const outline = this.outlineRef.current;
    return outline?.ownsEditor ? outline : null;
  }

  private write(command: Command): void {
    const outline = this.canEdit();
    const truth = applyAll(this.server, this.waiting.map(({ ops }) => ops));
    const page = outline?.blocks ?? truth;
    const { batches } = editOf(page, command,
                               `tuid-${this.prefix}w${this.written}-`);
    for (const ops of batches) {
      const write: Write = {
        ops, state: "storing", settled: defer(), delivered: defer(),
      };
      this.waiting.push(write);
      this.touched.push(...touchedBy(ops, page));
      const ticket: WriteTicket = {
        id: ticketIdOf(`${this.prefix}-${this.written++}`),
        scope: ["page", PAGE_TITLE],
        settled: write.settled.promise, delivered: write.delivered.promise,
      };
      trackActiveOutlineWrite(ticket, ops);
      const session = peekOutlineSession(PAGE_TITLE);
      session?.applyLocal(ticket, ops);
      session?.release();
    }
  }

  private store(memory: boolean): void {
    const write = this.waiting.find(({ state }) => state === "storing");
    if (!write) return;
    write.state = memory ? "memory" : "stored";
    write.settled.resolve(memory
      ? { status: "failed", error: new Error("full") }
      : { status: "persisted", pending: 1 });
  }

  private land(refused: boolean): void {
    if (this.waiting.length === 0 || this.waiting[0].state === "storing") return;
    const [write] = this.waiting.splice(0, 1);
    if (!refused) {
      this.server = applyAll(this.server, [write.ops]);
      // The replica keeps what it had stored of it.
      if (write.state === "stored") {
        this.pulled = applyAll(this.pulled, [write.ops]);
      }
    }
    write.delivered.resolve(refused
      ? { status: "failed", error: new Error("refused") }
      : { status: "delivered" });
  }

  private elsewhere(command: Command, at: number): void {
    const { batches } =
      editOf(this.server, command, `tuid-${this.prefix}e${at}-`);
    for (const ops of batches) {
      this.others.push({ page: this.server, ops });
      this.server = applyAll(this.server, [ops]);
    }
    const sent = batches.map((ops) => ({ ops, shown: false }));
    this.late.push(...sent);
    this.lacks.push(...sent);
  }

  private hear(): void {
    if (this.view && !this.live) {
      this.labels.add("a batch heard before the page is shown");
    }
    for (const { ops, shown } of this.late.splice(0)) {
      if (shown && this.live) continue;
      this.sync.emit({ client_id: clientIdOf("elsewhere"),
                       ts: ++this.batches, ops });
    }
  }

  private mount(node: React.ReactNode): () => void {
    const { unmount } = render(
      <SyncContext.Provider value={this.sync}>{node}</SyncContext.Provider>);
    return () => { unmount(); this.outlineRef.current = null; };
  }

  private openPage(): void {
    this.view = { day: null, close: this.mount(
      <PageViewStub outlineRef={this.outlineRef} />) };
  }

  /** As Journal.tsx opens a day. */
  private openDay(): void {
    const reads = captureActiveOutlineReads();
    const blocks = this.server;
    let open = true;
    let unmount = () => {};
    let day: OutlineSessionHandle | null = null;
    const session = (): OutlineSessionHandle => {
      if (day === null) {
        day = acquireOutlineSession(PAGE_TITLE, null);
        day.setAuthoritativeLoader("day", loader);
      }
      return day;
    };
    const unsubscribe = this.sync.subscribe((batch) => {
      day?.applyRemote(batch);
      if (open && day === null) reads.hear(batch);
    });
    this.view = { day: null, close: () => {
      open = false;
      unsubscribe();
      reads.release();
      unmount();
      day?.release();
    } };
    void this.sent("journal").then(() => {
      if (!open) return;
      reads.receive(PAGE_TITLE, blocks, session, loader);
      const initial = session().getSnapshot().blocks;
      unmount = this.mount(
        <OutlineView initial={initial} outlineRef={this.outlineRef} />);
      reads.release();
    });
  }

  private apply(step: Step, at: number): Ask | null {
    switch (step.kind) {
      case "write": this.write(step.command); break;
      case "store": this.store(step.memory); break;
      case "land": this.land(step.refused); break;
      case "elsewhere": this.elsewhere(step.command, at); break;
      case "open":
        if (this.view) break;
        if (this.tree() === "behind") {
          this.labels.add("opened again while a write waits");
        } else if (this.waiting.length > 0) {
          this.labels.add("first opened while a write waits");
        }
        if (step.day) this.openDay(); else this.openPage();
        break;
      case "leave":
        this.view?.close();
        this.view = null;
        break;
      case "hear": this.hear(); break;
      case "link": this.slow = step.slow; break;
      case "pull": this.pull(); break;
      case "replica": this.ready = step.ready; break;
      case "answer": {
        const ask = this.asks.shift() ?? null;
        ask?.answer();
        return ask;
      }
    }
    return null;
  }

  private problem(rule: string, text: string): void {
    this.problems.push(`${rule}: ${text}`);
  }

  private same(rule: string, want: BlockNode[], got: BlockNode[]): void {
    const [expected, shown] = [pageOf(want), pageOf(got)];
    if (expected !== shown) {
      this.problem(rule, `expected\n${expected}\ngot\n${shown}`);
    }
  }

  /** A read may change nothing that is on screen and still be the page. */
  private noteShown(ask: Ask, outline: Outline): void {
    const read = applyAll(ask.server, ask.waiting.map(({ ops }) => ops));
    if (pageOf(read) !== pageOf(outline.blocks)) return;
    for (const batch of ask.has) batch.shown = true;
  }

  /** The page a read has just put on the screen. */
  private judgeRead(ask: Ask | null, outline: Outline): void {
    if (ask === null) {
      this.problem("shown", "the page took a tree that no read gave it");
      return;
    }
    if (ask.behind) {
      this.labels.add("a page shown from a replica that is behind");
      if (outline.blocks.length === 0) {
        this.problem("empty", "a replica that is behind had no blocks for it");
      }
    }
    const since = this.written - ask.written;
    const writes = [
      ...ask.waiting, ...since > 0 ? this.waiting.slice(-since) : [],
    ].map(({ ops }) => ops);
    const page = applyAll(ask.server, writes);
    if (ask.waiting.length > 0) {
      this.labels.add("a read shown with a write waiting");
      if (ask.server !== this.example.start) {
        this.labels.add("a read shown with a write waiting, changed elsewhere");
      }
    }
    this.same("shown", page, outline.blocks);
    const edit = editOf(outline.blocks, this.example.edit,
                        `tuid-${this.prefix}x`);
    if (edit.batches.length > 0) this.labels.add("one more edit");
    this.same("edit", edit.end, applyAll(page, edit.batches));
  }

  private askedBeforeEdit(ask: Ask): boolean {
    return ask.written < this.written;
  }

  /** What the replica has of the page. */
  private pageHeld(): BlockNode[] {
    return applyAll(this.pulled, this.waiting.map(({ ops }) => ops));
  }

  /** Everything has arrived, though the writes still wait. */
  private judgeComplete(): void {
    const outline = this.canEdit();
    if (!outline) {
      this.problem("complete", `the page is ${this.tree()}`);
      return;
    }
    if (this.waiting.length > 0) this.labels.add("complete while a write waits");
    const page = applyAll(this.server, this.waiting.map(({ ops }) => ops));
    const touched = this.others.reduce(
      (all, { page: was, ops }) => alsoTouched(all, was, ops),
      new Set(this.touched));
    const shown = new Set(untouchedOf(outline.blocks, new Set()));
    for (const block of untouchedOf(page, touched)) {
      if (!shown.has(block)) this.problem("complete", `${block} is missing`);
    }
  }

  async step(step: Step, at: number): Promise<void> {
    let ask: Ask | null = null;
    const before = this.outlineRef.current?.blocks;
    const settle = async () => {
      await act(async () => {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      });
    };
    act(() => { ask = this.apply(step, at); });
    await settle();
    const outline = this.outlineRef.current;
    const now = this.tree();
    const wasLive = this.live;
    const replaced = step.kind === "answer" && outline?.blocks !== before;
    this.live = outline !== null && !outline.unread && now === "current";
    if (outline) {
      if (outline.ownsEditor && now !== "current") {
        this.problem("editable", `the page can be edited while ${now}`);
      }
      if (this.live && ask !== null) this.noteShown(ask, outline);
      if (this.live && (!wasLive || replaced)) this.judgeRead(ask, outline);
      if (wasLive && ask !== null && this.askedBeforeEdit(ask)) {
        this.labels.add("an answer that comes after a later edit");
      }
      if (this.live && wasLive && replaced) {
        this.labels.add("the page on screen read again");
      }
      if (now === "behind") this.labels.add("old blocks shown, read-only");
      if (this.live && this.waiting.length === 0 &&
          this.late.every(({ shown }) => shown) &&
          pageOf(outline.blocks) === pageOf(this.server)) {
        this.touched = [];
        this.others = [];
      }
    }
  }

  private async answerAll(at: number): Promise<void> {
    for (let i = 0; this.asks.length > 0; i++) {
      if (i > 50) {
        this.problem("ends", "the page is read again and again");
        return;
      }
      await this.step({ kind: "answer" }, at);
    }
  }

  async run(): Promise<PageReadRun> {
    let at = 0;
    try {
      for (const step of this.example.steps) {
        await this.step(step, at++);
        if (this.problems.length > 0) return this.result();
      }
      while (this.waiting.some(({ state }) => state === "storing")) {
        await this.step({ kind: "store", memory: false }, at);
      }
      if (!this.view) await this.step({ kind: "open", day: false }, at);
      await this.answerAll(at);
      const inMemory = this.waiting.some(({ state }) => state === "memory");
      if (inMemory) this.labels.add("a write in memory only");
      const answers = this.ready && !inMemory &&
        !this.labels.has("the replica cannot answer");
      if (answers && !this.canEdit() && this.pageHeld().length > 0) {
        this.problem("read", "every write is stored, and the page cannot "
          + `be edited (${this.tree()})`);
      }
      this.slow = false;
      for (const kind of ["hear", "pull"] as const) await this.step({ kind }, at);
      await this.answerAll(at);
      if (answers) this.judgeComplete();
      while (this.waiting.length > 0) {
        await this.step({ kind: "land", refused: false }, at);
      }
      await this.answerAll(at);
      const outline = this.canEdit();
      if (!outline) {
        this.problem("settled", `no write waits, and the page is ${
          this.tree()}`);
      } else this.same("settled", this.server, outline.blocks);
      return this.result();
    } finally {
      await this.close(at);
    }
  }

  private async close(at: number): Promise<void> {
    const judged = this.problems.length;
    await this.step({ kind: "leave" }, at);
    while (this.waiting.length > 0) {
      await this.step({ kind: "store", memory: false }, at);
      await this.step({ kind: "land", refused: false }, at);
    }
    await this.answerAll(at);
    cleanup();
    setOfflineGateway(null);
    resetHistory();
    // What a stopped example leaves behind is not what it found.
    this.problems.length = Math.max(judged, 0);
    if (isOutlineSessionActive(PAGE_TITLE)) {
      this.problem("closed", "the session outlives its views and writes");
    }
  }

  private result(): PageReadRun {
    return { problems: this.problems, labels: [...this.labels] };
  }
}

export function runPageRead(example: PageReadExample,
                            seam: PageReadSeam = REAL_SEAM,
): Promise<PageReadRun> {
  return new PageReads(example, seam).run();
}
