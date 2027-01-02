// pattern: Imperative Shell
// Per-title external store for flushed trees, authoritative read causality,
// scoped delivery tickets, and the single editable view lease. Registry
// acquisition happens from effects, never render.
//
// Two machines the sessions drive live beside this file rather than in it:
// `parentReadElection.ts` (who starts the next full-payload parent read, and
// what waiters are told when nobody can) and `repairEpochs.ts` (the global
// post-settlement repair pass). This module owns what is left: the registry,
// handle refcounts, the editor lease, loader election, write tracking, and
// read causality.
import type { BlockUid, CanonicalTitle, RawTitle } from "../api/brands";
import type { OnBehind } from "../api/client";
import { isOffline } from "../api/offlineGateway";
import type { BlockNode, PagePayload } from "../api/payloads";
import type { BlockOp } from "../api/ops";
import type { TicketId, WriteTicket } from "../sync/opQueue";
import type { WsBatch } from "../sync/socket";
import {
  beginAuthoritativeRead as beginRead,
  activateAuthoritativeRead,
  concerns,
  createOutlineState,
  deletedBy,
  draggedOff,
  NO_TREE,
  judgeAnswer,
  mayBeEmptied,
  mayTakeTemplate,
  readSource,
  replayActions,
  reserveAuthoritativeRead,
  saysNothing,
  scopeContainsTitle,
  transitionOutline,
  type Behind,
  type OutlineEffect,
  type OutlineReplayAction,
  type OutlineState,
  type ReadSource,
  type ReadToken,
  type RequestId,
  type Revision,
  type TreeStanding,
} from "./outlineState";
import { noteRead } from "./knownPages";
import { madeHere } from "./missingPage";
import {
  createParentReadElection,
  type ParentReadElection,
  type ParentReadiness,
} from "./parentReadElection";
import {
  activeRepairCompletion,
  isRepairActive,
  keepRepaired,
  runRepair,
  type RepairCohort,
  type RepairTarget,
} from "./repairEpochs";

import { retitle, retitleOps, retitleReplay, retitleScope,
         type Moves } from "./retitle";

export type { ReadSource, ReadToken } from "./outlineState";
export type { ParentReadiness } from "./parentReadElection";
/** Which surface registered a blocks-only loader:
 *  * `page` — the page-load controller (`useOutlinePageLoad`), the surface
 *    that owns this title's full-payload parent read and its missing-page
 *    policy;
 *  * `day` — the journal's per-day loader, which knows a day title is a daily
 *    by construction;
 *  * `editable` — the editable outline itself (`useOutline`), registered by
 *    every mounted `EditablePage`.
 * Several surfaces of the same title are mounted at once — a page and its
 * `EditablePage` child, a journal day and its child — so the session must
 * choose. */
export type OutlineLoaderKind = "page" | "day" | "editable";

/** Election order for reads the session starts itself (repair epochs, write
 * settlement, cross-page-move catch-up), most authoritative first. It is
 * this list and not registration order: mount and remount order is a
 * temporal accident, and a change to it must not swap fetch behaviour. Within
 * one kind the newest registration wins, so a remounted surface of the same
 * kind replaces its predecessor. */
const LOADER_PRECEDENCE: readonly OutlineLoaderKind[] =
  ["page", "day", "editable"];

/** Reads a page's blocks from `source`; null when the replica was asked and
 * cannot answer. */
export type OutlineLoader = (
  source: ReadSource, onBehind: OnBehind,
) => Promise<BlockNode[] | null>;

/** What a read's `onBehind` was called with, or false when it was not. */
export type BehindUntil = Promise<void> | "offline" | false;

const behindOf = (until: BehindUntil): Behind =>
  typeof until === "object" ? "late" : until;

export interface SharedOutlineSnapshot {
  blocks: BlockNode[];
  revision: Revision;
  tree: TreeStanding;
  /** Why the session's last read of its own failed, while its tree is not
   * current. */
  readError: string | null;
  /** Once a rename or a merge has taken the page from the title it was opened
   * under: where its views are to go, at once unless a draft holds them. */
  moved: { to: CanonicalTitle; isHeld: boolean } | null;
}

export interface EditorLease {
  readonly granted: boolean;
  subscribe(listener: () => void): () => void;
  release(): void;
}

export interface OutlineSessionHandle {
  getSnapshot(): SharedOutlineSnapshot;
  subscribe(listener: () => void): () => void;
  claimEditor(owner: symbol): EditorLease;
  /** Where to read the page from now; null while the writes that wait are
   * in neither source. */
  readSource(): ReadSource | null;
  /** outlineState's rule, for the page as it stands now. */
  mayTakeTemplate(): boolean;
  /** Runs `read` once, when `until` says. Returns its cancel. */
  putOff(until: ReadableWhen, read: () => void,
         behindUntil?: BehindUntil): () => void;
  beginAuthoritativeRead(source?: ReadSource): ReadToken;
  /** What to do with the answer to `token` (outlineState's judgeAnswer). One
   * that a newer read has superseded is shown, which receiving it refuses. */
  judgeAnswer(token: ReadToken, blocks: BlockNode[],
              behindUntil: BehindUntil): "show" | "again" | "wait";
  receiveAuthoritative(token: ReadToken, blocks: BlockNode[],
                       behindUntil?: BehindUntil): boolean;
  receiveParentAuthoritative(token: ReadToken, payload: PagePayload,
                             behindUntil: BehindUntil): boolean;
  failAuthoritativeRead(token: ReadToken, error: unknown): boolean;
  cancelAuthoritativeRead(token: ReadToken): boolean;
  registerParentReadiness(token: ReadToken): ParentReadiness;
  setParentReadController(start: () => void): () => void;
  setAuthoritativeLoader(
    kind: OutlineLoaderKind, load: OutlineLoader,
  ): () => void;
  applyLocal(ticket: WriteTicket, ops: readonly BlockOp[]): void;
  applyOptimistic(blocks: BlockNode[]): void;
  /** Whether this view has a draft open. */
  noteDraft(isOpen: boolean): void;
  /** Reads the page again, through `load` or the elected loader. */
  requestAuthoritative(load?: OutlineLoader): Promise<void>;
  release(): void;
}

/** One request that reads several pages. */
export interface CapturedOutlineReads {
  /** Takes one page's blocks. `open` gives the page's session, and is called
   * before the blocks reach it. When nothing kept account of the page while
   * the request was out, `load` reads it again. */
  receive(title: RawTitle, blocks: BlockNode[],
          open: () => OutlineSessionHandle, load: OutlineLoader,
          behindUntil?: BehindUntil): void;
  release(): void;
}

interface CapturedOutlineRead {
  receive(blocks: BlockNode[], behindUntil: BehindUntil): void;
  release(): void;
}

interface LeaseRecord {
  owner: symbol;
  granted: boolean;
  released: boolean;
  listeners: Set<() => void>;
}

interface RegisteredLoader {
  kind: OutlineLoaderKind;
  load: OutlineLoader;
}

/** What a read put off waits for:
 *  * `readable`: readSource answers again;
 *  * `answerable`: no write waits, the replica has caught up or may have an
 *    answer after all. For a replica that had none;
 *  * `told`: something says that the page may be there now. For a read that
 *    failed: tried any sooner, a failing server would get a steady stream of
 *    requests. */
export type ReadableWhen = "readable" | "answerable" | "told";

interface PutOff {
  until: ReadableWhen;
  /** OutlineState.changes then. A write made since may be the page's first
   * block, and the replica has an answer once it holds it. */
  changes: number;
}

/** A view's. */
interface WaitingReader extends PutOff { read: () => void }

/** The session's own. `noServer`: the replica was asked because no server
 * could be reached, and nothing says when one can, while the socket counts as
 * connected. */
interface OwnPutOff extends PutOff { noServer: boolean }

/** A write an earlier page load left undelivered. The queue keeps no record
 * of the pages it is on, and a delete names none. */
interface Leftover {
  ticket: WriteTicket;
  ops: readonly BlockOp[];
  order: number;
  ended: false | "delivered" | "refused";
}

/** The undelivered ones, in the order the server will take them. */
const leftovers = new Set<Leftover>();
let leftoversTold = 0;

/** The leftovers each request for several pages may lack: those undelivered
 * when it was sent, or told of since. */
const capturedLeftovers = new Set<Set<Leftover>>();

/** A page that may lack something is read again, after these waits, when the
 * read that was to bring it failed or no server was reached. */
const RETRY_DELAYS_MS = [1_000, 3_000, 9_000];

/** A read that keeps its session, though no view may hold it. A view's is
 * `out` until its answer comes, and `publishing` while that is shown. One of
 * a request for several pages is `captured`, and `activated` once the answer
 * has the page. */
type HeldRead = "out" | "publishing" | "captured" | "activated";

interface Session {
  title: RawTitle;
  /** The title, once it is not the one the views have it under. */
  movedTo: CanonicalTitle | null;
  /** The views with a draft open. */
  drafts: Set<symbol>;
  state: OutlineState;
  snapshot: SharedOutlineSnapshot;
  handles: number;
  listeners: Set<() => void>;
  editor: LeaseRecord | null;
  waiters: LeaseRecord[];
  authoritativeRead: Promise<void> | null;
  authoritativeAgain: boolean;
  heldReads: Map<RequestId, HeldRead>;
  loaders: Map<symbol, RegisteredLoader>;
  /** The leftovers not known to be on this page. One that has ended stays,
   * with the first read sent since: an earlier one may have it wrong. */
  leftovers: Map<Leftover, RequestId | null>;
  /** The blocks named by the leftovers that are, and those deleted or dragged
   * to another page here: a later one may move a block that an earlier one
   * made, which the server does not have, or that this tab took off the page
   * before it was told of the leftover. */
  leftBlocks: Set<BlockUid>;
  readers: Set<WaitingReader>;
  ownReadPutOff: OwnPutOff | null;
  /** `tries`: since something last asked for the page. */
  retry: { timer: ReturnType<typeof setTimeout> | null; tries: number };
  /** The replica's late answers whose pull has not finished. */
  pullsAwaited: number;
  readError: string | null;
  /** Who starts this title's next full-payload parent read. */
  election: ParentReadElection;
  /** This session as a repair epoch sees it; identity is stable for the
   * session's lifetime, which is what the epoch keys its bookkeeping on. */
  repairTarget: RepairTarget;
}

const sessions = new Map<string, Session>();
/** Those whose page has moved, until their views have left. None is under a
 * title here: the old one may be another page's now, and the views that are
 * to come read the page again. Nor does one read anything, since its loaders
 * have the old title. It still takes writes. */
const departed = new Set<Session>();

const isOut = ({ movedTo }: Session): boolean => movedTo !== null;

/** The page's own session first. */
const sessionsOf = (title: RawTitle): Session[] =>
  [...sessions.values(), ...departed].filter((s) => s.title === title);

interface UnresolvedWrite {
  ticket: WriteTicket;
  /** The ticket's, under the titles its pages have now. */
  scope: readonly string[];
  /** The batch's wire ops: every scoped title's replay unless the UI that did
   * the local tree surgery captured something more precise. */
  ops: readonly BlockOp[];
  capturedByTitle: Map<string, readonly OutlineReplayAction[]>;
}

const unresolvedWrites = new Map<TicketId, UnresolvedWrite>();

/** What a repair should reapply to `title` for this still-unresolved write.
 * There is always an answer — captured optimistic metadata when the UI
 * supplied it, the batch's own wire ops otherwise — so no caller has to
 * substitute an empty replay and lose the write's rebase data. */
function replayFor(
  unresolved: UnresolvedWrite,
  title: RawTitle,
): readonly OutlineReplayAction[] {
  return unresolved.capturedByTitle.get(title) ??
    [{ type: "ops", ops: unresolved.ops }];
}

function maybeDeleteSession(session: Session): void {
  if (session.handles === 0) departed.delete(session);
  if (session.handles === 0 && session.heldReads.size === 0 &&
      session.state.waiting.size === 0 &&
      session.authoritativeRead === null &&
      sessions.get(session.title) === session) {
    sessions.delete(session.title);
  }
}

const readsOut = (session: Session): RequestId[] =>
  [...session.heldReads].flatMap(([id, held]) => held === "out" ? [id] : []);

/** Its views wait to leave. While a write is out the new title's page may lack
 * it: the replica files it under the old title until the server answers. */
const isHeld = ({ drafts, state }: Session): boolean =>
  drafts.size > 0 || state.waiting.size > 0;

const snapshotOf = (session: Session): SharedOutlineSnapshot => ({
  blocks: session.state.blocks,
  revision: session.state.revision,
  tree: session.state.tree,
  readError: session.readError,
  moved: session.movedTo && { to: session.movedTo, isHeld: isHeld(session) },
});

function publish(session: Session): void {
  session.snapshot = snapshotOf(session);
  for (const listener of session.listeners) listener();
}

function publishHold(session: Session): void {
  const { moved } = session.snapshot;
  if (moved && moved.isHeld !== isHeld(session)) publish(session);
}

const hasOutline = (session: Session): boolean =>
  [...session.loaders.values()].some((entry) => entry.kind === "editable");

/** With no outline mounted, nothing puts other devices' edits on the tree. */
const leftBehind = (session: Session, state: OutlineState): OutlineState =>
  hasOutline(session)
    ? state : transitionOutline(state, { type: "outline-left" }).state;

function noteOutlineLeft(session: Session): void {
  const prior = session.state;
  session.state = leftBehind(session, prior);
  session.retry.tries = 0;
  if (session.state !== prior) publish(session);
}

function setReadError(session: Session, error: string | null): void {
  if (session.readError === error) return;
  session.readError = error;
  publish(session);
}

function awaitRead(session: Session, reader: WaitingReader): () => void {
  if (isOut(session)) return () => undefined;
  session.readers.add(reader);
  // The writes may have settled while the replica was being asked, and then
  // no transition is left to end the wait.
  queueMicrotask(() => { for (const { read } of takeReaders(session)) read(); });
  return () => { session.readers.delete(reader); };
}

const isDue = ({ state }: Session, putOff: PutOff): boolean =>
  putOff.until !== "told" &&
  (state.waiting.size === 0 || (readSource(state) !== null &&
    (putOff.until === "readable" || putOff.changes !== state.changes)));

/** The readers whose wait is over, taken off the session. */
function takeReaders(
  session: Session, over = (reader: PutOff) => isDue(session, reader),
): WaitingReader[] {
  const due = [...session.readers].filter(over);
  for (const reader of due) session.readers.delete(reader);
  return due;
}

/** `ownRead`: the transition is the answer to a read the session started
 * itself. A tree a view's read made current is for the outline it is about to
 * mount; no outline follows this one. */
function applyTransition(
  session: Session,
  result: ReturnType<typeof transitionOutline>,
  ownRead = false,
): void {
  const prior = session.state;
  session.state = (ownRead && prior.tree !== "current") ||
      session.handles === 0
    ? leftBehind(session, result.state) : result.state;
  const arrived = prior.tree !== "current" && session.state.tree === "current";
  if (arrived) session.readError = null;
  if (prior.blocks !== session.state.blocks ||
      prior.tree !== session.state.tree ||
      prior.revision !== session.state.revision) publish(session);
  else publishHold(session);
  if (arrived) grantEditor(session);
  // A view that was waiting reads the page, so the session need not.
  const due = takeReaders(session);
  if (due.length > 0) {
    for (const { read } of due) read();
    return;
  }
  runEffects(session, result.effects);
  if (session.ownReadPutOff && isDue(session, session.ownReadPutOff)) {
    void requestAuthoritative(session).catch(() => undefined);
  }
  scheduleRetry(session);
}

/** Not while a read is out or put off, nor while something is to end that
 * reads the page itself: a repair, being offline, or a pull that the replica
 * waits for, which has to answer as long as a write waits. */
const needsRetry = (session: Session): boolean =>
  !isOut(session) &&
  (session.ownReadPutOff?.noServer ??
    (session.state.tree === "current" && session.state.mayLack)) &&
  session.authoritativeRead === null && readsOut(session).length === 0 &&
  !isRepairActive() && !isOffline() &&
  (session.pullsAwaited === 0 || session.state.waiting.size === 0);

function scheduleRetry(session: Session): void {
  const { retry } = session;
  if (session.state.tree === "current" && !session.state.mayLack) {
    retry.tries = 0;
  }
  if (!needsRetry(session)) {
    if (retry.timer !== null) clearTimeout(retry.timer);
    retry.timer = null;
    return;
  }
  if (retry.timer !== null || retry.tries >= RETRY_DELAYS_MS.length) return;
  retry.timer = setTimeout(() => {
    retry.timer = null;
    if (!needsRetry(session)) return;
    retry.tries++;
    void requestAuthoritative(session).catch(() => undefined);
  }, RETRY_DELAYS_MS[retry.tries]);
}

function expireReadsBefore(session: Session, requestId: RequestId): void {
  session.election.expireRecoveryBefore(requestId);
  for (const id of readsOut(session)) {
    if (id < requestId) session.heldReads.delete(id);
  }
}

function startAuthoritativeRead(
  session: Session, source: ReadSource = "server",
): ReadToken {
  const started = beginRead(session.state, source);
  session.state = started.state;
  session.ownReadPutOff = null;
  expireReadsBefore(session, started.token.requestId);
  return started.token;
}

function receiveAuthoritative(
  session: Session,
  token: ReadToken,
  blocks: BlockNode[],
  behindUntil: BehindUntil = false,
  ownRead = false,
  ofPageMadeHere = false,
): boolean {
  if (token.requestId !== session.state.latestRequestId) return false;
  noteLeftovers(session, blocks, token, behindUntil);
  if (token.requestId !== session.state.latestRequestId) return false;
  const result = transitionOutline(session.state, {
    type: "authoritative", token, blocks, behind: behindOf(behindUntil),
    madeHere: ofPageMadeHere,
  });
  applyTransition(session, result, ownRead);
  if (typeof behindUntil === "object") readOnceCaughtUp(session, behindUntil);
  return true;
}

function readOnceCaughtUp(session: Session, until: Promise<void>): void {
  session.pullsAwaited++;
  void until.then(() => {
    session.pullsAwaited--;
    applyTransition(session, transitionOutline(session.state,
                                               { type: "caught-up" }));
  });
}

function receiveAuthoritativeRepair(
  session: Session,
  token: ReadToken,
  blocks: BlockNode[],
  overtaken: boolean,
  behindUntil: BehindUntil,
): boolean {
  if (token.requestId !== session.state.latestRequestId) return false;
  noteLeftovers(session, blocks, token, behindUntil);
  const result = transitionOutline(session.state, {
    type: "authoritative-repair", token, blocks, overtaken,
    behind: behindOf(behindUntil),
  });
  if (result.state === session.state) return false;
  applyTransition(session, result, true);
  // It ended the repair, but the page is still to be read.
  if (result.state.tree !== "current") {
    putOffOwnRead(session, "answerable", behindUntil);
  }
  return true;
}

function finishManualRead(
  session: Session,
  token: ReadToken,
  blocks?: BlockNode[],
  behindUntil: BehindUntil = false,
  ofPageMadeHere = false,
): boolean {
  if (session.heldReads.get(token.requestId) !== "out") return false;
  session.heldReads.set(token.requestId, "publishing");
  try {
    return blocks !== undefined
      ? receiveAuthoritative(session, token, blocks, behindUntil, false,
                             ofPageMadeHere)
      : false;
  } finally {
    session.heldReads.delete(token.requestId);
    scheduleRetry(session);
    session.election.schedule();
    maybeDeleteSession(session);
  }
}

function abandonManualRead(
  session: Session,
  token: ReadToken,
  error: unknown,
): boolean {
  const current = session.heldReads.get(token.requestId) === "out" &&
    token.requestId === session.state.latestRequestId;
  finishManualRead(session, token);
  session.election.noteReadAbandoned(token.requestId, error, current);
  return current;
}

/** The registered loader a session-started read uses: highest-precedence kind
 * present, newest registration within it. */
function electLoader(session: Session): OutlineLoader | null {
  const registered = [...session.loaders.values()];
  for (const kind of LOADER_PRECEDENCE) {
    const elected = registered.filter((entry) => entry.kind === kind).at(-1);
    if (elected) return elected.load;
  }
  return null;
}

function putOffOwnRead(session: Session, until: ReadableWhen,
                       behindUntil: BehindUntil = false): void {
  session.ownReadPutOff = { until, changes: session.state.changes,
                            noServer: behindUntil === "offline" };
}

function requestAuthoritative(
  session: Session,
  load?: OutlineLoader,
): Promise<void> {
  if (isOut(session)) return Promise.resolve();
  const repairing = activeRepairCompletion();
  if (repairing) return repairing;
  if (session.authoritativeRead) return session.authoritativeRead;
  const loader = load ?? electLoader(session);
  if (!loader) return Promise.resolve();
  setReadError(session, null);
  const source = readSource(session.state);
  if (source === null) {
    putOffOwnRead(session, "readable");
    return Promise.resolve();
  }
  const token = startAuthoritativeRead(session, source);
  const isNewest = () => token.requestId === session.state.latestRequestId;
  let behindUntil: BehindUntil = false;
  let request!: Promise<void>;
  request = loader(source, (until) => { behindUntil = until; })
    .then((blocks) => {
      if (blocks !== null) {
        receiveAuthoritative(session, token, blocks, behindUntil, true);
      } else if (typeof behindUntil === "object") {
        readOnceCaughtUp(session, behindUntil);
      }
      const { tree, mayLack } = session.state;
      if (isNewest() && (tree !== "current" || mayLack) &&
          (blocks === null ||
           saysNothing(session.state, blocks, behindOf(behindUntil)))) {
        putOffOwnRead(session, "answerable", behindUntil);
      }
    }, (error: unknown) => {
      if (isNewest() && session.state.tree !== "current") {
        setReadError(session, String(error));
      }
      throw error;
    })
    .finally(() => {
      if (session.authoritativeRead === request) {
        session.authoritativeRead = null;
        if (session.authoritativeAgain && !isRepairActive()) {
          session.authoritativeAgain = false;
          void requestAuthoritative(session).catch(() => undefined);
        }
        scheduleRetry(session);
        session.election.schedule();
        maybeDeleteSession(session);
      }
    });
  session.authoritativeRead = request;
  session.election.schedule();
  return request;
}

/** How a repair epoch drives one session. The synchronous prelude runs before
 * the returned promise exists: the epoch owns the next controller, so every
 * older automatic or manual token is invalidated at once and only then does
 * this wait for the existing transport to wind down. */
function repairTargetFor(sessionOf: () => Session): RepairTarget {
  return {
    currentState: () => sessionOf().state,
    isActive: () => sessionOf().handles > 0,
    settle: () => { maybeDeleteSession(sessionOf()); },
    repairRead: (overtaken) => {
      const session = sessionOf();
      const previous = session.authoritativeRead;
      session.authoritativeAgain = false;
      startAuthoritativeRead(session);
      return (async () => {
        if (previous) await previous.catch(() => undefined);
        if (session.handles === 0 || isOut(session)) return null;
        const loader = electLoader(session);
        if (!loader) {
          throw new Error(
            `No authoritative loader for active outline ${session.title}`,
          );
        }
        const token = startAuthoritativeRead(session);
        let adopted = false;
        let behindUntil: BehindUntil = false;
        const request = loader("server", (until) => {
          behindUntil = until;
        }).then((blocks) => {
          if (blocks === null) return;
          adopted = receiveAuthoritativeRepair(
            session, token, blocks, overtaken, behindUntil);
        });
        session.authoritativeRead = request;
        try {
          await request;
        } catch (error: unknown) {
          if (!isOut(session)) throw error;
        } finally {
          if (session.authoritativeRead === request) {
            session.authoritativeRead = null;
          }
        }
        return adopted ? session.state : null;
      })();
    },
  };
}

/** The registry as a repair epoch scans it. */
const repairCohort: RepairCohort = {
  targets: () => [...sessions.values()].map((session) => session.repairTarget),
  epochEnded: () => {
    for (const session of sessions.values()) {
      session.election.schedule();
      // What asked for a read during the epoch was put off until now.
      if (session.state.mayLack) {
        void requestAuthoritative(session).catch(() => undefined);
      } else scheduleRetry(session);
      const failed = takeReaders(session, ({ until }) => until === "told");
      for (const { read } of failed) read();
      maybeDeleteSession(session);
    }
  },
};

function runEffects(session: Session, effects: readonly OutlineEffect[]): void {
  if (effects.some((effect) => effect.type === "request-authoritative")) {
    if (isRepairActive()) return;
    session.retry.tries = 0;
    if (session.authoritativeRead) {
      // Settlement requires a post-delivery read. Supersede the current token
      // immediately so its pre-delivery response can never publish while the
      // single-flight transport winds down.
      startAuthoritativeRead(session);
      session.authoritativeAgain = true;
    }
    else void requestAuthoritative(session).catch(() => undefined);
  }
}

/** Retain a scoped ticket on one session until delivery. `replay` is what a
 * repair would reapply to this title, and has no default: every caller knows
 * it, and an empty stand-in would be indistinguishable from a write that
 * genuinely has nothing to rebase. */
function trackWrite(
  session: Session,
  { ticket, scope }: Pick<UnresolvedWrite, "ticket" | "scope">,
  replay: readonly OutlineReplayAction[],
): void {
  if (!scopeContainsTitle(scope, session.title) ||
      session.state.waiting.has(ticket.id)) return;
  applyTransition(session, transitionOutline(session.state, {
    type: "write-started", ticketId: ticket.id, scope, replay,
  }));
  void ticket.settled.then((outcome) => {
    if (outcome.status !== "persisted") return;
    applyTransition(session, transitionOutline(session.state, {
      type: "write-stored", ticketId: ticket.id,
    }));
  });
  untrackOnceDelivered(session, ticket);
}

function untrackOnceDelivered(session: Session, ticket: WriteTicket): void {
  void ticket.delivered.then((outcome) => {
    applyTransition(session, transitionOutline(session.state, {
      type: "write-settled", ticketId: ticket.id,
      refused: outcome.status === "failed",
    }));
    maybeDeleteSession(session);
  });
}

/** Tracks the leftovers that `blocks`, the page as shown or as the newest
 * read, `token`'s, gives it, shows to be on it, or that may have emptied it. */
function noteLeftovers(session: Session, blocks: BlockNode[],
                       token?: ReadToken,
                       behindUntil: BehindUntil = false): void {
  const isEmptied = mayBeEmptied(session.state, blocks, behindOf(behindUntil));
  for (const [leftover, readSince] of [...session.leftovers]) {
    const { ticket, ops, order, ended } = leftover;
    if (readSince !== null) {
      if (token === undefined) continue;
      if (token.requestId >= readSince) {
        session.leftovers.delete(leftover);
        continue;
      }
    }
    const named = ops.flatMap((op) => "uid" in op ? [op.uid] : []);
    if (!isEmptied && !concerns(ops, session.title, blocks) &&
        !named.some((uid) => session.leftBlocks.has(uid))) continue;
    session.leftovers.delete(leftover);
    for (const uid of named) session.leftBlocks.add(uid);
    if (ended) {
      passLeftover(session, leftover, false);
      continue;
    }
    applyTransition(session, transitionOutline(session.state, {
      type: "write-left", ticketId: ticket.id, ops, order,
    }));
    untrackOnceDelivered(session, ticket);
  }
}

/** Has the page read again for a leftover that has ended. */
function passLeftover(session: Session, { ticket, ops, order }: Leftover,
                      refused: boolean): void {
  for (const event of [
    { type: "write-left", ticketId: ticket.id, ops, order },
    { type: "write-settled", ticketId: ticket.id, refused },
  ] as const) applyTransition(session, transitionOutline(session.state, event));
}

function notifyLease(lease: LeaseRecord): void {
  for (const listener of lease.listeners) listener();
}

/** Let the elected view edit, once the tree it shows is the page. */
function grantEditor(session: Session): void {
  const lease = session.editor;
  if (!lease || lease.granted || session.state.tree !== "current") return;
  lease.granted = true;
  notifyLease(lease);
}

function promoteNext(session: Session): void {
  let next = session.waiters.shift() ?? null;
  while (next?.released) next = session.waiters.shift() ?? null;
  session.editor = next;
  grantEditor(session);
}

function releaseLease(session: Session, lease: LeaseRecord): void {
  if (lease.released) return;
  lease.released = true;
  lease.listeners.clear();
  if (session.editor === lease) {
    lease.granted = false;
    promoteNext(session);
    return;
  }
  const index = session.waiters.indexOf(lease);
  if (index >= 0) session.waiters.splice(index, 1);
}

function canBootstrapExistingSession(session: Session): boolean {
  return session.state.tree === "unread" &&
    session.state.revision === 0 &&
    session.state.waiting.size === 0 &&
    session.heldReads.size === 0 &&
    session.authoritativeRead === null &&
    !session.authoritativeAgain;
}

function createSession(
  title: RawTitle,
  bootstrap: BlockNode[] | null,
): Session {
  const state = createOutlineState(title, bootstrap);
  // Both attached machines query the session they belong to, so each reads
  // it through a closure: nothing touches `session` before this returns.
  const session: Session = {
    title,
    movedTo: null,
    drafts: new Set(),
    state,
    snapshot: { blocks: state.blocks, revision: state.revision,
                tree: state.tree, readError: null, moved: null },
    handles: 0,
    listeners: new Set(),
    editor: null,
    waiters: [],
    authoritativeRead: null,
    authoritativeAgain: false,
    heldReads: new Map(),
    loaders: new Map(),
    leftovers: new Map([...leftovers].map((leftover) => [leftover, null])),
    leftBlocks: new Set(),
    readers: new Set(),
    ownReadPutOff: null,
    retry: { timer: null, tries: 0 },
    pullsAwaited: 0,
    readError: null,
    election: createParentReadElection({
      title,
      latestRequestId: () => session.state.latestRequestId,
      hasActivatedCapture: (requestId) =>
        session.heldReads.get(requestId) === "activated",
      manualReadCount: () => readsOut(session).length,
      hasManualRead: (requestId) =>
        session.heldReads.get(requestId) === "out",
      repairActive: isRepairActive,
      readPutOff: () =>
        [...session.readers].some(({ until }) => until !== "told"),
      publishedBlocks: () => session.snapshot.blocks,
    }),
    repairTarget: repairTargetFor(() => session),
  };
  return session;
}

/** Acquire a title session from an effect. The first real bootstrap wins;
 * later mounts observe that established tree instead of replacing it. `null`
 * reserves editor ownership without supplying a page snapshot, and so does
 * NO_TREE, which is what an unread session's own snapshot holds. */
export function acquireOutlineSession(
  title: RawTitle,
  bootstrap: BlockNode[] | null,
): OutlineSessionHandle {
  const page = bootstrap === NO_TREE ? null : bootstrap;
  let session = sessions.get(title);
  if (!session) {
    session = createSession(title, page);
    sessions.set(title, session);
  } else if (page !== null && canBootstrapExistingSession(session)) {
    session.state = { ...session.state, blocks: page, tree: "current" };
    publish(session);
    grantEditor(session);
  }
  return openHandle(session);
}

function openHandle(session: Session): OutlineSessionHandle {
  const { title } = session;
  session.handles += 1;
  for (const unresolved of unresolvedWrites.values()) {
    trackWrite(session, unresolved, replayFor(unresolved, title));
  }
  noteLeftovers(session, session.state.blocks);

  let released = false;
  const subscriptions = new Set<() => void>();
  const leases = new Set<LeaseRecord>();
  const removeLoaders = new Set<() => void>();
  const readers = new Set<() => void>();
  const parentControllers = new Set<() => void>();
  const handleId = Symbol(`outline-handle:${title}`);
  const putOff: OutlineSessionHandle["putOff"] = (
    until, read, behindUntil = false) => {
    if (released) return () => undefined;
    const reader = { until, read, changes: session.state.changes };
    const cancel = awaitRead(session, reader);
    readers.add(cancel);
    if (typeof behindUntil === "object") {
      void behindUntil.then(() => {
        if (session.readers.delete(reader)) read();
      });
    }
    return () => {
      cancel();
      readers.delete(cancel);
    };
  };

  const handle: OutlineSessionHandle = {
    getSnapshot: () => session.snapshot,
    subscribe: (listener) => {
      if (released) return () => undefined;
      session.listeners.add(listener);
      let subscribed = true;
      const unsubscribe = () => {
        if (!subscribed) return;
        subscribed = false;
        session.listeners.delete(listener);
        subscriptions.delete(unsubscribe);
      };
      subscriptions.add(unsubscribe);
      return unsubscribe;
    },
    claimEditor: (owner) => {
      const lease: LeaseRecord = {
        owner,
        granted: false,
        released,
        listeners: new Set(),
      };
      if (!released) {
        leases.add(lease);
        if (session.editor === null) {
          session.editor = lease;
          grantEditor(session);
        } else {
          session.waiters.push(lease);
        }
      }
      return {
        get granted() { return lease.granted && !lease.released; },
        subscribe: (listener) => {
          if (lease.released) return () => undefined;
          lease.listeners.add(listener);
          let subscribed = true;
          return () => {
            if (!subscribed) return;
            subscribed = false;
            lease.listeners.delete(listener);
          };
        },
        release: () => {
          releaseLease(session, lease);
          leases.delete(lease);
        },
      };
    },
    readSource: () => isOut(session) ? null : readSource(session.state),
    mayTakeTemplate: () => mayTakeTemplate(session.state),
    putOff,
    judgeAnswer: (token, blocks, behindUntil) => {
      const newest = () => token.requestId === session.state.latestRequestId;
      if (newest()) noteLeftovers(session, blocks, token, behindUntil);
      return newest()
        ? judgeAnswer(session.state, token, blocks, behindOf(behindUntil))
        : "show";
    },
    beginAuthoritativeRead: (source) => {
      session.election.noteReadBeginning();
      const token = startAuthoritativeRead(session, source);
      session.heldReads.set(token.requestId, "out");
      return token;
    },
    receiveAuthoritative: (token, blocks, behindUntil) =>
      finishManualRead(session, token, blocks, behindUntil),
    receiveParentAuthoritative: (token, payload, behindUntil) => {
      const accepted = finishManualRead(
        session, token, payload.blocks, behindUntil, madeHere(payload));
      if (accepted) {
        noteRead(payload);
        session.election.publish(token, payload);
      }
      return accepted;
    },
    failAuthoritativeRead: (token, error) =>
      abandonManualRead(session, token, error),
    cancelAuthoritativeRead: (token) => abandonManualRead(
      session,
      token,
      new Error(`Parent read cancelled for ${session.title}`),
    ),
    registerParentReadiness: (token) => {
      // An answer this read can already have is served whatever the handle's
      // state; only a waiter needs the handle to still be live.
      if (released && !session.election.hasAcceptedFor(token)) {
        return {
          promise: Promise.reject(
            new Error(`Outline handle released for ${title}`),
          ),
          release: () => undefined,
        };
      }
      return session.election.awaitPayload(handleId, token);
    },
    setParentReadController: (start) => {
      if (released) return () => undefined;
      const remove = session.election.addController(start);
      parentControllers.add(remove);
      return () => {
        parentControllers.delete(remove);
        remove();
      };
    },
    setAuthoritativeLoader: (kind, load) => {
      if (released) return () => undefined;
      const token = Symbol(`authoritative:${kind}:${title}`);
      session.loaders.set(token, { kind, load });
      const remove = () => {
        if (!removeLoaders.delete(remove)) return;
        session.loaders.delete(token);
        if (kind === "editable") noteOutlineLeft(session);
      };
      removeLoaders.add(remove);
      // An outline can mount on a tree that a read of the session's own left
      // behind, and would never get to edit it.
      if (kind === "editable" && session.state.tree !== "current") {
        void requestAuthoritative(session).catch(() => undefined);
      }
      return remove;
    },
    applyLocal: (ticket, ops) => {
      if (released) return;
      for (const uid of deletedBy(session.state.blocks, ops)) {
        session.leftBlocks.add(uid);
      }
      // First, for a ticket the delivery registry has not told of: one that
      // waits already is taken to be tracked.
      trackWrite(session, unresolvedWrites.get(ticket.id) ?? { ticket, scope: ticket.scope },
                 [{ type: "ops", ops: [...ops] }]);
      applyTransition(session, transitionOutline(session.state, {
        type: "local-ops", ticketId: ticket.id, ops, nowMs: Date.now(),
      }));
    },
    applyOptimistic: (blocks) => {
      if (released) return;
      for (const uid of draggedOff(session.state.blocks, blocks)) {
        session.leftBlocks.add(uid);
      }
      applyTransition(session, transitionOutline(session.state, {
        type: "local-tree", blocks,
      }));
    },
    noteDraft: (isOpen) => {
      if (released || session.drafts.has(handleId) === isOpen) return;
      if (isOpen) session.drafts.add(handleId);
      else session.drafts.delete(handleId);
      publishHold(session);
    },
    requestAuthoritative: (load) => requestAuthoritative(session, load),
    release: () => {
      if (released) return;
      released = true;
      for (const unsubscribe of [...subscriptions]) unsubscribe();
      for (const lease of [...leases]) releaseLease(session, lease);
      leases.clear();
      for (const remove of [...removeLoaders]) remove();
      for (const cancel of readers) cancel();
      readers.clear();
      for (const remove of [...parentControllers]) remove();
      parentControllers.clear();
      session.election.releaseWaiters(handleId);
      session.drafts.delete(handleId);
      publishHold(session);
      session.handles -= 1;
      if (session.handles === 0) noteOutlineLeft(session);
      scheduleRetry(session);
      session.election.schedule();
      maybeDeleteSession(session);
    },
  };
  return handle;
}

/** A refcounted handle to an existing session that has read its page, or
 * null. Unlike acquire this never creates one: a write made outside the
 * outline shows at once in an open page, and one made before the page is
 * read is in that read. Callers must release(). */
export function peekOutlineSession(title: RawTitle): OutlineSessionHandle | null {
  const session = sessionsOf(title).at(0);
  return session && session.state.tree !== "unread" ? openHandle(session) : null;
}

export function isOutlineEditorActive(title: RawTitle): boolean {
  return sessions.get(title)?.editor?.granted ?? false;
}

function hearRemote(session: Session, batch: WsBatch): void {
  const prior = session.state;
  applyTransition(session, transitionOutline(prior, {
    type: "remote-ops", ops: batch.ops, nowMs: Date.now(),
    unmounted: !hasOutline(session),
  }));
  keepRepaired(session.repairTarget, prior, session.state);
}

/** What each request for several pages has heard since it was sent. */
const heardByRequest = new Set<WsBatch[]>();

/** Another device's batch. A page hears it from when a view opens it, before
 * its outline is mounted, and one with no view while a request that reads it
 * is out. One kept only by its writes is `behind`, and stays so. */
export function hearOutlineBatch(batch: WsBatch): void {
  for (const heard of heardByRequest) heard.push(batch);
  for (const session of [...sessions.values(), ...departed]) {
    const requested = [...session.heldReads.values()].some(
      (held) => held === "captured" || held === "activated");
    if (session.handles > 0 || requested) hearRemote(session, batch);
  }
}

/** Runs every read that had no answer: the replica may have one now. A page
 * that may lack something is read again in a while, unless a view does it
 * before then. */
export function retryPutOffReads(): void {
  for (const session of [...sessions.values()]) {
    const { ownReadPutOff } = session;
    const waiting = [...session.readers];
    session.readers.clear();
    for (const { read } of waiting) read();
    // A view that was waiting reads the page, so the session need not.
    if (ownReadPutOff && waiting.length === 0 && session.handles > 0) {
      void requestAuthoritative(session).catch(() => undefined);
    }
    session.retry.tries = 0;
    scheduleRetry(session);
  }
}

/** Counts settled writes. A page with no session keeps no other record that
 * one settled while a request that reads it was out, and that the answer may
 * lack it. */
let settlements = 0;
const lastSettlement = new Map<string, number>();
/** Counts writes as they are made: one may be delivered, and so in no list of
 * those that wait, before a read that lacks it is answered. */
let writesMade = 0;
const lastMade = new Map<string, number>();

/** Retain a page-scoped ticket centrally until delivery and route it to every
 * matching session. A matching session opened later attaches the same ticket
 * from the unresolved registry, including read-only cross-page targets. */
export function trackActiveOutlineWrite(
  ticket: WriteTicket,
  ops: readonly BlockOp[],
): void {
  if (ticket.scope[0] !== "page") return;
  if (!unresolvedWrites.has(ticket.id)) {
    unresolvedWrites.set(ticket.id, {
      ticket, scope: ticket.scope, ops: [...ops], capturedByTitle: new Map(),
    });
    writesMade += 1;
    for (const title of ticket.scope.slice(1)) lastMade.set(title, writesMade);
    void ticket.delivered.finally(() => {
      const settled = unresolvedWrites.get(ticket.id);
      if (settled?.ticket !== ticket) return;
      unresolvedWrites.delete(ticket.id);
      settlements += 1;
      for (const title of settled.scope.slice(1)) {
        lastSettlement.set(title, settlements);
      }
    });
  }
  const unresolved = unresolvedWrites.get(ticket.id);
  if (!unresolved || unresolved.ticket !== ticket) return;
  for (const session of [...sessions.values(), ...departed]) {
    trackWrite(session, unresolved, replayFor(unresolved, session.title));
  }
}

/** A write an earlier page load left undelivered, told of once the replica
 * can answer: before that, a page it is on could be read from nowhere. */
export function trackLeftoverWrite(
  ticket: WriteTicket, ops: readonly BlockOp[],
): void {
  const leftover: Leftover =
    { ticket, ops, order: leftoversTold++, ended: false };
  leftovers.add(leftover);
  for (const captured of capturedLeftovers) captured.add(leftover);
  void ticket.delivered.then((outcome) => {
    leftover.ended = outcome.status === "failed" ? "refused" : "delivered";
    leftovers.delete(leftover);
    for (const session of [...sessions.values()]) {
      if (!session.leftovers.has(leftover)) continue;
      if (outcome.status === "delivered") {
        session.leftovers.set(leftover, session.state.nextRequestId);
        continue;
      }
      // The replica may have shown the page with it, and a block that it
      // deleted is not there to tell by.
      session.leftovers.delete(leftover);
      passLeftover(session, leftover, true);
    }
  });
  for (const session of [...sessions.values()]) {
    session.leftovers.set(leftover, null);
    noteLeftovers(session, session.state.blocks);
  }
}

/** The replica is gone for good, and with it the only source that has the
 * leftovers: a later page load delivers them. Until then every page is the
 * server's, or one they are on would wait for them in vain. */
export function forgetLeftoverWrites(): void {
  const forgotten = [...leftovers];
  leftovers.clear();
  for (const leftover of forgotten) {
    leftover.ended = "refused";
    for (const session of [...sessions.values(), ...departed]) {
      // A read that is out may bring the page with it.
      if (session.leftovers.delete(leftover)) {
        passLeftover(session, leftover, true);
        maybeDeleteSession(session);
        continue;
      }
      applyTransition(session, transitionOutline(session.state, {
        type: "write-settled", ticketId: leftover.ticket.id, refused: true,
      }));
      maybeDeleteSession(session);
    }
  }
}

/** Changes when this tab makes a write to one of `titles`, or is told of one
 * left by an earlier page load, which may be to any. */
export function writesMadeOn(titles: readonly RawTitle[]): string {
  const last = titles.map((title) => lastMade.get(title) ?? 0);
  return `${Math.max(0, ...last)} ${leftoversTold}`;
}

export interface WaitingWrite {
  ticket: WriteTicket;
  ops: readonly BlockOp[];
  /** The page `title` with the write on it. */
  putOn(title: RawTitle, blocks: BlockNode[]): BlockNode[];
}

/** This tab's writes that are not delivered yet and may be to any of
 * `titles`, in the order the server will take them: every leftover may. */
export function writesWaitingOn(titles: readonly RawTitle[]): WaitingWrite[] {
  return [
    ...[...leftovers].map(({ ticket, ops }): WaitingWrite => ({
      ticket, ops,
      putOn: (title, blocks) =>
        replayActions(blocks, [{ type: "ops", ops }], title),
    })),
    ...[...unresolvedWrites.values()].filter(({ scope }) =>
      titles.some((title) => scopeContainsTitle(scope, title)))
      .map((write): WaitingWrite => ({
        ticket: write.ticket, ops: write.ops,
        putOn: (title, blocks) =>
          replayActions(blocks, replayFor(write, title), title),
      })),
  ];
}

/** Replace one title's generic wire-op replay with deterministic optimistic
 * metadata captured by the UI that performed the local tree surgery. */
export function attachActiveOutlineWriteReplay(
  ticket: WriteTicket,
  title: RawTitle,
  replay: readonly OutlineReplayAction[],
): void {
  const unresolved = unresolvedWrites.get(ticket.id);
  if (!unresolved || unresolved.ticket !== ticket ||
      !scopeContainsTitle(unresolved.scope, title)) return;
  const captured = [...replay];
  unresolved.capturedByTitle.set(title, captured);
  for (const session of sessionsOf(title)) {
    if (!session.state.waiting.has(ticket.id)) continue;
    applyTransition(session, transitionOutline(session.state, {
      type: "write-replay", ticketId: ticket.id, replay: captured,
    }));
  }
}

/** Capture causality for every currently active title before a multi-title
 * request dispatches. Reservations pin their session but do not supersede an
 * unrelated read unless the response actually contains that title. */
export function captureActiveOutlineReads(): CapturedOutlineReads {
  const sent = settlements;
  const heard: WsBatch[] = [];
  heardByRequest.add(heard);
  const lacks = new Set(leftovers);
  capturedLeftovers.add(lacks);
  const captures = new Map<string, CapturedOutlineRead>();
  for (const [title, session] of sessions) {
    const reserved = reserveAuthoritativeRead(session.state);
    session.state = reserved.state;
    session.heldReads.set(reserved.token.requestId, "captured");
    let released = false;
    let received = false;
    captures.set(title, {
      receive: (blocks, behindUntil) => {
        if (released || received) return;
        received = true;
        const activatedState = activateAuthoritativeRead(
          session.state, reserved.token,
        );
        if (activatedState === null) return;
        session.state = activatedState;
        session.heldReads.set(reserved.token.requestId, "activated");
        expireReadsBefore(session, reserved.token.requestId);
        receiveAuthoritative(session, reserved.token, blocks, behindUntil);
      },
      release: () => {
        if (released) return;
        released = true;
        session.heldReads.delete(reserved.token.requestId);
        session.election.schedule();
        maybeDeleteSession(session);
      },
    });
  }
  return {
    receive: (title, blocks, open, load, behindUntil = false) => {
      const captured = captures.get(title);
      const unaccounted = captured === undefined &&
        (sessions.has(title) || (lastSettlement.get(title) ?? 0) > sent ||
         // A block that a refused one deleted is not there to tell by.
         [...lacks].some(({ ended, ops }) => ended === "refused" ||
           (ended === "delivered" && concerns(ops, title, blocks))));
      const handle = open();
      if (captured) captured.receive(blocks, behindUntil);
      else if (unaccounted) {
        void handle.requestAuthoritative(load).catch(() => undefined);
      } else {
        const token = handle.beginAuthoritativeRead();
        const session = sessions.get(title)!;
        for (const batch of heard) hearRemote(session, batch);
        handle.receiveAuthoritative(token, blocks, behindUntil);
      }
    },
    release: () => {
      heardByRequest.delete(heard);
      capturedLeftovers.delete(lacks);
      for (const read of captures.values()) read.release();
    },
  };
}

/** Its page has another title: what was asked under the old one is not to be
 * shown, and its views are to go. */
function depart(session: Session, to: CanonicalTitle): void {
  session.title = to;
  session.movedTo = to;
  session.state = { ...session.state, title: to };
  session.authoritativeAgain = false;
  startAuthoritativeRead(session);
  session.readers.clear();
  scheduleRetry(session);
  departed.add(session);
}

/** Takes what this tab holds of pages that were renamed or merged to where
 * they have gone. It is all done when this returns, so that no write made
 * later can name an old title. */
export function movePages(moves: Moves): void {
  if (moves.length === 0) return;
  const going = [...sessions.values(), ...departed].flatMap((session) => {
    const move = moves.find(({ from }) => from === session.title);
    return move ? [{ session, to: move.to }] : [];
  });
  for (const { session } of going) {
    if (!isOut(session)) sessions.delete(session.title);
  }
  for (const { session, to } of going) {
    if (session.handles > 0) depart(session, to);
  }
  for (const write of unresolvedWrites.values()) {
    const scope = retitleScope(write.scope, moves);
    if (scope.every((name, i) => name === write.scope[i])) continue;
    write.scope = scope;
    write.ops = retitleOps(write.ops, moves);
    write.capturedByTitle = new Map(
      [...write.capturedByTitle].map(([name, replay]) =>
        [retitle(name, moves), retitleReplay(replay, moves)]));
    writesMade += 1;
    for (const name of scope.slice(1)) lastMade.set(name, writesMade);
  }
  for (const leftover of leftovers) leftover.ops = retitleOps(leftover.ops, moves);
  // One a page was merged into has the writes that wait on that too.
  for (const session of sessions.values()) {
    for (const write of unresolvedWrites.values()) {
      trackWrite(session, write, replayFor(write, session.title));
    }
  }
  for (const { session } of going) publish(session);
}

export function isOutlineSessionActive(title: RawTitle): boolean {
  return sessions.has(title);
}

/** Force every active outline through a post-settlement authoritative read,
 * rebase wholly later unresolved writes, and only then call `onStable`, where
 * the outline repair resumes the queue's "lane" owner. */
export function repairActiveOutlineSessions(
  onStable?: () => void,
): Promise<void> {
  return runRepair(repairCohort, onStable);
}
