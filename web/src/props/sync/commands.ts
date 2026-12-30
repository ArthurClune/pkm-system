// pattern: Imperative Shell
// The sync property's commands, one class per drawn command (an Offline carries
// its own return), each acting on the real clients and server through the
// harness.
//
// Every command's run ends the same way (SyncCommand.run): a client whose
// Offline drew a return and whose countdown this command finished comes back
// online, the cursor and mode watches look at every client, and the model's
// armedWriteFails is brought up to date from the clients, since only they
// know when a lane has drained.
// Preconditions read the model only, and every rejection is counted (see
// countSkipsWith). The model is never less cautious than the clients, so
// BadBatch asserts in run that the real client agrees with it: a drift
// between the two fails the example instead of passing unnoticed.
//
// fc.commands draws the commands before the run, so their arguments name
// clients and op drafts; an Edit resolves its drafts against the model when
// it runs. Every run appends a resolved line to the world's transcript, which
// a failing example prints.
import * as fc from "fast-check";
import type { BlockOp } from "../../api/ops";
import { ApiError } from "../../api/client";
import { BAD_UID, editDrafts, FIXTURE_PAGE, PAGE_TITLES, pageTitle, resolveOps, showDraft,
         showOp, targetPool, type OpDraft } from "./arbitraries";
import { repairRunning } from "./bannerModel";
import type { ConnectLanding, HarnessClient } from "./harnessClient";
import type { Transport } from "./transport";
import { countDown, FALL_BACK, midnightCrossing, type MidnightDay, type OfflineBack,
         SPRING_FORWARD, type SyncModel } from "./model";
import type { BannerWatch, CursorWatch, ModeWatch } from "./oracle";
import { ExampleCancelled } from "./cancel";
import type { ServerControl } from "./serverControl";
import { uidOf, orderIdxOf, seqOf } from "../../test-helpers";

/** What a command reads and drives of a client. A HarnessClient is one; a
 * test stub fills in the whole surface rather than asserting it. */
export type ClientPort = Pick<HarnessClient,
  "name" | "writeFailArmed" | "unsentInMemory" | "online" | "offline" | "edit" | "pull"
  | "nudge" | "failNextWrite" | "leftOnDevice" | "loseNextReply" | "lostReplyArmed" | "reload"
  | "connectLanded" | "leftoversTold" | "cursor" | "killWorker" | "workerDead"
  | "canEdit" | "mode"
  | "appliedVersion" | "hasStarted" | "lastPullJoin" | "problem" | "lifeEvents"
  | "heldForPoison" | "failNextMark" | "unmatchNextMark" | "discard"
  | "dieAtDiscovery" | "putBackFailures" | "clearWriteFail">
  & { readonly transport: Pick<Transport, "arm" | "fetchJson" | "pacing"> };

export interface World<C extends ClientPort = ClientPort> {
  server: ServerControl;
  clients: Map<string, C>;
  watch: Pick<CursorWatch, "observe">;
  modes: Pick<ModeWatch, "observe" | "afterPull" | "afterEdit">;
  banners: Pick<BannerWatch, "observe" | "seen">;
  /** One resolved line per command run, for the failure report. */
  transcript: string[];
  /** Counts what ran, by name (see tally). */
  count(key: string): void;
  /** True once the example is over or abandoned: no command may run. */
  cancelled(): boolean;
}

export type FaultKind = "dropAck" | "duplicate" | "lostPull" | "writeFails" | "lostReply"
  | "snapshot5xx" | "slowSnapshot" | "stalledSnapshot";
/** How a BadBatch's rejection is marked: as usual, by a mark that fails
 * (not session-fatal), or by a round that finds its row already gone. */
export type MarkOutcome = "ok" | "fails" | "unmatched";
export type NudgeKind = "latest" | "stale" | "duplicate" | "ahead";

/** How far past the journal an "ahead" nudge points. */
const AHEAD_BY = 5;

const clientOf = (w: World, name: string): ClientPort => {
  const c = w.clients.get(name);
  if (!c) throw new Error(`no client ${name}`);
  return c;
};

let noteSkip: (key: string) => void = () => undefined;

/** Where check() rejections are counted, as `<kind> skipped: <reason>`.
 * fc.asyncModelRun hands check the model alone, so the count goes here. */
export function countSkipsWith(count: (key: string) => void): void {
  noteSkip = count;
}

const NOT_STARTED = "client not in this example";
const LANE_BUSY = "write failure armed or lane unsent";
const WORKER_DEAD = "worker dead";

/** Why `client` cannot take a command that needs it, or null. The property
 * draws only the clients it starts (commandsFor), so this catches a fixed
 * scenario naming a client it did not start. */
const notStarted = (m: Readonly<SyncModel>, client: string): string | null =>
  m.clients.includes(client) ? null : NOT_STARTED;

/** Throws when the real client has a lane or an armed write failure that the
 * model says it has not. */
const assertNoLane = (cmd: SyncCommand, c: ClientPort): void => {
  if (c.writeFailArmed() || c.unsentInMemory() > 0) {
    throw new Error(`model drift: ${cmd.toString()} passed its check, but the client` +
      ` has write failure armed ${c.writeFailArmed()}, lane ${c.unsentInMemory()}`);
  }
};

export abstract class SyncCommand implements fc.AsyncCommand<SyncModel, World> {
  /** The tally's name for this command: its kind, without the client. */
  protected abstract readonly kindName: string;
  /** Why this command cannot run on `m`, or null when it can. */
  protected abstract blocked(m: Readonly<SyncModel>): string | null;
  abstract toString(): string;

  check(m: Readonly<SyncModel>): boolean {
    const why = this.blocked(m);
    if (why !== null) noteSkip(`${this.kindName} skipped: ${why}`);
    return why === null;
  }
  /** What the command does; returns its transcript line. */
  protected abstract act(m: SyncModel, w: World): Promise<string>;

  async run(m: SyncModel, w: World): Promise<void> {
    // An abandoned example's command loop may still be going: it must not
    // act on clients or a server the next example now owns.
    if (w.cancelled()) {
      throw new ExampleCancelled(`${this.toString()} refused: the example was cancelled`);
    }
    // Counted before act, so the Offline that starts a countdown is not one
    // of its commands; a skipped command never gets here and does not count.
    const { backAfter, due } = countDown(m.backAfter);
    m.backAfter = backAfter;
    w.transcript.push(await this.act(m, w));
    for (const { client, after } of due) {
      await clientOf(w, client).online();
      m.online[client] = true;
      w.transcript.push(`Online(${client}) (after ${after} command${after === 1 ? "" : "s"})`);
      w.count(`Online after ${after}`);
    }
    w.watch.observe([...w.clients.values()]);
    w.modes.observe([...w.clients.values()]);
    w.banners.observe([...w.clients.values()]);
    for (const [name, c] of w.clients) {
      // writeFails and lostReply stay armed until their enqueue has come
      // and the lane it pushed the ops into has drained.
      m.armedWriteFails[name] = c.writeFailArmed() || c.lostReplyArmed() ||
        c.unsentInMemory() > 0;
    }
  }
}

export class Edit extends SyncCommand {
  protected readonly kindName = "Edit";
  constructor(readonly client: string, readonly drafts: readonly OpDraft[]) { super(); }

  protected blocked(m: Readonly<SyncModel>): string | null {
    return notStarted(m, this.client);
  }

  protected async act(m: SyncModel, w: World): Promise<string> {
    const c = clientOf(w, this.client);
    // The editor is read-only here, as the session's status and mode make it.
    if (!c.canEdit()) {
      w.count(`Edit refused: read-only, mode ${c.mode()}`);
      return `${this.toString()}: refused, read-only in mode ${c.mode()}`;
    }
    const { ops, used } = resolveOps(this.drafts, targetPool(m),
                                     m.freshUids[this.client] ?? []);
    m.freshUids[this.client] = (m.freshUids[this.client] ?? []).slice(used.length);
    m.createdUids.push(...used);
    w.count("Edit");
    for (const op of ops) {
      w.count(`Edit op ${op.op}`);
      // Where a title places the op: a top-level create's page, and whether
      // a top-level move names one.
      if (op.op === "create" && op.parent_uid === null) {
        w.count(`Edit op create top of ${op.page_title}`);
      } else if (op.op === "move" && op.parent_uid === null) {
        w.count(op.page_title ? `Edit op move top of ${op.page_title}` : "Edit op move top untitled");
      }
    }
    const dead = c.workerDead();
    if (dead) w.count("Edit with a dead worker");
    if (c.transport.pacing()) w.count("Edit while a snapshot is paced");
    const id = await c.edit(ops);
    if (dead) w.modes.afterEdit(c);
    m.good.get(this.client)?.push(id);
    return `Edit(${this.client}) ${id}: ${ops.map(showOp).join("; ")}`;
  }

  toString(): string {
    return `Edit(${this.client}, [${this.drafts.map(showDraft).join("; ")}])`;
  }
}

/** A create of a uid live in every replica and on the server: the replica
 * keeps it as a replay, the server rejects it with a 400. Only on the
 * durable path: no armed write failure, nothing unsent in memory, and a live
 * worker. A mark outcome other than "ok" arms the client's next mark, which
 * is this batch's unless another rejection is still being marked. */
export class BadBatch extends SyncCommand {
  protected readonly kindName = "BadBatch";
  constructor(readonly client: string, readonly mark: MarkOutcome = "ok") { super(); }

  protected blocked(m: Readonly<SyncModel>): string | null {
    return notStarted(m, this.client) ??
      (m.armedWriteFails[this.client] ? LANE_BUSY : null) ??
      (m.dead[this.client] ? WORKER_DEAD : null);
  }

  protected async act(m: SyncModel, w: World): Promise<string> {
    const c = clientOf(w, this.client);
    assertNoLane(this, c);
    const ops: BlockOp[] = [{
      op: "create", uid: uidOf(BAD_UID), page_title: FIXTURE_PAGE,
      parent_uid: null, order_idx: orderIdxOf(60), text: "a create of a live uid",
    }];
    w.count("BadBatch");
    if (this.mark === "fails") c.failNextMark();
    if (this.mark === "unmatched") c.unmatchNextMark();
    if (this.mark !== "ok") w.count(`BadBatch, mark ${this.mark}`);
    const id = await c.edit(ops);
    m.bad.add(id);
    return `${this.toString()} ${id}`;
  }

  toString(): string {
    return this.mark === "ok" ? `BadBatch(${this.client})`
      : `BadBatch(${this.client}, mark ${this.mark})`;
  }
}

/** The socket going down, and when it comes back: once `back` more
 * commands have run (SyncCommand.run brings it up), or not before quiesce.
 * There is no Online command: drawn on its own it mostly met a client
 * already online and was skipped, so most offline periods lasted until
 * quiesce and short blips went unexplored. */
export class Offline extends SyncCommand {
  protected readonly kindName = "Offline";
  constructor(readonly client: string, readonly back: OfflineBack = "quiesce") { super(); }

  protected blocked(m: Readonly<SyncModel>): string | null {
    return notStarted(m, this.client) ?? (m.online[this.client] ? null : "already offline");
  }

  protected act(m: SyncModel, w: World): Promise<string> {
    clientOf(w, this.client).offline();
    m.online[this.client] = false;
    m.backAfter[this.client] = this.back === "quiesce" ? null
      : { after: this.back, left: this.back };
    w.count("Offline");
    return Promise.resolve(this.toString());
  }

  toString(): string {
    return this.back === "quiesce" ? `Offline(${this.client})`
      : `Offline(${this.client}, back after ${this.back})`;
  }
}

export class Fault extends SyncCommand {
  constructor(readonly client: string, readonly kind: FaultKind) { super(); }

  protected get kindName(): string { return `Fault ${this.kind}`; }

  protected blocked(m: Readonly<SyncModel>): string | null {
    const local = this.kind === "writeFails" || this.kind === "lostReply";
    return notStarted(m, this.client) ??
      (this.kind === "writeFails" && m.armedWriteFails[this.client] ? LANE_BUSY : null) ??
      // a dead worker's enqueue never reaches the database to fail there
      (local && m.dead[this.client] ? WORKER_DEAD : null);
  }

  protected act(m: SyncModel, w: World): Promise<string> {
    const c = clientOf(w, this.client);
    if (this.kind === "writeFails") {
      c.failNextWrite();
      m.armedWriteFails[this.client] = true;
    } else if (this.kind === "lostReply") {
      // Allowed with a lane entry waiting: the durable row this leaves
      // must still go out behind it.
      c.loseNextReply();
      m.armedWriteFails[this.client] = true;
    } else {
      c.transport.arm(this.kind);
    }
    w.count(`Fault ${this.kind}`);
    return Promise.resolve(this.toString());
  }

  toString(): string { return `Fault(${this.client}, ${this.kind})`; }
}

export class Pull extends SyncCommand {
  constructor(readonly client: string) { super(); }

  protected readonly kindName = "Pull";

  /** A pull needs the network; offline, the socket that prompts one is down. */
  protected blocked(m: Readonly<SyncModel>): string | null {
    return notStarted(m, this.client) ?? (m.online[this.client] ? null : "offline");
  }

  protected async act(m: SyncModel, w: World): Promise<string> {
    const c = clientOf(w, this.client);
    w.count("Pull");
    await c.pull();
    w.count(`Pull ${c.lastPullJoin()}`);
    if (m.dead[this.client]) {
      w.count(c.hasStarted() ? "Pull with a dead worker" : "Pull with a dead worker, never started");
      w.modes.afterPull(c);
      return `Pull(${this.client}) worker dead, mode ${c.mode()}`;
    }
    return `Pull(${this.client}) cursor ${c.cursor()}`;
  }

  toString(): string { return `Pull(${this.client})`; }
}

/** A websocket seq frame, not awaited, so its pull overlaps whatever runs
 * next. Frames arrive only while the socket is up. */
export class Nudge extends SyncCommand {
  constructor(readonly client: string, readonly kind: NudgeKind) { super(); }

  protected get kindName(): string { return `Nudge ${this.kind}`; }

  protected blocked(m: Readonly<SyncModel>): string | null {
    return notStarted(m, this.client) ?? (m.online[this.client] ? null : "offline");
  }

  protected async act(_m: SyncModel, w: World): Promise<string> {
    const c = clientOf(w, this.client);
    const cursor = c.cursor();
    let seq: number;
    switch (this.kind) {
      case "latest": seq = await w.server.latestSeq(); break;
      case "stale": seq = Math.max(0, cursor - 1); break;
      case "duplicate": seq = cursor; break;
      case "ahead": seq = (await w.server.latestSeq()) + AHEAD_BY; break;
    }
    c.nudge(seqOf(seq));
    w.count(`Nudge ${this.kind}`);
    return `Nudge(${this.client}, ${this.kind}) seq ${seq}, cursor ${cursor}`;
  }

  toString(): string { return `Nudge(${this.client}, ${this.kind})`; }
}

/** The banner's "Discard rejected change". It acts only on a failed mark's
 * banner; on any other it does nothing, as the button is not there. */
export class Discard extends SyncCommand {
  protected readonly kindName = "Discard";
  constructor(readonly client: string) { super(); }

  protected blocked(m: Readonly<SyncModel>): string | null {
    return notStarted(m, this.client);
  }

  protected async act(_m: SyncModel, w: World): Promise<string> {
    const c = clientOf(w, this.client);
    const problem = c.problem();
    if (problem?.kind !== "rejected-batch" || problem.repair !== "mark-failed") {
      w.count("Discard: no failed mark shown");
      return `${this.toString()}: no failed mark shown`;
    }
    const during = repairRunning(c.lifeEvents()) ? " during a repair" : "";
    w.count(`Discard of a failed mark${during}${c.workerDead() ? ", worker dead" : ""}`);
    await c.discard();
    return `${this.toString()}${during}`;
  }

  toString(): string { return `Discard(${this.client})`; }
}

/** A page reload. The next life's startup puts back what was only in the
 * in-memory lane, from its copy on the device; a write failure still armed
 * can fail that, which leaves the copy for a later one. An online client's new
 * life connects `connectAt` ticks into its startup, or once the startup has
 * finished when that is absent (HarnessClient.reload). With `dies`, the new
 * life's worker dies as its startup asks what is poisoned. With
 * `putBackFails`, the first INSERT of what the new life puts back throws. */
export class Reload extends SyncCommand {
  protected readonly kindName = "Reload";
  constructor(readonly client: string, readonly connectAt?: number,
              readonly dies = false, readonly putBackFails = false) { super(); }

  protected blocked(m: Readonly<SyncModel>): string | null {
    return notStarted(m, this.client);
  }

  protected async act(m: SyncModel, w: World): Promise<string> {
    const c = clientOf(w, this.client);
    w.count(m.dead[this.client] ? "Reload of a dead worker" : "Reload");
    const [lane, left] = [c.unsentInMemory(), c.leftOnDevice()];
    if (lane > 0) w.count("Reload with a lane to put back");
    if (left > 0) w.count("Reload after a put-back that left its text");
    if (this.dies) c.dieAtDiscovery(true);
    const fails = this.putBackFails && lane + left > 0 && !c.writeFailArmed();
    const failures = c.putBackFailures();
    if (fails) c.failNextWrite();
    await c.reload(this.connectAt);
    if (fails) c.clearWriteFail();
    if (c.putBackFailures() > failures) w.count("Reload, its put-back fails");
    if (lane + left > 0) {
      w.count(c.leftOnDevice() > 0 ? "Reload left text on the device"
                                   : "Reload put back text from the device");
    }
    if (c.leftoversTold() > 0) w.count("Reload with batches left undelivered");
    m.dead[this.client] = c.workerDead();
    if (this.dies) {
      // A startup whose mark round failed never asked.
      c.dieAtDiscovery(false);
      w.count(c.workerDead() ? "Reload, worker died at discovery"
                             : "Reload, worker death armed for discovery unused");
    }
    const landed = c.connectLanded();
    w.count(`Reload ${connectTally(this.connectAt, landed)}`);
    // An offline load ignores its timing; the report says so rather than
    // implying the tick mattered.
    return this.connectAt !== undefined && landed === null
      ? `${this.toString()} (offline: timing unused)` : this.toString();
  }

  toString(): string {
    const dies = (this.dies ? ", worker dies at discovery" : "") +
      (this.putBackFails ? ", put-back fails" : "");
    return this.connectAt === undefined ? `Reload(${this.client}${dies})`
      : `Reload(${this.client}, connect at tick ${this.connectAt}${dies})`;
  }
}

/** The tally's word on a page load's first connect: untimed, a timing an
 * offline load ignored, or where a timed connect landed in the startup. */
export function connectTally(connectAt: number | undefined,
                             landed: ConnectLanding | null): string {
  if (connectAt === undefined) return "connect untimed";
  return landed === null ? "connect timed, offline" : `connect timed, landed ${landed}`;
}

/** The client's replica worker dies (a crash, or a chunk 404 after a
 * deploy): every later replica RPC rejects with worker-error until a
 * Reload. */
export class WorkerDies extends SyncCommand {
  protected readonly kindName = "WorkerDies";
  constructor(readonly client: string) { super(); }

  protected blocked(m: Readonly<SyncModel>): string | null {
    return notStarted(m, this.client) ?? (m.dead[this.client] ? "already dead" : null);
  }

  protected act(m: SyncModel, w: World): Promise<string> {
    const c = clientOf(w, this.client);
    if (repairRunning(c.lifeEvents())) w.count("WorkerDies during a poison repair");
    c.killWorker();
    m.dead[this.client] = true;
    w.count(`WorkerDies ${m.online[this.client] ? "online" : "offline"}`);
    return Promise.resolve(this.toString());
  }

  toString(): string { return `WorkerDies(${this.client})`; }
}

/** Every client's next pull runs rebase recovery. */
export class RotateGeneration extends SyncCommand {
  protected readonly kindName = "RotateGeneration";
  protected blocked(): string | null { return null; }

  protected async act(_m: SyncModel, w: World): Promise<string> {
    w.count("RotateGeneration");
    await w.server.rotateGeneration();
    return this.toString();
  }

  toString(): string { return "RotateGeneration"; }
}

/** The server clock to 23:59:55 local, then ten seconds on. */
export class CrossMidnight extends SyncCommand {
  protected readonly kindName = "CrossMidnight";
  constructor(readonly day: MidnightDay) { super(); }

  protected blocked(): string | null { return null; }

  protected async act(m: SyncModel, w: World): Promise<string> {
    const crossing = midnightCrossing(m.clockMs, this.day);
    w.count(crossing.fellBack ? "CrossMidnight fell back to model date"
                              : `CrossMidnight ${this.day}`);
    await w.server.setClock(crossing.before);
    await w.server.setClock(crossing.after);
    m.clockMs = crossing.after;
    return `CrossMidnight(${this.day}) on ${crossing.date}` +
      (crossing.fellBack ? " (changeover behind the clock)" : "");
  }

  toString(): string { return `CrossMidnight(${this.day})`; }
}

/** Statuses the rename route refuses a drawn rename with: 404 when no page
 * has the old title (renamed away, or never made), 409 when a page has the
 * new one, 400 when they are the same title. */
const REFUSED = new Set([400, 404, 409]);

/** A page rename from the title pool, as the SPA's PageTitle commits one:
 * the rename route straight through this client's network, not an op, and
 * never a merge. Offline it runs and fails, as a user's attempt does. The
 * other clients learn of it only from the feed, so their queued and later
 * ops may still name the old title. */
export class Rename extends SyncCommand {
  protected readonly kindName = "Rename";
  constructor(readonly client: string, readonly from: number, readonly to: number) { super(); }

  protected blocked(m: Readonly<SyncModel>): string | null {
    return notStarted(m, this.client);
  }

  protected async act(_m: SyncModel, w: World): Promise<string> {
    const c = clientOf(w, this.client);
    const [from, to] = [pageTitle(this.from), pageTitle(this.to)];
    let outcome: string;
    try {
      await c.transport.fetchJson(`/api/page/${encodeURIComponent(from)}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ new_title: to, allow_merge: false }),
      });
      outcome = "renamed";
    } catch (error: unknown) {
      if (error instanceof ApiError && REFUSED.has(error.status)) {
        outcome = `refused ${error.status}`;
      } else if (error instanceof TypeError) {
        // The transport's dead network: offline, as the model says.
        outcome = "failed offline";
      } else {
        throw error;
      }
    }
    w.count(`Rename ${outcome}`);
    return `${this.toString()}: ${outcome}`;
  }

  toString(): string {
    return `Rename(${this.client}, ${pageTitle(this.from)} -> ${pageTitle(this.to)})`;
  }
}

/** Statuses the delete route refuses a drawn delete with: 404 when no page
 * has the title (deleted already, or never made), 409 when the page is in
 * use as an attribute. */
const DELETE_REFUSED = new Set([404, 409]);

/** A page delete from the title pool: the delete route straight through
 * this client's network, not an op. Offline it runs and fails, as a user's
 * attempt does. Other clients' queued and later ops may still name the
 * deleted page, which is the race this draws. Every pool page may be
 * deleted: BAD_UID is on FIXTURE_PAGE, which no title names. */
export class DeletePage extends SyncCommand {
  protected readonly kindName = "DeletePage";
  constructor(readonly client: string, readonly titleIndex: number) { super(); }

  protected blocked(m: Readonly<SyncModel>): string | null {
    return notStarted(m, this.client);
  }

  protected async act(_m: SyncModel, w: World): Promise<string> {
    const c = clientOf(w, this.client);
    const title = pageTitle(this.titleIndex);
    let outcome: string;
    try {
      await c.transport.fetchJson(`/api/page/${encodeURIComponent(title)}`,
                                  { method: "DELETE" });
      outcome = "deleted";
    } catch (error: unknown) {
      if (error instanceof ApiError && DELETE_REFUSED.has(error.status)) {
        outcome = `refused ${error.status}`;
      } else if (error instanceof TypeError) {
        // The transport's dead network: offline, as the model says.
        outcome = "failed offline";
      } else {
        throw error;
      }
    }
    w.count(`DeletePage ${outcome}`);
    return `${this.toString()}: ${outcome}`;
  }

  toString(): string {
    return `DeletePage(${this.client}, ${pageTitle(this.titleIndex)})`;
  }
}

/** A Rename's two titles: any pool title, and a different one. */
const renameTitles: fc.Arbitrary<[number, number]> = fc.tuple(
  fc.nat({ max: PAGE_TITLES.length - 1 }), fc.integer({ min: 1, max: PAGE_TITLES.length - 1 }),
).map(([from, step]) => [from, (from + step) % PAGE_TITLES.length]);

/** The clients an example may start, in order: an example with two
 * starts A and B. */
export const NAMES = ["A", "B", "C"] as const;

/** An Offline's return: until quiesce one time in four, else after 1, 2, 3
 * or 5 commands, each about one time in five. Until quiesce is the only
 * period that spans every later command, so it is drawn a little more often
 * than any one short blip; it comes first, so a shrink moves toward the
 * fixed scenarios' plain Offline. */
export const offlineBack: fc.Arbitrary<OfflineBack> = fc.oneof(
  { withCrossShrink: true },
  { weight: 1, arbitrary: fc.constant<OfflineBack>("quiesce") },
  { weight: 3, arbitrary: fc.constantFrom<OfflineBack>(1, 2, 3, 5) },
);

/** When a page load's first connect comes, in ticks after its mount
 * begins; absent half the time, when it comes once the startup has
 * finished. A startup spans a few ticks: measured over the property's own
 * examples, a first start finished after 2 to 5 (mostly 3 or 4), a reload
 * after 1 to 7 (median 3, with a long tail). Ticks 1
 * to 7 land a connect before the startup's first reply, inside it, and
 * after it, for both. Never tick 0: the socket's open event is a macrotask
 * of its own, so in the app at least one turn passes after the mount. */
export const connectTiming: fc.Arbitrary<number | undefined> =
  fc.option(fc.integer({ min: 1, max: 7 }), { nil: undefined, freq: 2 });

/** A Fault's kind. The paced snapshot faults are drawn less often than the
 * rest: each one that fires holds its example for about two lease-lengths
 * of real time (HARNESS_PACING). */
export const faultKind: fc.Arbitrary<FaultKind> = fc.oneof(
  { weight: 48, arbitrary: fc.constantFrom<FaultKind>(
      "dropAck", "duplicate", "lostPull", "writeFails", "lostReply", "snapshot5xx") },
  { weight: 2, arbitrary: fc.constant<FaultKind>("slowSnapshot") },
  { weight: 3, arbitrary: fc.constant<FaultKind>("stalledSnapshot") },
);

/** A BadBatch's mark: one in four fails, one in eight finds no row. */
export const markOutcome: fc.Arbitrary<MarkOutcome> = fc.oneof(
  { weight: 5, arbitrary: fc.constant<MarkOutcome>("ok") },
  { weight: 2, arbitrary: fc.constant<MarkOutcome>("fails") },
  { weight: 1, arbitrary: fc.constant<MarkOutcome>("unmatched") },
);

/** One Reload in eight has its new worker die at startup discovery. */
const reloadDies: fc.Arbitrary<boolean> = fc.oneof(
  { weight: 7, arbitrary: fc.constant(false) },
  { weight: 1, arbitrary: fc.constant(true) },
);

/** Whether what a Reload puts back meets a failed write. Few Reloads have any
 * text to put back, so half of them are drawn to. */
const putBackFails: fc.Arbitrary<boolean> = fc.boolean();

/** Every command, naming only `names` (the clients the example starts), so no
 * draw is spent on a client the example lacks. Weighted as calibrated: Edit
 * 10, Pull 3, Nudge 3, Offline 3, Fault 3, Reload 2, BadBatch 1,
 * RotateGeneration 1, CrossMidnight 1, Rename 1, DeletePage 1, WorkerDies 1,
 * Discard 1, so a BadBatch is about one command in thirty. An Offline's
 * three units buy a whole offline period, its return included. */
export function commandsFor(names: readonly string[]): fc.Arbitrary<SyncCommand>[] {
  const client = fc.constantFrom(...names);
  return [fc.oneof(
    { weight: 10, arbitrary: fc.tuple(client, editDrafts).map(([c, d]) => new Edit(c, d)) },
    { weight: 3, arbitrary: client.map((c) => new Pull(c)) },
    { weight: 3, arbitrary: fc.tuple(client, fc.constantFrom<NudgeKind>(
        "latest", "stale", "duplicate", "ahead")).map(([c, k]) => new Nudge(c, k)) },
    { weight: 3, arbitrary: fc.tuple(client, offlineBack)
        .map(([c, back]) => new Offline(c, back)) },
    { weight: 3, arbitrary: fc.tuple(client, faultKind)
        .map(([c, k]) => new Fault(c, k)) },
    { weight: 2, arbitrary: fc.tuple(client, connectTiming, reloadDies,
                                      putBackFails)
        .map(([c, at, dies, fails]) => new Reload(c, at, dies, fails)) },
    { weight: 1, arbitrary: fc.tuple(client, markOutcome)
        .map(([c, mark]) => new BadBatch(c, mark)) },
    { weight: 1, arbitrary: fc.constant(null).map(() => new RotateGeneration()) },
    // One crossing in four lands on a BST/GMT changeover date.
    { weight: 1, arbitrary: fc.oneof(
        { weight: 3, arbitrary: fc.constant<MidnightDay>("model") },
        { weight: 1, arbitrary: fc.constantFrom<MidnightDay>(SPRING_FORWARD, FALL_BACK) },
      ).map((day) => new CrossMidnight(day)) },
    { weight: 1, arbitrary: fc.tuple(client, renameTitles)
        .map(([c, [from, to]]) => new Rename(c, from, to)) },
    { weight: 1, arbitrary: fc.tuple(client, fc.nat({ max: PAGE_TITLES.length - 1 }))
        .map(([c, t]) => new DeletePage(c, t)) },
    { weight: 1, arbitrary: client.map((c) => new WorkerDies(c)) },
    { weight: 1, arbitrary: client.map((c) => new Discard(c)) },
  )];
}
