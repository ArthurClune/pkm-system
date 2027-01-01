// pattern: Imperative Shell
// Runs a page-read example against the real session, page loader and outline
// hook in jsdom. The server and the replica are exact: a read answers with
// the page as it was when it was asked, the replica's with every stored write
// on what it last pulled, which is all there is unless the pull hangs. After
// each step the page on screen is judged.
//
// As in the queue, a refusal stops delivery: of a write in memory until the
// outline repair has read the page again, of a stored one until the poison
// repair ends. The replica leaves it off a page once it is marked, and shows
// it until then. A pull meanwhile leaves its window to the repair, and brings
// nothing.
//
// The writes an earlier page load left are stored from the start, and nothing
// here knows of them until they are told of, which is when the replica can
// first answer: until then a page is read from the server, without them.
//
// Once the socket is known to be down nothing is sent, heard or pulled, and
// every read is the replica's as it is. A pull that hung because the network
// went ends then. The server may also be out of reach before that is known,
// and then the replica answers for it. The reads that are tried again after a
// while run on a clock of their own.
//
// Another device's batch arrives at any point after it is made, whether or
// not a view is there. The one order left out is a batch that arrives after
// an outline shows a read that has it, where it is applied twice.
import { act, cleanup, render } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { vi } from "vitest";
import { setOfflineGateway } from "../../api/offlineGateway";
import type { BlockOp } from "../../api/ops";
import type { BlockNode } from "../../api/payloads";
import { loadOutlineBlocks } from "../../outline/loadOutlineBlocks";
import { substituteMissingDaily } from "../../outline/missingPage";
import { acquireOutlineSession, captureActiveOutlineReads,
         forgetLeftoverWrites,
         isOutlineSessionActive, peekOutlineSession,
         repairActiveOutlineSessions, retryPutOffReads,
         trackActiveOutlineWrite, trackLeftoverWrite, type OutlineLoader,
         type OutlineSessionHandle } from "../../outline/outlineSessions";
import { resetHistory } from "../../outline/undoManager";
import { useOutline, type Outline } from "../../outline/useOutline";
import { useOutlinePageLoad } from "../../outline/useOutlinePageLoad";
import type { DeliveryOutcome, WriteOutcome,
              WriteTicket } from "../../sync/opQueue";
import { catchUpReplica } from "../../sync/replicaCatchUp";
import { SyncContext } from "../../sync/SyncProvider";
import { clientIdOf, confirmYes, defer, makeSync, pageIdOf,
         pagePayload, ticketIdOf } from "../../test-helpers";
import { PAGE_TITLE, type Command } from "./arbitraries";
import { alsoTouched, applyAll, asideOps, editOf, hasOrphan, pageOf,
         touchedBy, uidsOf, untouchedOf, type Link, type PageReadExample,
         type Step } from "./pageRead";

export interface PageReadRun { problems: string[]; labels: string[] }

/** What a teeth check breaks outside the modules it mocks. */
export interface PageReadSeam {
  /** The replica answers with these of the writes it holds. */
  replicaHolds(writes: readonly BlockOp[][]): readonly BlockOp[][];
  catchUp: typeof catchUpReplica;
  /** The replica gives no answer because of these. */
  turnsAway(refused: readonly { marked: boolean }[]): boolean;
  forget(): void;
  captures: typeof captureActiveOutlineReads;
  /** What the sync session calls as a poison repair starts and ends. */
  retry(): void;
  /** And as the socket's status changes. */
  statusTold(): void;
  /** Lets this many milliseconds pass. */
  pass(ms: number): void;
  /** What a pull brought before the network went is in the last word. */
  asksAgain: boolean;
  judgesTemplate: boolean;
  /** Runs as the outline is drawn with a page the view has read. */
  drawn(session: OutlineSessionHandle, page: BlockNode[]): void;
}
export const REAL_SEAM: PageReadSeam = {
  replicaHolds: (writes) => writes, catchUp: catchUpReplica,
  turnsAway: (refused) => refused.some(({ marked }) => !marked),
  forget: forgetLeftoverWrites, captures: captureActiveOutlineReads, retry: retryPutOffReads,
  statusTold: retryPutOffReads, pass: (ms) => { vi.advanceTimersByTime(ms); },
  asksAgain: true, judgesTemplate: true, drawn: () => undefined,
};

interface Write {
  ops: BlockOp[];
  state: "storing" | "stored" | "memory";
  refused: boolean;
  /** An earlier page load made it. */
  left: boolean;
  /** This tab knows of it. */
  told: boolean;
  settled: ReturnType<typeof defer<WriteOutcome>>;
  delivered: ReturnType<typeof defer<DeliveryOutcome>>;
}

/** Another device's, on its way here. */
interface Batch {
  ops: BlockOp[];
  shown: boolean;
  /** What of it this tab can tell to be about the page, as long as it keeps
   * account of the page: a batch that names neither the page nor a block shown
   * can still take off one that an earlier batch brought. */
  known: BlockOp[];
}

/** A read on its way, and the page as it should show it. */
interface Ask {
  source: "server" | "replica" | "journal";
  server: BlockNode[];
  /** The writes that waited when it was asked. */
  waiting: Write[];
  /** Those of them the replica held. */
  stored: ReadonlySet<Write>;
  /** How many writes there had been. */
  written: number;
  /** How many batches this tab had heard. */
  heard: number;
  /** And when the page was asked for, if this one repeats another whose answer
   * came offline and after the reconnect. */
  begun: number;
  /** The network as it was when it was asked. */
  link: Link;
  /** The other devices' batches it has. */
  has: Batch[];
  /** Those the replica lacked. */
  lacks: Batch[];
  /** The replica had not caught up in time. */
  behind: boolean;
  /** The replica gave it because no server could be asked. */
  offline: boolean;
  /** For a page that is this device's own, as far as the replica knows. */
  mine: boolean;
  /** A view asked, not the session for itself, which hears only of blocks. */
  byView: boolean;
  /** The repair that ran when it was asked. */
  repair: Repair | null;
  answer(): void;
}

const jsonOf = (body: unknown) => ({
  ok: true, status: 200, headers: new Headers(), json: async () => body,
});

/** The outline repair, since this tab last did something. Only other
 * devices' batches can have sent back an answer it counts. */
interface Repair {
  answers: number;
  /** Delivery waits for it, as for one that a refusal by the server starts. */
  holds: boolean;
}

const LEAVES_REPAIR = new Set<Step["kind"]>([
  "answer", "aside", "elsewhere", "hear", "link", "mark", "reach", "replica",
  "wait"]);
/** More than any wait before a read is tried again. */
const LONG_MS = 60_000;
/** How often in a row a page is read again at the least. */
const TRIES = 3;
/** One the view had put off until the write settled, one of the repair's own
 * that a batch overtook, and the next. */
const REPAIR_READS = 3;
const never = () => new Promise<void>(() => undefined);

const loader: OutlineLoader = (source, onBehind) =>
  loadOutlineBlocks(PAGE_TITLE, substituteMissingDaily, source, onBehind);

function OutlineView({ initial, outlineRef, seam }: {
  initial: BlockNode[]; outlineRef: { current: Outline | null };
  seam: PageReadSeam;
}) {
  const owner = useRef(Symbol("page-read"));
  const outline = outlineRef.current =
    useOutline(PAGE_TITLE, initial, confirmYes, owner.current);
  const { session } = outline;
  useEffect(() => {
    if (session) seam.drawn(session, initial);
  }, [session, initial, seam]);
  return null;
}

function PageViewStub({ outlineRef, refetchRef, seam }: {
  outlineRef: { current: Outline | null };
  seam: PageReadSeam;
  refetchRef: { current: () => void };
}) {
  const { payload, reload } =
    useOutlinePageLoad(PAGE_TITLE, substituteMissingDaily, () => {
      throw new Error("no page is renamed in this suite");
    });
  // React may render this again without its child.
  if (payload === null) outlineRef.current = null;
  refetchRef.current = reload;
  return payload &&
    <OutlineView initial={payload.blocks} outlineRef={outlineRef}
                 seam={seam} />;
}

let runs = 0;

class PageReads {
  readonly problems: string[] = [];
  readonly labels = new Set<string>();
  private readonly sync = makeSync();
  private readonly prefix = `r${runs++}`;
  private server: BlockNode[];
  private waiting: Write[] = [];
  /** Left by an earlier page load, and not told of. */
  private untold: { write: Write; ticket: WriteTicket }[] = [];
  /** Touched by the writes made since the page last agreed with the server
   * and had every batch. A delivered one may stand in another order here than
   * there, and a refused one stay on the page while a later one waits. */
  private touched: string[] = [];
  /** What other devices did since then, and to which page. */
  private others: { page: BlockNode[]; ops: BlockOp[] }[] = [];
  private written = 0;
  private asks: Ask[] = [];
  private ready = true;
  private lost = false;
  private batches = 0;
  private late: Batch[] = [];
  private link: Link = "works";
  private reached = true;
  /** It was not at some point. */
  private outages = false;
  /** The waits since the server went out of reach. */
  private waits = 0;
  private mine: boolean;
  /** The page on screen came from a replica that may lack what the server has,
   * or without a batch this tab has heard, and none has come since that is
   * neither. */
  private unsure = false;
  /** The replica's page without the writes on its rows. */
  private pulled: BlockNode[];
  /** The stored writes whose repair has not ended. */
  private refused: { ops: BlockOp[]; marked: boolean }[] = [];
  private anyRefused = false;
  private repair: Repair | null = null;
  /** One tick a step. A block is stamped with the time, so a write that
   * changes nothing else moves the revision only if time has passed. */
  private clock = 1;
  reads = 0;
  private lacks: Batch[] = [];
  private pulls: (() => void)[] = [];
  /** The page is on screen, and up to date as far as the view knows. */
  private live = false;
  /** Since this tab last had the page in full, it has heard a batch or a
   * refusal, or been shown less than before: what it knows may be more than
   * the replica does, and an empty page may load offline. */
  private inDoubt = false;
  private asking = false;
  /** An answer the socket's status changed on, offline or late, which is
   * dropped and asked for again. */
  private dropped: Ask | null = null;
  /** The same until it is asked for again, or cannot be. */
  private again: Ask | null = null;
  /** The page as this tab has kept it, on screen or not. Another device may
   * have taken more off. */
  private kept: BlockNode[] = [];
  /** How many batches this tab has heard. */
  private heard = 0;
  /** Those of this step, and the page on screen they came to. */
  private heardOn: { page: BlockNode[]; batches: BlockOp[][] } | null = null;
  /** The blocks this tab's writes have taken off the page, or another device's
   * while the page was on screen, or that a page read in full no longer had. */
  private readonly takenOff = new Set<string>();
  private view: { day: boolean; close(): void } | null = null;
  private readonly outlineRef: { current: Outline | null } = { current: null };
  private readonly refetchRef = { current: () => {} };

  /** `deaf`: batches for other pages never arrive. */
  constructor(private readonly example: PageReadExample,
              private readonly seam: PageReadSeam,
              private readonly deaf: boolean) {
    this.server = this.pulled = example.start;
    this.mine = example.mine;
    let page = example.start;
    for (const [i, command] of example.left.entries()) {
      for (const ops of editOf(page, command, `tuid-${this.prefix}l${i}-`)
        .batches) {
        const write = { ...this.writeOf(ops), state: "stored" as const,
                        left: true, told: false };
        write.settled.resolve({ status: "persisted", pending: 1 });
        this.waiting.push(write);
        this.touched.push(...touchedBy(ops, page));
        this.untold.push({ write, ticket: this.ticketOf(
          write, `left${this.untold.length}`, []) });
        page = this.takeOff(page, ops);
      }
    }
    setOfflineGateway({
      offline: () => this.link === "offline",
      handle: (_path, _init, opts) => this.askReplica(opts?.caughtUp ?? false),
    });
    vi.stubGlobal("fetch", async () => {
      if (this.outOfReach()) throw new TypeError("Failed to fetch");
      const blocks = this.server;
      await this.sent("server");
      return jsonOf(pagePayload(PAGE_TITLE, blocks));
    });
  }

  /** The page after a write of this device's. */
  private takeOff(page: BlockNode[], ops: BlockOp[]): BlockNode[] {
    const next = applyAll(page, [ops]);
    const stay = new Set(uidsOf(next));
    for (const uid of uidsOf(page)) if (!stay.has(uid)) this.takenOff.add(uid);
    return next;
  }

  private writeOf(ops: BlockOp[]): Write {
    return { ops, state: "storing", refused: false, left: false,
             told: true, settled: defer(), delivered: defer() };
  }

  private ticketOf(write: Write, id: string, scope: string[]): WriteTicket {
    return { id: ticketIdOf(`${this.prefix}-${id}`), scope,
             settled: write.settled.promise,
             delivered: write.delivered.promise };
  }

  private tell(): void {
    if (this.untold.length === 0) return;
    if (this.live) this.labels.add("a page on screen told of a write left");
    if (!this.live && this.asks.length > 0) {
      this.labels.add("a write left told of while the page is read");
    }
    const page = new Set<string>(uidsOf(this.kept));
    for (const { write, ticket } of this.untold.splice(0)) {
      write.told = true;
      if (write.ops.some((op) => op.op === "move" &&
          this.takenOff.has(op.uid) && !page.has(op.uid))) {
        this.labels.add("a write left told of after its line was deleted");
      }
      trackLeftoverWrite(ticket, write.ops);
    }
  }

  private lose(): void {
    if (this.lost || this.link === "offline" ||
        this.waiting.some(({ left, state }) =>
          !left && state !== "memory")) return;
    // Delivered before this tab hears of it: the first connect refetches.
    if (this.untold.some(({ write }) => !this.waiting.includes(write))) return;
    if (this.waiting.some(({ left, told }) => left && told)) {
      this.labels.add("the replica lost with a write left on it");
      if (this.asks.some(({ source, offline }) =>
        source === "journal" && offline)) {
        this.labels.add("the replica lost while a day is read from it");
      }
    }
    this.lost = true;
    this.untold = [];
    this.refused = [];
    for (const write of this.waiting) write.refused ||= write.left;
    this.anyRefused = true;
    this.waiting = this.waiting.filter(({ left }) => !left);
    this.seam.forget();
  }

  private canAnswer(): boolean {
    return !this.lost && this.ready && this.untold.length === 0;
  }

  /** Not if the replica cannot answer either, when no page can be read from
   * anywhere, nor before a refused batch is marked, which takes far less time
   * than a request to give up. */
  private outOfReach(): boolean {
    return !this.reached && this.canAnswer() &&
      this.refused.every(({ marked }) => marked);
  }

  private async askReplica(catchUp: boolean) {
    if (!this.canAnswer()) {
      this.labels.add("the replica cannot answer");
      this.again = null;
      return { handled: false as const };
    }
    const { link } = this;
    const pulled = () =>
      new Promise<void>((resolve) => { this.pulls.push(resolve); });
    const caughtUp = !catchUp ? {} : await this.seam.catchUp({
      start: async () => {
        if (link === "hangs") await pulled();
        if (link !== "works") return link !== "fails";
        if (this.refused.length > 0) return false;
        this.pull();
        return true;
      },
      pulled,
    }, () => this.seam.turnsAway(this.refused),
    link === "hangs" ? async () => undefined : never);
    if (caughtUp === null) {
      this.labels.add("a refused write that is not marked");
      this.again = null;
      return { handled: false as const };
    }
    if (this.refused.length > 0) {
      this.labels.add("a page read before the repair of a refused write ends");
    }
    const late = this.again?.behind && !this.seam.asksAgain;
    const blocks = applyAll(late ? this.again!.server : this.pulled, [
      ...this.refused.filter(({ marked }) => !marked).map(({ ops }) => ops),
      ...this.seam.replicaHolds(
        this.waiting.filter(({ state }) => state === "stored")
          .map(({ ops }) => ops))]);
    const own = this.mine ? { page: { id: pageIdOf(-1), title: PAGE_TITLE,
                                      created_at: 1, updated_at: 1 } } : {};
    await this.sent("replica", caughtUp.behindUntil !== undefined, !catchUp);
    return { handled: true as const, status: 200,
             body: pagePayload(PAGE_TITLE, blocks, own), ...caughtUp };
  }

  /** What the replica would show if it had every batch this tab knows of. For
   * an `ask`, the replica as it was asked: this tab is not told of a pull that
   * came since. So an offline page may lack what a pull brought if the socket
   * came up and went down again while the replica was asked. That is accepted,
   * since a replica answers in far less time than a reconnect waits. */
  private pageKnown(ask?: Ask): BlockNode[] {
    const lacks = new Set([...ask?.lacks ?? [], ...this.lacks]);
    return applyAll(ask?.server ?? this.pulled, [
      ...[...lacks].map(({ known }) => known),
      ...this.waiting.map(({ ops }) => ops),
    ]);
  }

  /** One that came off can come back when this tab's writes meet another
   * device's. */
  private knowsOfMore(shown: BlockNode[], ask?: Ask): boolean {
    const uids = new Set<string>(uidsOf(shown));
    return this.pageKnown(ask).some(
      ({ uid }) => !this.takenOff.has(uid) && !uids.has(uid));
  }

  private setLink(link: Link): void {
    const offline = this.link === "offline";
    // Offline with a replica that cannot answer, every page is an error.
    if (link === "offline" && !this.canAnswer()) return;
    // The mark needs no network, and is made long before a socket is given up.
    if (link === "offline") this.mark();
    this.link = link;
    if (offline === (link === "offline")) return;
    this.seam.statusTold();
    // The reconnect pulls, and every view refetches.
    if (offline) this.refetchRef.current();
  }

  private pull(): void {
    if (this.link === "offline") return;
    this.pulled = this.server;
    this.mine = false;
    this.lacks = [];
    this.refused = this.refused.filter(({ marked }) => !marked);
    if (this.refused.length > 0) return;
    for (const done of this.pulls.splice(0)) done();
    this.seam.retry();
  }

  private mark(): void {
    if (this.refused.every(({ marked }) => marked)) return;
    for (const write of this.refused) write.marked = true;
    this.seam.retry();
  }

  private sent(source: Ask["source"], behind = false,
               offline = false): Promise<void> {
    const answered = defer();
    this.reads++;
    const { again } = this;
    this.again = null;
    if (offline && again?.repair && this.waiting.some((write) =>
      write.state === "stored" && !again.stored.has(write))) {
      this.labels.add("a write stored before a repair is asked again offline");
    }
    this.asks.push({
      source, behind, offline, mine: this.mine,
      repair: again ? again.repair : this.repair,
      begun: again?.begun ?? this.heard, link: this.link,
      byView: this.asking,
      server: source === "replica" || offline ? this.pulled : this.server,
      waiting: [...this.waiting],
      stored: new Set(this.waiting.filter(({ state }) => state === "stored")),
      written: this.written, heard: this.heard,
      has: source === "replica" || offline
        ? this.late.filter((batch) => !this.lacks.includes(batch))
        : [...this.late],
      lacks: this.lacks,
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

  private keep(ask: Ask | null): void {
    const handle = peekOutlineSession(PAGE_TITLE);
    const kept = handle?.getSnapshot().blocks ?? [];
    handle?.release();
    if (ask?.offline || ask?.behind) {
      const uids = new Set(uidsOf(kept));
      this.inDoubt ||= uidsOf(this.kept).some((uid) => !uids.has(uid));
    }
    if (this.live && ask === null) {
      const stay = new Set(uidsOf(kept));
      for (const uid of uidsOf(this.kept)) {
        if (!stay.has(uid)) this.takenOff.add(uid);
      }
    }
    this.kept = kept;
  }

  /** Whether an empty page may be given its template, and whether it does say
   * so. This device's own page may, if nothing is known of it from others. No
   * more is asked of a journal day, which has no template, or of a repair. */
  private judgeTemplate(ask: Ask | null, adopted: boolean): void {
    const handle = peekOutlineSession(PAGE_TITLE);
    const may = handle?.mayTakeTemplate() ?? false;
    handle?.release();
    if (ask) {
      const inFull = !ask.offline && !ask.behind;
      const own = ask.offline && ask.mine;
      const more = this.knowsOfMore(this.outlineRef.current?.blocks ?? [],
                                    own ? ask : undefined);
      if (own) this.labels.add("a page made here shown offline");
      if (own && adopted && more) {
        this.labels.add("a page made here that another device wrote on");
      }
      // One that changes nothing on screen may be taken or not, so it can
      // end the doubt but not start it.
      const doubt = own ? more : !inFull;
      this.unsure = adopted ? doubt : this.unsure && doubt;
      if (adopted && !may && own && !this.inDoubt && !this.view?.day &&
          ask.byView) {
        this.problem("template", "a page made here is refused one");
      }
      // A repair cannot tell what a write left on the page moved here.
      const partial = ask.repair !== null && ask.waiting.some(({ left }) => left);
      if (adopted && !may && inFull && !partial && this.heard === ask.begun) {
        this.problem("template", "a page read in full is refused one");
      }
    }
    if (!this.unsure) return;
    this.labels.add("a page that may lack blocks on screen");
    if (may) this.problem("template", "the page may lack blocks");
  }

  private canEdit(): Outline | null {
    const outline = this.outlineRef.current;
    return outline?.ownsEditor ? outline : null;
  }

  private write(command: Command): void {
    const outline = this.canEdit();
    // A delete also takes what a write left put under the block, on screen or
    // not, and what this tab last had under it.
    let whole = applyAll(this.server, this.waiting.map(({ ops }) => ops));
    let { kept } = this;
    const page = outline?.blocks ?? whole;
    const { batches } = editOf(page, command,
                               `tuid-${this.prefix}w${this.written}-`);
    let now = page;
    for (const ops of batches) {
      const write = this.writeOf(ops);
      this.waiting.push(write);
      now = this.takeOff(now, ops);
      whole = this.takeOff(whole, ops);
      kept = this.takeOff(kept, ops);
      this.touched.push(...touchedBy(ops, page));
      const ticket = this.ticketOf(write, `${this.written++}`,
                                   ["page", PAGE_TITLE]);
      trackActiveOutlineWrite(ticket, ops);
      const session = peekOutlineSession(PAGE_TITLE);
      session?.applyLocal(ticket, ops);
      session?.release();
    }
  }

  private store(memory: boolean): void {
    const write = this.waiting.find(({ state }) => state === "storing");
    if (!write) return;
    write.state = memory || this.lost ? "memory" : "stored";
    write.settled.resolve(write.state === "memory"
      ? { status: "failed", error: new Error("full") }
      : { status: "persisted", pending: 1 });
  }

  private deny(): void {
    const write = this.waiting.find(({ state }) => state === "storing");
    if (!write || this.repair) return;
    this.waiting = this.waiting.filter((other) => other !== write);
    write.refused = true;
    const error = new Error("refused");
    write.settled.resolve({ status: "failed", error });
    write.delivered.resolve({ status: "failed", error });
    if (this.view && this.waiting.some(({ left, told }) => left && told)) {
      this.labels.add("a repair while a write left waits");
    }
    this.startRepair(false);
  }

  private startRepair(holds: boolean): void {
    this.repair = { answers: 0, holds };
    if (this.view) this.labels.add("a repair");
    repairActiveOutlineSessions(() => { this.repair = null; })
      .catch((error: unknown) => {
        this.repair = null;
        this.problem("repair", String(error));
      });
  }

  private land(refused: boolean, unmarked = false): void {
    if (this.link === "offline" ||
        this.waiting.length === 0 || this.waiting[0].state === "storing" ||
        this.repair?.holds || this.refused.length > 0) return;
    const [write] = this.waiting.splice(0, 1);
    write.refused = refused;
    if (refused && write.state === "stored") {
      this.refused.push({ ops: write.ops, marked: false });
    }
    this.anyRefused ||= refused;
    this.inDoubt ||= refused;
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
    if (!unmarked) this.mark();
    if (refused && write.state === "memory") this.startRepair(true);
  }

  /** An answer to the repair came, or not. */
  private judgeRepair(ask: Ask | null): void {
    if (!this.repair || !ask?.repair || ask.repair !== this.repair) return;
    if (ask === this.dropped) return;
    this.labels.add("a repair's answer sent back");
    if (++this.repair.answers >= REPAIR_READS) {
      this.problem("repair", "batches keep it from ending");
    }
  }

  private aside(): void {
    const batch = ++this.batches;
    if (this.deaf || this.link === "offline") return;
    if (this.asks.length > 0) {
      this.labels.add("another page changes while this one is read");
    }
    this.sync.emit({ client_id: clientIdOf("elsewhere"), ts: batch,
                     ops: asideOps(`${this.prefix}n${batch}`) });
  }

  private elsewhere(command: Command, at: number): void {
    const { batches } =
      editOf(this.server, command, `tuid-${this.prefix}e${at}-`);
    for (const ops of batches) {
      this.others.push({ page: this.server, ops });
      this.server = applyAll(this.server, [ops]);
    }
    const sent = batches.map(
      (ops) => ({ ops, shown: false, known: [] }));
    this.late.push(...sent);
    this.lacks.push(...sent);
  }

  /** Whether this tab can tell that the batch is about the page: a move names
   * only its block, which may be one that was never here. */
  private concernsPage(ops: BlockOp[]): boolean {
    const uids = new Set<string>(uidsOf(this.kept));
    return ops.some((op) => ("uid" in op && uids.has(op.uid)) ||
      ("page_title" in op && op.page_title === PAGE_TITLE));
  }

  /** The batches put on the page on screen. */
  private hear(): BlockOp[][] {
    if (this.link === "offline") return [];
    if (this.view && !this.live) {
      this.labels.add("a batch heard before the page is shown");
    }
    const sent: BlockOp[][] = [];
    for (const batch of this.late.splice(0)) {
      const { ops, shown } = batch;
      if (this.view !== null) {
        batch.known = this.concernsPage(ops) ? ops
          : ops.filter(({ op }) => op === "delete");
        this.inDoubt = true;
        this.heard++;
      }
      if (shown && this.live) continue;
      this.sync.emit({ client_id: clientIdOf("elsewhere"),
                       ts: ++this.batches, ops });
      sent.push(ops);
    }
    return this.live ? sent : [];
  }

  /** act() renders at its end, so once the read is in no outline has it. */
  private async hearBeforeMount(): Promise<void> {
    for (let i = 0; i < 100 && this.tree() !== "current"; i++) {
      await Promise.resolve();
    }
    if (this.tree() !== "current" || this.outlineRef.current) return;
    if (this.late.length > 0) {
      this.labels.add("a batch between a read and its outline");
    }
    this.hear();
  }

  /** As above, for the page on screen: the session has the answer, and the
   * outline still shows the page as it was. */
  private async hearBeforeDrawing(
    ask: Ask, before: BlockNode[],
  ): Promise<void> {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    const handle = peekOutlineSession(PAGE_TITLE);
    const read = handle?.getSnapshot().blocks ?? before;
    handle?.release();
    const outline = this.outlineRef.current;
    this.judge(ask, true, outline && { ...outline, blocks: read }, before);
    this.heardOn = { page: read, batches: this.hear() };
    if (read !== before && this.heardOn.batches.length > 0) {
      this.labels.add("a batch between a read and its drawing");
    }
  }

  private mount(node: React.ReactNode): () => void {
    const { unmount } = render(
      <SyncContext.Provider value={this.sync}>{node}</SyncContext.Provider>);
    return () => {
      unmount();
      this.outlineRef.current = null;
      this.refetchRef.current = () => {};
    };
  }

  private openPage(): void {
    this.view = { day: false, close: this.mount(
      <PageViewStub outlineRef={this.outlineRef} seam={this.seam}
                    refetchRef={this.refetchRef} />) };
  }

  /** As Journal.tsx opens a day. */
  private openDay(): void {
    const reads = this.seam.captures();
    const offline = this.link === "offline" || this.outOfReach();
    const blocks = offline ? this.pageHeld() : this.server;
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
    this.refetchRef.current = () => {
      if (open) void day?.requestAuthoritative().catch(() => undefined);
    };
    this.view = { day: true, close: () => {
      open = false;
      reads.release();
      unmount();
      day?.release();
    } };
    void this.sent("journal", false, offline).then(() => {
      if (!open) return;
      reads.receive(PAGE_TITLE, blocks, session, loader,
                    offline ? "offline" : false);
      const initial = session().getSnapshot().blocks;
      unmount = this.mount(
        <OutlineView initial={initial} outlineRef={this.outlineRef}
                     seam={this.seam} />);
      reads.release();
    });
  }

  private apply(step: Step, at: number): Ask | null {
    switch (step.kind) {
      case "write": this.write(step.command); break;
      case "store": this.store(step.memory); break;
      case "deny": this.deny(); break;
      case "tell": this.tell(); break;
      case "lose": this.lose(); break;
      case "land": this.land(step.refused, step.unmarked); break;
      case "mark": this.mark(); break;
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
      case "hear":
        this.heardOn = { page: this.outlineRef.current?.blocks ?? [],
                         batches: this.hear() };
        break;
      case "aside": this.aside(); break;
      case "refetch":
        if (this.view && !this.live) {
          this.labels.add("a refetch before the page is shown");
        }
        this.refetchRef.current();
        break;
      case "link": this.setLink(step.pull); break;
      case "pull": this.pull(); break;
      case "reach":
        this.reached = step.ok;
        this.outages ||= !step.ok;
        this.waits = 0;
        break;
      case "wait":
        this.waits++;
        this.seam.pass(LONG_MS);
        break;
      case "replica":
        if (this.link !== "offline") this.ready = step.ready;
        break;
      case "answer": {
        const ask = this.asks.shift() ?? null;
        if (ask?.behind) {
          // It was asked for while the socket was up, whatever came since.
          if (this.link === "offline") {
            this.labels.add("the network goes while a pull is waited for");
            this.dropped = this.again = ask;
          }
        } else if (ask?.link === "offline" && this.link !== "offline") {
          this.dropped = this.again = ask;
        }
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

  /** The writes a page shown from this read has to have on it, of those that
   * waited when it was asked. The server has none that wait. */
  private expected(ask: Ask): Write[] {
    return ask.source === "replica" ? ask.waiting
      : ask.waiting.filter(({ told }) => told);
  }

  /** What the answer held, and the writes to apply to it. Offline a repair's
   * read is the replica's too, with every write it holds: those from the first
   * that it lacks are applied again. No other read of the replica goes out
   * while it lacks one. */
  private parts(ask: Ask): [BlockNode[], Write[]] {
    const writes = this.expected(ask);
    const lacked = writes.findIndex((write) => !ask.stored.has(write));
    if (!ask.offline || lacked < 0) return [ask.server, writes];
    const held = writes.filter((write) => ask.stored.has(write));
    return [applyAll(ask.server, held.map(({ ops }) => ops)),
            writes.slice(lacked)];
  }

  private givenTo(ask: Ask): BlockNode[] {
    const [given, writes] = this.parts(ask);
    return applyAll(given, writes.map(({ ops }) => ops));
  }

  /** A read may change nothing that is on screen and still be the page. */
  private noteShown(ask: Ask, blocks: BlockNode[]): void {
    const read = applyAll(ask.server, this.expected(ask)
      .filter(({ refused }) => !refused).map(({ ops }) => ops));
    if (pageOf(read) !== pageOf(blocks)) return;
    // An older page than the last one shown lacks what that one had.
    for (const batch of this.late) batch.shown = false;
    for (const batch of ask.has) {
      batch.shown = true;
      batch.known = batch.ops;
    }
    if (ask.offline || ask.source === "replica") return;
    // The server took this tab's writes among those batches, in an order the
    // replica does not know: what it shows no more is gone.
    const uids = new Set<string>(uidsOf(blocks));
    for (const uid of uidsOf(this.pageKnown())) {
      if (!uids.has(uid)) this.takenOff.add(uid);
    }
  }

  /** The page a read has just put on the screen. */
  private judgeRead(ask: Ask | null, outline: Outline,
                    wasLive: boolean): void {
    if (ask === null) {
      this.problem("shown", "the page took a tree that no read gave it");
      return;
    }
    if (ask.behind) {
      this.labels.add("a page shown from a replica that is behind");
      // One on screen is judged by what was on it (judgeKept).
      if (outline.blocks.length === 0 && !wasLive) {
        this.problem("empty", "a replica that is behind had no blocks for it");
      }
    }
    if (!ask.offline && !ask.behind) this.inDoubt = this.heard > ask.heard;
    if (ask.offline) {
      this.labels.add("a page shown offline");
      if (outline.blocks.length === 0 && this.waiting.length > 0) {
        this.labels.add("an emptied page shown offline");
        if (this.knowsOfMore([], ask)) {
          this.problem("empty", "this tab knows of blocks on it");
        }
      }
    }
    const since = this.written - ask.written;
    const [given, waiting] = this.parts(ask);
    const writes = [
      ...waiting, ...since > 0 ? this.waiting.slice(-since) : [],
    ].filter(({ refused }) => !refused).map(({ ops }) => ops);
    const page = applyAll(given, writes);
    if (hasOrphan(given, writes)) {
      this.labels.add("a waiting line whose parent is gone");
    }
    if (this.expected(ask).length > 0) {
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

  /** The replica may lack what other devices did to the page on screen, so
   * its page takes that one's place only for a write an earlier page load
   * left, and takes no block away that such a write does not. */
  private judgeKept(ask: Ask, before: BlockNode[], after: BlockNode[]): void {
    const left = this.expected(ask).filter((write) => write.left);
    if (left.length === 0) {
      this.problem("kept", "the replica's page took its place");
      return;
    }
    this.labels.add("the replica's page shown for a write left");
    const stay = uidsOf(applyAll(before, left.map(({ ops }) => ops)));
    const was = new Set<string>(uidsOf(before));
    const shown = new Set<string>(uidsOf(after));
    for (const uid of stay) {
      if (was.has(uid) && !shown.has(uid)) {
        this.problem("kept", `the replica's page took ${uid} away`);
      }
    }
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
    if (this.written === 0 && this.others.length === 0 && !this.anyRefused) {
      if (this.waiting.length > 0) this.labels.add("only writes left wait");
      this.same("complete", page, outline.blocks);
    }
    const touched = this.others.reduce(
      (all, { page: was, ops }) => alsoTouched(all, was, ops),
      new Set(this.touched));
    const shown = new Set(untouchedOf(outline.blocks, new Set()));
    for (const block of untouchedOf(page, touched)) {
      if (!shown.has(block)) this.problem("complete", `${block} is missing`);
    }
    const real = new Set(untouchedOf(page, new Set()));
    for (const block of untouchedOf(outline.blocks, touched)) {
      if (!real.has(block)) this.problem("complete", `${block} is extra`);
    }
  }

  async step(step: Step, at: number): Promise<void> {
    const answered: { ask: Ask | null } = { ask: null };
    const { reads } = this;
    this.dropped = this.again = this.heardOn = null;
    const before = this.outlineRef.current?.blocks ?? [];
    const settle = async () => {
      await act(async () => {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      });
    };
    if (this.repair && !LEAVES_REPAIR.has(step.kind)) {
      this.repair = { ...this.repair, answers: 0 };
    }
    this.clock++;
    this.asking = step.kind === "open" || step.kind === "refetch";
    act(() => { answered.ask = this.apply(step, at); });
    const { ask } = answered;
    let judged = false;
    if (step.kind === "answer" && step.heard && ask !== null) {
      judged = this.live;
      await act(() => judged ? this.hearBeforeDrawing(ask, before)
        : this.hearBeforeMount());
    }
    await settle();
    if (step.kind === "wait" && this.reads > reads) {
      this.labels.add("a page read again after a wait");
    }
    if (judged) this.judge(null, false, this.outlineRef.current, before);
    else {
      this.judge(ask, step.kind === "answer", this.outlineRef.current, before);
    }
  }

  /** What a step has made of the page, whose outline showed `before`.
   * `answer`: the step let a read answer, and `ask` is the read, if one was
   * out. */
  private judge(ask: Ask | null, answer: boolean, outline: Outline | null,
                before: BlockNode[]): void {
    // A journal keeps account of what it hears before it has the day.
    if (!isOutlineSessionActive(PAGE_TITLE) && this.view === null) {
      for (const batch of this.lacks) batch.known = [];
      this.inDoubt = false;
    }
    this.judgeRepair(ask);
    const now = this.tree();
    const wasLive = this.live;
    const replaced = answer && outline?.blocks !== before;
    this.live = outline !== null && !outline.unread && now === "current";
    if (outline) {
      if (outline.ownsEditor && now !== "current") {
        this.problem("editable", `the page can be edited while ${now}`);
      }
      if (wasLive && !this.live) {
        this.problem("editable", `the page on screen became ${now}`);
      }
      if (wasLive && ask?.repair && !this.repair && ask.offline &&
          before.length > 0 && this.givenTo(ask).length === 0) {
        this.labels.add("a repair finds nothing of a page on screen");
      }
      if (this.live && ask !== null) this.noteShown(ask, outline.blocks);
      if (this.live && wasLive && (ask?.offline || ask?.behind)) {
        this.labels.add("the replica answers for a page on screen");
        // A repair needs one with no refused write on it, whatever it lacks.
        if (replaced && !ask.repair) {
          this.judgeKept(ask, before, outline.blocks);
        }
      }
      if (this.live && (!wasLive || replaced)) {
        this.judgeRead(ask, outline, wasLive);
      }
      if (this.live && wasLive && this.heardOn) {
        const { page, batches } = this.heardOn;
        this.same("heard", applyAll(page, batches), outline.blocks);
      }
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
    this.keep(ask);
    // A repair reads a page that no view shows, and this tab knows it then.
    if (!this.live && ask?.repair && !this.repair) {
      this.noteShown(ask, this.kept);
    }
    if (this.view && !this.live && ask?.offline &&
        this.waiting.length > 0 &&
        this.waiting.every(({ left, told }) => left && told) &&
        this.givenTo(ask).length === 0 && this.knowsOfMore([], ask)) {
      this.labels.add("a page loading, as a write left may have emptied it");
    }
    if (this.live && this.seam.judgesTemplate) {
      this.judgeTemplate(ask, !wasLive || replaced);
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
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const clock = vi.spyOn(Date, "now").mockImplementation(() => this.clock);
    try {
      for (const step of this.example.steps) {
        await this.step(step, at++);
        if (this.problems.length > 0) return this.result();
      }
      await this.step({ kind: "tell" }, at);
      while (this.waiting.some(({ state }) => state === "storing")) {
        await this.step({ kind: "store", memory: false }, at);
      }
      if (!this.view) await this.step({ kind: "open", day: false }, at);
      await this.step({ kind: "mark" }, at);
      await this.answerAll(at);
      // Nothing says that a server can be reached again but another try.
      if (!this.canEdit() && this.outages) {
        await this.step({ kind: "wait" }, at);
        await this.answerAll(at);
      }
      const inMemory = this.waiting.some(({ state }) => state === "memory");
      if (inMemory) this.labels.add("a write in memory only");
      const answers = this.ready && !this.lost && !inMemory &&
        !this.labels.has("the replica cannot answer");
      const offline = this.link === "offline";
      if (offline) this.labels.add("offline at the end");
      if (answers && !this.canEdit() && (this.pageHeld().length > 0 ||
          (offline && !this.inDoubt && this.kept.length === 0))) {
        this.problem("read", "every write is stored, and the page cannot "
          + `be edited (${this.tree()})`);
      }
      const shown = this.canEdit();
      // The page on screen keeps its place until it is read in full: without
      // what the replica alone has of other devices, with a refused write.
      if (offline && answers && shown &&
          this.server === this.example.start && !this.anyRefused) {
        if (this.waiting.length > 0) {
          this.labels.add("writes left on a page shown offline");
        }
        this.same("read", this.pageHeld(), shown.blocks);
      }
      const givenUp = !this.reached && this.waits >= TRIES;
      if (!this.reached) this.labels.add("the server out of reach at the end");
      await this.step({ kind: "reach", ok: true }, at);
      await this.step({ kind: "link", pull: "works" }, at);
      for (const kind of ["hear", "pull"] as const) await this.step({ kind }, at);
      await this.answerAll(at);
      // As the reconnect does once the socket is seen to be down as well.
      if (givenUp) await this.step({ kind: "refetch" }, at);
      await this.step({ kind: "wait" }, at);
      await this.answerAll(at);
      if (answers) this.judgeComplete();
      await this.landAll(at);
      const outline = this.canEdit();
      if (!outline) {
        this.problem("settled", `no write waits, and the page is ${
          this.tree()}`);
      } else this.same("settled", this.server, outline.blocks);
      return this.result();
    } finally {
      await this.close(at);
      // Every example has the same page, so a write that a mutant kept would
      // be on the next one's too.
      forgetLeftoverWrites();
      clock.mockRestore();
      vi.useRealTimers();
    }
  }

  private async landAll(at: number): Promise<void> {
    while (this.waiting.length > 0) {
      const before = this.waiting.length;
      await this.step({ kind: "store", memory: false }, at);
      await this.step({ kind: "land", refused: false }, at);
      if (this.waiting.length === before) {
        this.problem("repair", "it holds up delivery for good");
        return;
      }
    }
    await this.answerAll(at);
  }

  private async close(at: number): Promise<void> {
    const judged = this.problems.length;
    await this.step({ kind: "reach", ok: true }, at);
    await this.step({ kind: "link", pull: "works" }, at);
    await this.step({ kind: "tell" }, at);
    await this.step({ kind: "leave" }, at);
    await this.step({ kind: "mark" }, at);
    await this.step({ kind: "pull" }, at);
    await this.answerAll(at);
    await this.landAll(at);
    cleanup();
    setOfflineGateway(null);
    vi.unstubAllGlobals();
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

/** Run twice if other pages change: that must bring no read of this one. */
export async function runPageRead(example: PageReadExample,
                                  seam: PageReadSeam = REAL_SEAM,
): Promise<PageReadRun> {
  const run = async (deaf: boolean) => {
    const page = new PageReads(example, seam, deaf);
    return { ...await page.run(), reads: page.reads };
  };
  const { reads, ...found } = await run(false);
  if (found.problems.length > 0 ||
      !example.steps.some(({ kind }) => kind === "aside")) return found;
  const without = await run(true);
  if (without.reads !== reads) {
    found.problems.push(`aside: ${reads} reads, and ${without.reads} if no `
      + "other page changes");
  }
  return found;
}
