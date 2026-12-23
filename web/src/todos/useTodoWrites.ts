// pattern: Imperative Shell
// The writes a list of todos makes: status and date changes, and new todos.
// Each goes through the op queue, shows at once in an open outline of its
// page (and in every list, through the feed), and leaves this surface's one
// notice, with an Undo. Nothing is held by row, so a notice and its Undo
// work after the todo has left the list.
//
// A write starts from the block's live text: a mounted outline's, once any
// draft typed there is saved, else the feed's. A block neither knows, such as
// one done and gone from a list of open todos, is read again for its Undo.
import { useCallback } from "react";
import type { BlockUid, CanonicalTitle, IsoDate,
              OrderIdx } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import { apiGet } from "../api/typedClient";
import { editRefusal } from "../outline/editRefusal";
import { statusOf } from "../outline/loadOutlineBlocks";
import { FIRST_ORDER_IDX } from "../outline/orderIdx";
import { peekOutlineSession } from "../outline/outlineSessions";
import { findNode } from "../outline/tree";
import { flushOutlineDrafts, isOutlineMounted } from "../outline/undoManager";
import { MAX_OPS_PER_BATCH } from "../sync/batchLimits";
import { useSyncActions, type SyncActions } from "../sync/SyncProvider";
import { useWriteNotice } from "../tables/useWriteNotice";
import { newUid } from "../uid";
import { useToday } from "../useToday";
import type { TodoEntry } from "./sections";
import { useTodoText } from "./TodoFeedProvider";
import { addFailedMessage, addKeptMessage, addMessage, addOp, changeMessage,
         deleteAddedOp, editOps, failureMessage, nextAddKey, planAdd,
         planChange, planUndo, TODO_PAGE, undoFailureMessage,
         unsavedDraftMessage, type TodoChange, type TodoEdit } from "./todoWrites";

const NOTHING_TO_UNDO = "Nothing to undo: it has changed since.";

/** `/api/block-refs` refuses more. */
const UIDS_PER_READ = 50;

/** One tab's adds. They take turns, so todos land in the order typed however
 * their page reads answer; `last` is the newest one's key. */
interface Adds { turn: Promise<unknown>; last: OrderIdx | null }

// Keyed by the session's one actions object, so every surface shares it.
const addsBySession = new WeakMap<SyncActions, Adds>();

function addsOf(sync: SyncActions): Adds {
  let adds = addsBySession.get(sync);
  if (!adds) {
    adds = { turn: Promise.resolve(), last: null };
    addsBySession.set(sync, adds);
  }
  return adds;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** The page's tree as this tab's session holds it; empty with none, or while
 * its page is still loading. Out of date once no outline is mounted. */
function sessionBlocks(title: CanonicalTitle): BlockNode[] {
  const handle = peekOutlineSession(title);
  if (!handle) return [];
  try {
    return handle.getSnapshot().blocks;
  } finally {
    handle.release();
  }
}

/** Sets each uid's stored text in `texts`, null for one that is gone. */
async function readTexts(
  uids: readonly BlockUid[], texts: Map<BlockUid, string | null>,
): Promise<void> {
  for (const some of chunks(uids, UIDS_PER_READ)) {
    const { block_ref_texts } = await apiGet(
      "/api/block-refs", { query: { uids: some.join(",") } });
    for (const uid of some) texts.set(uid, block_ref_texts[uid]?.text ?? null);
  }
}

/** The key for a new todo on TODO, after everything this tab knows there. A
 * missing page has no blocks, and is made by the write. */
async function readAddKey(last: OrderIdx | null): Promise<OrderIdx> {
  const open = sessionBlocks(TODO_PAGE);
  if (open.length > 0 && isOutlineMounted(TODO_PAGE)) {
    return nextAddKey(open, last);
  }
  let read: BlockNode[] = [];
  try {
    const page = await apiGet("/api/page/{title}",
                              { path: { title: TODO_PAGE } });
    read = page.blocks;
  } catch (e: unknown) {
    if (statusOf(e) !== 404) throw e;
  }
  // The read can lack a line this tab has not delivered, and a session one
  // from another device.
  const afterRead = nextAddKey(read, last);
  const afterSession = nextAddKey(sessionBlocks(TODO_PAGE), last);
  return afterSession > afterRead ? afterSession : afterRead;
}

/** Sends one batch and shows it in the pages' open outlines. `onFailed` runs
 * if the server never gets it. */
function send(sync: SyncActions, ops: BlockOp[],
              titles: readonly CanonicalTitle[],
              onFailed: (error: unknown) => void): void {
  const ticket = sync.enqueue(ops, ["page", ...titles]);
  for (const title of titles) {
    const handle = peekOutlineSession(title);
    if (!handle) continue;
    try {
      handle.applyLocal(ticket, ops);
    } finally {
      handle.release();
    }
  }
  void ticket.delivered.then((outcome) => {
    if (outcome.status === "failed") onFailed(outcome.error);
  }, onFailed);
}

const titlesOf = (edits: readonly TodoEdit[]): CanonicalTitle[] =>
  [...new Set(edits.map((e) => e.title))];

/** Saves the drafts open on `titles`; the notice when one may not be. */
function saveDrafts(titles: readonly CanonicalTitle[]): string | null {
  const kept = titles.filter((title) => !flushOutlineDrafts(title));
  return kept.length > 0 ? unsavedDraftMessage(kept[0]) : null;
}

/** Why some batch of `edits` must not be sent, or null. */
function refusalOf(edits: readonly TodoEdit[]): string | null {
  for (const batch of chunks(edits, MAX_OPS_PER_BATCH)) {
    const refusal = editRefusal(null, editOps(batch), []);
    if (refusal !== null) return refusal;
  }
  return null;
}

export function useTodoWrites() {
  const sync = useSyncActions();
  const today = useToday();
  const textOf = useTodoText();
  const { notice, noticeRef, show, dismiss } = useWriteNotice();

  const liveText = useCallback(
    (title: CanonicalTitle, uid: BlockUid): string | null => {
      const inSession = findNode(sessionBlocks(title), uid)?.text ?? null;
      const inFeed = textOf(uid);
      return isOutlineMounted(title)
        ? inSession ?? inFeed : inFeed ?? inSession;
    }, [textOf]);

  /** `onFailed` gets every edit refused so far, each time a batch is. */
  const sendEdits = useCallback((
    edits: readonly TodoEdit[],
    onFailed: (failed: readonly TodoEdit[], error: unknown) => void,
  ): void => {
    const failed: TodoEdit[] = [];
    for (const batch of chunks(edits, MAX_OPS_PER_BATCH)) {
      const fail = (error: unknown) => {
        failed.push(...batch);
        onFailed([...failed], error);
      };
      try {
        send(sync, editOps(batch), titlesOf(batch), fail);
      } catch (e: unknown) {
        fail(e);
      }
    }
  }, [sync]);

  // Runs to its end in the click's own task unless a block must be read.
  const undoEdits = useCallback(async function run(
    edits: readonly TodoEdit[],
  ): Promise<void> {
    if (edits.length === 0) return;
    const again = () => { void run(edits); };
    const read = new Map<BlockUid, string | null>();
    // Again after each read: a draft may have been typed during it.
    for (;;) {
      const unsaved = saveDrafts(titlesOf(edits));
      if (unsaved !== null) {
        show(unsaved, again);
        return;
      }
      const unknown = edits.filter((e) =>
        liveText(e.title, e.uid) === null && !read.has(e.uid));
      if (unknown.length === 0) break;
      try {
        await readTexts(unknown.map((e) => e.uid), read);
      } catch (e: unknown) {
        show(`Undo failed: ${String(e)}`, again);
        return;
      }
    }
    const undone = new Map<TodoEdit, TodoEdit>();
    for (const e of edits) {
      const live = liveText(e.title, e.uid) ?? read.get(e.uid) ?? null;
      const inverse = planUndo(e, live);
      if (inverse !== null) undone.set(inverse, e);
    }
    const inverses = [...undone.keys()];
    if (inverses.length === 0) {
      show(NOTHING_TO_UNDO);
      return;
    }
    const onFailed = (failed: readonly TodoEdit[], error: unknown) => show(
      undoFailureMessage(failed, error),
      () => { void run(failed.flatMap((e) => undone.get(e) ?? [])); });
    const refusal = refusalOf(inverses);
    if (refusal !== null) {
      onFailed(inverses, refusal);
      return;
    }
    if (inverses.length < edits.length) {
      show(`${inverses.length} of ${edits.length} put back.`
        + " The rest have changed since.");
    }
    sendEdits(inverses, onFailed);
  }, [liveText, sendEdits, show]);

  /** Makes `change` to each target that it would alter, as one change. */
  const change = useCallback((targets: readonly TodoEntry[],
                              asked: TodoChange): void => {
    const unsaved = saveDrafts([...new Set(targets.map((t) => t.page_title))]);
    if (unsaved !== null) {
      show(unsaved);
      return;
    }
    const edits = targets.flatMap(({ uid, page_title: title }) => {
      const live = liveText(title, uid);
      return live === null ? []
        : planChange(uid, title, live, asked) ?? [];
    });
    if (edits.length === 0) return;
    const refusal = refusalOf(edits);
    if (refusal !== null) {
      show(refusal);
      return;
    }
    // What Undo puts back: a part that was refused was never changed.
    let made: readonly TodoEdit[] = edits;
    const undo = () => { void undoEdits(made); };
    // Before sending, which can fail at once.
    show(changeMessage(edits, asked, today), undo);
    sendEdits(edits, (failed, error) => {
      made = edits.filter((e) => !failed.includes(e));
      show(failureMessage(failed, error), made.length > 0 ? undo : undefined);
    });
  }, [liveText, sendEdits, undoEdits, show, today]);

  const undoAdd = useCallback(async function run(
    uid: BlockUid, text: string,
  ): Promise<void> {
    const again = () => { void run(uid, text); };
    const onFailed = (error: unknown) =>
      show(`Undo failed: ${String(error)}`, again);
    const read = new Map<BlockUid, string | null>();
    try {
      for (;;) {
        const unsaved = saveDrafts([TODO_PAGE]);
        if (unsaved !== null) {
          show(unsaved, again);
          return;
        }
        if (liveText(TODO_PAGE, uid) !== null || read.has(uid)) break;
        await readTexts([uid], read);
      }
      const live = liveText(TODO_PAGE, uid) ?? read.get(uid) ?? null;
      const under = findNode(sessionBlocks(TODO_PAGE), uid)?.children ?? [];
      if (live === null) show(NOTHING_TO_UNDO);
      else if (live !== text || under.length > 0) show(addKeptMessage(text));
      else send(sync, [deleteAddedOp(uid, text)], [TODO_PAGE], onFailed);
    } catch (e: unknown) {
      onFailed(e);
    }
  }, [sync, liveText, show]);

  /** Adds `line` as a todo at the end of TODO: due today when `due` is left
   * out, undated when it is null. False when nothing was sent, with a notice
   * unless the line was blank. */
  const add = useCallback(async (line: string,
                                 due?: IsoDate | null): Promise<boolean> => {
    if (line.trim() === "") return false;
    const text = planAdd(line, due, today);
    const uid = newUid();
    const refusal = editRefusal(null, [addOp(uid, text, FIRST_ORDER_IDX)], []);
    if (refusal !== null) {
      show(refusal);
      return false;
    }
    const onFailed = (error: unknown) => show(addFailedMessage(text, error));
    const adds = addsOf(sync);
    const mine = adds.turn.then(async () => {
      const key = await readAddKey(adds.last);
      send(sync, [addOp(uid, text, key)], [TODO_PAGE], onFailed);
      adds.last = key;
      show(addMessage(text, today), () => { void undoAdd(uid, text); });
    });
    adds.turn = mine.catch(() => undefined);
    try {
      await mine;
      return true;
    } catch (e: unknown) {
      onFailed(e);
      return false;
    }
  }, [sync, today, show, undoAdd]);

  /** `noticeRef` goes on the element that holds the notice. */
  return { change, add, notice, noticeRef, dismiss };
}
