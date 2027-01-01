// pattern: Imperative Shell
// The per-tab global undo history: a module singleton, like the
// session registry it dispatches into. Entries are recorded by useOutline's
// run() and replayed through the SAME pipeline as any edit — sync.enqueue for
// durability plus applyLocal on the page's mounted session for instant
// rendering. A session can outlive its component (e.g. an offline edit's
// undelivered write keeps it alive after navigating away), so whether the
// effect is visible is decided by registered hooks, not session existence:
// when this page has no mounted outline (no registered hooks), the app
// navigates there so the effect is visible, even if a lingering session
// still exists to receive the data.
//
// Undoing an upload is final: takeUndo clears the redo stack, and once the
// undo's write has reached the server its fresh uploads are released (a
// conditional server delete, refused while any block still references the
// file). An undo whose delivery fails leaves the files.
//
// A replay that editRefusal refuses (past the outline depth cap, a text
// limit or the batch size, or holding a ref to a title the server
// refuses), applies and sends nothing (the server refuses such a batch
// whole, and the offline queue would discard it), shows the refusal's
// notice, and puts its entry back, so it can be retried once the user has
// made room. The entry goes back as though it had been refused at the
// keypress (restoreEntry, history.ts), so an edit recorded while the page
// was being read keeps its place. Its delivery resolves "failed", so a
// refused upload undo keeps the files. A page this tab cannot read is judged
// without its tree: its depth is left to the server.
//
// A replay whose words were changed again since (CHANGED_SINCE) sends nothing
// either, but its entry leaves the history: another try would do no better.
//
// A change made from a list of todos is in the same history, so that Cmd-Z
// undoes what was done last. It says itself how it is replayed (ListEntry).
import type { Sha256Hex, CanonicalTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import { releaseAssets } from "../sync/assetRelease";
import { QueueDisposedError, type DeliveryOutcome,
         type WriteTicket } from "../sync/opQueue";
import { pagePath } from "../paths";
import { CHANGED_SINCE, planReplay, type PlannedReplay } from "./command";
import type { FocusTarget } from "./edits";
import { dropEntry, emptyHistory, recordEntry, restoreCleared, restoreEntry,
         takeRedo, takeUndo, takeUndoOf, type HistoryEntry, type HistoryState,
         type ReplayKind as Kind, type Undoable } from "./history";
import { moveMark, opsSince, titleSince, type MoveMark } from "./knownPages";
import { loadOutlineBlocks } from "./loadOutlineBlocks";
import { nothingTo } from "./notices";
import { substituteMissingDaily } from "./missingPage";
import { peekOutlineSession } from "./outlineSessions";
import { queueAndShow } from "./queueAndShow";
import { readOwnWrites } from "./readOwnWrites";

export interface HistoryDispatch {
  enqueue(ops: BlockOp[], scope?: readonly string[]): WriteTicket;
}

export interface OutlineHistoryHooks {
  /** Flush any pending debounced draft NOW (records its entry first).
   * False when the draft may not be saved and stays pending. */
  flushPending(): boolean;
  /** Adopt a focus target after a history batch applied. */
  applyFocus(focus: FocusTarget | null): void;
  /** Say why a history batch for this page was refused. */
  showNotice(text: string): void;
  /** Take back what showNotice last said, if it still shows. */
  clearNotice(): void;
}

/** "kept": nothing was sent and it can be tried again. "gone": there is
 * nothing left of it to undo or redo. */
export type ListReplay = "sent" | "kept" | "gone";

/** A change made from a list, outside any outline. */
export interface ListEntry extends Undoable {
  /** Says itself what came of it, and where. */
  replay(kind: Kind): Promise<ListReplay>;
}

type Entry = HistoryEntry | ListEntry;

let state: HistoryState<Entry> = emptyHistory();
// When each entry got onto the stack it is on, which both are in order of.
const placed = new WeakMap<Entry, number>();
let clock = 0;
let recordedAt = 0;
// Whether each change is made now, going by what was sent last and not refused.
const made = new WeakMap<Entry, () => boolean>();
// The changes HISTORY_CAP took off the undo stack. Their notice may still be
// up, and its Undo needs no stack.
const fallen = new WeakSet<Entry>();
// Those that left the history, unless pressed for since.
const dropped = new WeakSet<Entry>();
// Until when each entry's titles are right: a page can be renamed after.
const titledAt = new WeakMap<HistoryEntry, MoveMark>();
interface Mounted { title: CanonicalTitle; since: MoveMark; h: OutlineHistoryHooks }
const hooks = new Set<Mounted>();
// A refusal's notice for a page no outline showed when it was refused,
// handed to the next outline that registers for that page.
interface Pending { title: CanonicalTitle; since: MoveMark; text: string }
const pendingNotices = new Set<Pending>();
// The page of a replay that found nothing left to do, while others pressed
// after it are still to run and may lead to another page.
let toldOn: { title: CanonicalTitle; since: MoveMark; kind: Kind } | null = null;
let toldAt = -Infinity;
/** How long a notice is taken not to have been read yet. */
const UNREAD_MS = 1000;
let navigator: ((path: string) => void) | null = null;

type PageLoader = (title: CanonicalTitle) => Promise<BlockNode[] | null>;
const defaultPageLoader: PageLoader =
  (title) => {
    const since = moveMark();
    const now = () => titleSince(title, since);
    return readOwnWrites(() => [now()], (source) => loadOutlineBlocks(
      now(), substituteMissingDaily, source, () => undefined),
      (blocks, write) => write.putOn(now(), blocks));
  };
let loadPage: PageLoader = defaultPageLoader;
// Dispatches that had to wait for a page read, in keypress order.
let chain: Promise<void> = Promise.resolve();
let queued = 0;
let epoch = 0;

export interface AssetReleaser {
  release(shas: readonly Sha256Hex[],
          waitFor: readonly Promise<DeliveryOutcome>[]): Promise<void>;
}
const defaultReleaser: AssetReleaser = {
  release: (shas, waitFor) => releaseAssets(shas, waitFor),
};
let releaser: AssetReleaser = defaultReleaser;

/** Takes what waits to be said on the page with this title now. */
function takeNotice(title: CanonicalTitle): string | undefined {
  let text: string | undefined;
  for (const pending of pendingNotices) {
    if (titleSince(pending.title, pending.since) !== title) continue;
    ({ text } = pending);
    pendingNotices.delete(pending);
  }
  return text;
}

export function registerOutlineHistory(
  title: CanonicalTitle, h: OutlineHistoryHooks,
): () => void {
  const mounted = { title, since: moveMark(), h };
  hooks.add(mounted);
  const notice = takeNotice(title);
  if (notice !== undefined) h.showNotice(notice);
  return () => { hooks.delete(mounted); };
}

export function setHistoryNavigator(nav: (path: string) => void): () => void {
  navigator = nav;
  return () => {
    if (navigator === nav) navigator = null;
  };
}

/** Test seam: how an unmounted page's tree is read. */
export function setHistoryPageLoader(load: PageLoader): () => void {
  loadPage = load;
  return () => {
    if (loadPage === load) loadPage = defaultPageLoader;
  };
}

/** Test seam: how fresh assets are released. */
export function setAssetReleaser(r: AssetReleaser): () => void {
  releaser = r;
  return () => {
    if (releaser === r) releaser = defaultReleaser;
  };
}

/** Release files a refused command uploaded, which no history entry owns. */
export function releaseUnusedAssets(shas: readonly Sha256Hex[]): void {
  void releaser.release(shas, []);
}

/** Test seam: resolves when no queued dispatch remains. */
export async function historyIdle(): Promise<void> {
  while (queued > 0) await chain;
}

/** What an undo or redo said is over with the next change or press. */
function clearNotices(): void {
  for (const { h } of hooks) h.clearNotice();
}

/** The outlines that show the page with this title now. */
const mountedOn = (title: CanonicalTitle): OutlineHistoryHooks[] =>
  [...hooks].flatMap((mounted) =>
    titleSince(mounted.title, mounted.since) === title ? [mounted.h] : []);

/** Puts an entry under the titles its pages have now. */
function retitled(entry: HistoryEntry): CanonicalTitle {
  const since = titledAt.get(entry) ?? moveMark();
  titledAt.set(entry, moveMark());
  entry.pageTitle = titleSince(entry.pageTitle, since);
  entry.ops = opsSince(entry.ops, since);
  entry.inverse = opsSince(entry.inverse, since);
  return entry.pageTitle;
}

/** `since`: when the titles in the entry were right, if not now. */
export function recordHistory(entry: Entry, since = moveMark()): void {
  if (!("replay" in entry)) titledAt.set(entry, since);
  clearNotices();
  recordedAt = ++clock;
  placed.set(entry, recordedAt);
  made.set(entry, () => true);
  const had = state.undo;
  state = recordEntry(state, entry);
  noteFallen(had);
}

/** `had` should all be on the undo stack still. */
function noteFallen(had: readonly Entry[]): void {
  for (const e of had) if (!state.undo.includes(e)) fallen.add(e);
}

function drop(entry: Entry): void {
  dropped.add(entry);
  state = dropEntry(state, entry);
}

/** Settles the stacks when a replay sent nothing. */
type PutBack = (isOver?: boolean) => void;

/** Moves `entry` to the other stack, as `taken` has it, and gives what puts
 * it back as though it had not been taken, unless it has been again. One that
 * `isOver` leaves the history. */
function take(entry: Entry, kind: Kind, taken: typeof state): PutBack {
  // Of two quick presses the second must not hide what the first one said.
  if (queued === 0 && performance.now() - toldAt > UNREAD_MS) clearNotices();
  const was = placed.get(entry) ?? 0;
  const now = ++clock;
  placed.set(entry, now);
  dropped.delete(entry);
  // An upload's undo clears these for the file that it deletes.
  const cleared = (entry.freshAssets.length > 0 ? state.redo : [])
    .map((e) => ({ e, since: placed.get(e) }));
  state = taken;
  return (isOver) => {
    if (recordedAt < now) {
      // One that was put back or dropped meanwhile is where it should be.
      state = restoreCleared(state, cleared.filter(({ e, since }) =>
        !dropped.has(e) && placed.get(e) === since).map(({ e }) => e));
    }
    if (isOver) drop(entry);
    if (isOver || placed.get(entry) !== now) return;
    placed.set(entry, was);
    const had = kind === "undo" ? [...state.undo, entry]
      : state.undo.filter((e) => e !== entry);
    // A record since has cleared what could be redone.
    state = kind === "redo" && recordedAt > now ? dropEntry(state, entry)
      : restoreEntry(state, entry, kind, (e) => (placed.get(e) ?? 0) > was);
    noteFallen(had);
  };
}

/** Whether there is nothing to replay: the replay before this one, which it
 * was to reverse, sent nothing or was refused. */
const standsAs = (entry: Entry, kind: Kind): boolean =>
  made.get(entry)?.() === (kind === "redo");

/** For a change that the server refused. */
export function dropHistory(entry: ListEntry): void {
  fallen.delete(entry);
  drop(entry);
}

/** Undoes this change, however many were made since. Nothing happens when
 * that has been done. */
export function undoChange(entry: ListEntry): void {
  // First, since a draft saved later is a new edit, which clears redo. One
  // that may not be saved is the replay's to tell of.
  flushAll();
  const taken = takeUndoOf(state, entry) ?? (fallen.delete(entry)
    ? { ...state, redo: [...state.redo, entry] } : null);
  if (taken) replayList(entry, "undo", take(entry, "undo", taken));
}

function leaveQueue(): void {
  if (--queued === 0) toldOn = null;
}

function replayList(entry: ListEntry, kind: Kind, putBack: PutBack): void {
  const mine = epoch;
  const run = async () => {
    if (mine !== epoch) return;
    try {
      if (standsAs(entry, kind)) return;
      const result = await entry.replay(kind);
      if (mine !== epoch) return;
      if (result === "sent") made.set(entry, () => kind === "redo");
      if (result !== "sent") putBack(result === "gone");
    } catch (e: unknown) {
      console.error("undo/redo of a list's change failed", e);
    } finally {
      if (mine === epoch) leaveQueue();
    }
  };
  // In keypress order with the outlines' replays, as dispatch() does it.
  const first = queued === 0;
  queued++;
  chain = first ? run() : chain.then(run);
}

/** Brings the user to where a replay shows. */
export function showHistoryAt(path: string): void {
  navigator?.(path);
}

/** Told to the outline that asked, when another outline's draft stops an
 * undo or redo: that outline's own notice may be out of view. */
export const HISTORY_BLOCKED_NOTICE =
  "Undo and redo wait until a block whose text can't be saved is fixed.";

export function performUndo(sync: HistoryDispatch,
                            onBlocked?: (notice: string) => void): boolean {
  // a pending draft becomes the newest entry, then gets undone; one that
  // may not be saved stops the undo, which would move focus off it
  if (!flushAll()) {
    onBlocked?.(HISTORY_BLOCKED_NOTICE);
    return false;
  }
  const { state: next, entry } = takeUndo(state);
  if (!entry) return false;
  const putBack = take(entry, "undo", next);
  if ("replay" in entry) {
    replayList(entry, "undo", putBack);
    return true;
  }
  const delivered = dispatch(sync, entry, "undo", putBack);
  if (entry.freshAssets.length > 0) {
    void releaser.release(entry.freshAssets, [delivered]);
  }
  return true;
}

export function performRedo(sync: HistoryDispatch,
                            onBlocked?: (notice: string) => void): boolean {
  // a pending draft is a NEW op: recording it clears redo (AC)
  if (!flushAll()) {
    onBlocked?.(HISTORY_BLOCKED_NOTICE);
    return false;
  }
  const { state: next, entry } = takeRedo(state);
  if (!entry) return false;
  const putBack = take(entry, "redo", next);
  if ("replay" in entry) {
    replayList(entry, "redo", putBack);
    return true;
  }
  void dispatch(sync, entry, "redo", putBack);
  return true;
}

/** Test seam: history is module state. */
export function resetHistory(): void {
  state = emptyHistory();
  loadPage = defaultPageLoader;
  releaser = defaultReleaser;
  pendingNotices.clear();
  toldOn = null;
  toldAt = -Infinity;
  epoch++;
  chain = Promise.resolve();
  queued = 0;
}

/** Whether an outline of `title` is mounted, and so keeps the page's session
 * up to date. A session outlives its outlines while a write is undelivered,
 * and then hears of no other device's edits. */
export function isOutlineMounted(title: CanonicalTitle): boolean {
  return mountedOn(title).length > 0;
}

/** Saves the draft an outline of `title` holds, for a write made outside
 * the outline: a draft saved after that write would put back the text it was
 * typed over. False when an outline kept a draft it may not save. */
export function flushOutlineDrafts(title: CanonicalTitle): boolean {
  let flushed = true;
  for (const h of mountedOn(title)) {
    flushed = h.flushPending() && flushed;
  }
  return flushed;
}

/** False when an outline kept a draft it may not save. */
function flushAll(): boolean {
  // Only the focused outline can hold a pending draft; flushing the rest is
  // a no-op (pendingTextOps returns [] for unchanged text).
  let flushed = true;
  for (const { h } of [...hooks]) flushed = h.flushPending() && flushed;
  return flushed;
}

const failed = (error: unknown): Promise<DeliveryOutcome> =>
  Promise.resolve({ status: "failed", error });

// The delivery of what a dispatch sent, or of nothing when it sent nothing.
type Dispatched = Pick<WriteTicket, "delivered">;

// Nothing refused, sent, noticed or navigated.
const nothingDone = (why: string): Dispatched =>
  ({ delivered: failed(new Error(why)) });

// Resolves with the dispatched write's delivery, never rejects: a dispatch
// that throws, is dropped by a reset or is refused resolves "failed".
// putBack runs when the depth cap or a text limit refuses the batch; one that
// finds nothing left of its edit to replay leaves the history.
function dispatch(sync: HistoryDispatch, entry: HistoryEntry, kind: Kind,
                  putBack: PutBack): Promise<DeliveryOutcome> {
  let refused = false;
  const onStopped = (refusal: Refusal): string => {
    refused = true;
    putBack(refusal === CHANGED_SINCE);
    if (refusal !== CHANGED_SINCE) return refusal;
    if (toldOn !== null) takeNotice(titleSince(toldOn.title, toldOn.since));
    if (queued > 0) {
      toldOn = { title: entry.pageTitle, since: moveMark(), kind };
    }
    return nothingTo(kind);
  };
  const sent = ({ delivered }: Dispatched): Dispatched => {
    if (refused) return { delivered };
    const was = made.get(entry);
    let isRefused = false;
    made.set(entry, () => (isRefused && was ? was() : kind === "redo"));
    void delivered.then((o) => {
      isRefused = o.status === "failed"
        && !(o.error instanceof QueueDisposedError);
    });
    return { delivered };
  };
  // Dispatches apply in keypress order. With nothing queued and a session for
  // the page, apply synchronously; otherwise join the chain, so a mounted
  // page's undo never overtakes an earlier undo still waiting on a page read.
  if (queued === 0) {
    if (standsAs(entry, kind)) return nothingDone("nothing to replay").delivered;
    const handle = peekOutlineSession(retitled(entry));
    if (handle) {
      return sent(dispatchWithSession(sync, handle, entry, kind,
                                      onStopped)).delivered;
    }
  }
  const mine = epoch;
  // a reset meanwhile emptied the stacks; the entry stays dropped
  const stale = () => mine !== epoch;
  const idle = () => stale() || standsAs(entry, kind);
  queued++;
  // The step resolves once the write is enqueued, not delivered (the chain
  // must not wait on the network), so the delivery rides in a wrapper.
  const step = chain.then(async (): Promise<{
    delivered: Promise<DeliveryOutcome>;
  }> => {
    try {
      if (idle()) return nothingDone("nothing to replay");
      const handle = peekOutlineSession(retitled(entry));
      const write = handle
        ? dispatchWithSession(sync, handle, entry, kind, onStopped)
        : await dispatchUnmounted(sync, entry, kind, onStopped, idle);
      return idle() ? write : sent(write);
    } catch (e: unknown) {
      console.error("undo/redo dispatch failed", e);
      if (!stale()) putBack();
      return { delivered: failed(e) };
    } finally {
      if (mine === epoch) leaveQueue();
    }
  });
  chain = step.then(() => undefined);
  return step.then((s) => s.delivered);
}

type Refusal = NonNullable<PlannedReplay["refusal"]>;
/** Settles the entry of a replay that sent nothing, and gives its notice. */
type OnStopped = (refusal: Refusal) => string;
type SessionHandle = NonNullable<ReturnType<typeof peekOutlineSession>>;

function dispatchWithSession(sync: HistoryDispatch, handle: SessionHandle,
                             entry: HistoryEntry, kind: Kind,
                             onStopped: OnStopped): Dispatched {
  // The tree is read BEFORE enqueueing: planReplay re-keys and stamps the
  // batch against the tree as it is now.
  //
  // try/finally because the handle is acquired before sync.enqueue, which
  // throws on a disposed queue (opQueue.ts); a leaked refcount pins the
  // session for the rest of the tab's life.
  // The write, or what stopped it.
  let outcome: WriteTicket | Refusal;
  let plan: PlannedReplay;
  try {
    plan = planReplay(handle.getSnapshot().blocks, entry, kind);
    if (plan.refusal === null) {
      outcome = send(sync, entry, plan);
    } else {
      outcome = plan.refusal;
    }
  } finally {
    handle.release();
  }
  if (typeof outcome !== "object") {
    return refuse(entry.pageTitle, plan.focus, onStopped(outcome));
  }
  settle(entry.pageTitle, plan.focus);
  return outcome;
}

/** Sends the plan, shows it in the open page, and has the entry hold what it
 * did. */
function send(sync: HistoryDispatch, entry: HistoryEntry,
              plan: PlannedReplay): WriteTicket {
  const write = queueAndShow(sync, plan.wireOps, [entry.pageTitle]);
  Object.assign(entry, plan.entry);
  return write;
}

async function dispatchUnmounted(
  sync: HistoryDispatch, entry: HistoryEntry, kind: Kind,
  onStopped: OnStopped, idle: () => boolean,
): Promise<Dispatched> {
  // No session holds the page's tree, so the page as the normal read returns
  // it is the tree to plan against. If that read fails the recorded batch
  // ships, its texts hashed on what they replaced (resolveAnchors). A session
  // that mounted during the read (an earlier step's settle() navigated here) is
  // newer than the read and must apply the replay, so it wins over both. A
  // reset during the read drops the dispatch whole, and so does the server's
  // refusal of the replay that this one was to reverse.
  let live: BlockNode[] | null;
  let readError: unknown = null;
  try {
    live = await loadPage(entry.pageTitle);
  } catch (e: unknown) {
    live = null;
    readError = e;
  }
  if (idle()) return nothingDone("nothing to replay");
  const title = retitled(entry);
  const handle = peekOutlineSession(title);
  if (handle) {
    return dispatchWithSession(sync, handle, entry, kind, onStopped);
  }
  if (live === null) {
    console.warn("undo/redo could not read the page; sending it as recorded",
                 readError);
  }
  const plan = planReplay(live, entry, kind);
  if (plan.refusal !== null) {
    return refuse(title, plan.focus, onStopped(plan.refusal));
  }
  const write = send(sync, entry, plan);
  settle(title, plan.focus);
  return write;
}

// Nothing applied or sent; the notice goes to the page's outlines, or waits
// for the next one when none is mounted, and settle brings the user there.
function refuse(title: CanonicalTitle, focus: FocusTarget | null,
                notice: string): Dispatched {
  tell(title, notice);
  settle(title, focus);
  return { delivered: failed(new Error(notice)) };
}

function tell(title: CanonicalTitle, notice: string): void {
  const registered = mountedOn(title);
  toldAt = performance.now();
  if (registered.length > 0) {
    registered.forEach((h) => h.showNotice(notice));
  } else {
    takeNotice(title);
    pendingNotices.add({ title, since: moveMark(), text: notice });
  }
}

function settle(title: CanonicalTitle, focus: FocusTarget | null): void {
  const told = toldOn && titleSince(toldOn.title, toldOn.since);
  if (toldOn !== null && told !== null && told !== title) {
    // The user is taken on from a page before they can have read its notice.
    takeNotice(told);
    tell(title, nothingTo(toldOn.kind, told));
    toldOn = null;
  }
  const registered = mountedOn(title);
  if (registered.length > 0) {
    registered.forEach((h) => h.applyFocus(focus));
  } else {
    // No mounted outline to show the effect (a lingering session, if any,
    // already has correct data); bring the user to where it landed.
    navigator?.(pagePath(title));
  }
}
