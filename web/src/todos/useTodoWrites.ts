// pattern: Imperative Shell
// The writes a list of todos makes: status, date and topic changes. Each goes
// through the op queue, shows at once in an open outline of its page (and in
// every list, through the feed), and leaves this surface's one notice, with
// an Undo. Nothing is held by row, so a notice and its Undo work after the
// todo has left the list.
//
// Each is in the undo history too (outline/undoManager.ts), which outlives
// the surface: a replay speaks on whichever list is on the screen then, and
// with none goes to the Todos page.
//
// A write starts from the block's live text: a mounted outline's, once any
// draft typed there is saved, else the feed's. A block neither knows, such as
// one done and gone from a list of open todos, is read again for its Undo.
import { useCallback, useEffect } from "react";
import type { BlockUid, CanonicalTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { BlockNode, PagePayload } from "../api/payloads";
import { apiGet, replicaGet } from "../api/typedClient";
import { editRefusal } from "../outline/editRefusal";
import { nothingTo } from "../outline/notices";
import { asReplay, type NoticeUndo } from "../outline/ownWrites";
import { peekOutlineSession,
         type WaitingWrite } from "../outline/outlineSessions";
import { readOwnWrites } from "../outline/readOwnWrites";
import { findNode } from "../outline/tree";
import { dropHistory, flushOutlineDrafts, isOutlineMounted, recordHistory,
         showHistoryAt, undoChange, type ListEntry,
         type ListReplay } from "../outline/undoManager";
import { ROUTES } from "../routeMeta";
import { MAX_OPS_PER_BATCH } from "../sync/batchLimits";
import { WriteDiscardedError } from "../sync/opQueue";
import { useSyncActions, type SyncActions } from "../sync/SyncProvider";
import { useWriteNotice } from "../tables/useWriteNotice";
import { useToday } from "../useToday";
import type { TodoEntry } from "./sections";
import { useTodoText } from "./TodoFeedProvider";
import { changeMessage, editOps, failureMessage, planChange, planUndo,
         replayFailureMessage, reversed, undoneMessage, unsavedDraftMessage,
         type TodoChange, type TodoEdit } from "./todoWrites";
import { leaveEditor } from "./useStripHold";

type Kind = "undo" | "redo";
const NAMES = { undo: "Undo", redo: "Redo" } as const;

/** Shows a notice, and gives what takes it down. */
type Show = (message: string, undo?: NoticeUndo) => () => void;
/** `sendEdits` tells of each batch of a replay. */
const undoBy = (run: () => void): NoticeUndo => ({ replays: null, run });

/** The lists on the screen, newest last. */
const lists: Show[] = [];
/** What the next list to come says. */
let waiting: Parameters<Show> | null = null;

/** What a replay says and calls. */
interface Told {
  tell: (...notice: Parameters<Show>) => void;
  /** The same for what the server says later, which must not take the user
   * from what they do by then. */
  tellLate: (...notice: Parameters<Show>) => void;
  /** Once it knows that it will send, and before it does. */
  done: () => void;
  /** For an Undo that sent nothing. */
  again: NoticeUndo;
}

/** Shows a notice on the newest list; with none on the screen, on the next
 * to come. */
const say: Show = (...notice) => {
  const show = lists.at(-1);
  if (show) return show(...notice);
  waiting = notice;
  return () => { if (waiting === notice) waiting = null; };
};

/** `/api/block-refs` refuses more. */
const UIDS_PER_READ = 50;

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

type BlockTexts = Pick<PagePayload, "block_ref_texts">;

/** The blocks' texts once the server has `write`. A todo that it creates is
 * not among them, but the feed has that one's text. */
function withWrite(answer: BlockTexts, { ops }: WaitingWrite): BlockTexts {
  const texts = { ...answer.block_ref_texts };
  for (const op of ops) {
    if (op.op === "delete") delete texts[op.uid];
    else if (op.op === "update_text" && op.uid in texts) {
      texts[op.uid] = { ...texts[op.uid], text: op.text };
    }
  }
  return { block_ref_texts: texts };
}

/** Sets the stored text of each block in `texts`, null for one that is
 * gone. */
async function readTexts(
  blocks: readonly Pick<TodoEdit, "uid" | "title">[],
  texts: Map<BlockUid, string | null>,
): Promise<void> {
  for (const some of chunks(blocks, UIDS_PER_READ)) {
    const args = { query: { uids: some.map((b) => b.uid).join(",") } };
    const found = await readOwnWrites<BlockTexts>(some.map((b) => b.title),
      async (source) => {
        if (source === "server") return apiGet("/api/block-refs", args);
        let behind = false;
        const local = await replicaGet(
          (until) => { behind = until !== "offline"; }, "/api/block-refs",
          args);
        // One that it lacks may not be gone, but not have reached it yet.
        // Offline nothing knows better.
        const lacks = some.some((b) => !local?.block_ref_texts[b.uid]);
        return behind && lacks ? null : local;
      }, withWrite);
    for (const { uid } of some) {
      texts.set(uid, found?.block_ref_texts[uid]?.text ?? null);
    }
  }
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

  useEffect(() => {
    lists.push(show);
    if (waiting) show(...waiting);
    waiting = null;
    return () => { lists.splice(lists.indexOf(show), 1); };
  }, [show]);

  /** Puts a change in the history and shows `message`, with its Undo.
   * `undone` is for a list other than the one it was made on. `tellLate` is
   * for what the server says of the change itself, and `untell` for a change
   * that the user discarded. */
  const record = useCallback((
    message: string, undone: () => string,
    replay: (kind: Kind, told: Told) => Promise<ListReplay>,
  ): { entry: ListEntry; tellLate: Told["tell"]; untell: () => void } => {
    const entry: ListEntry = {
      freshAssets: [],
      replay: (kind) => {
        takeDown();
        // A strip stands still, notice and all, while a line is edited.
        leaveEditor();
        // To the Todos page, but not from where the user went meanwhile.
        const go = lists.length === 0;
        const tell: Told["tell"] = (...notice) => {
          tellLate(...notice);
          if (go && lists.length === 0) showHistoryAt(ROUTES.todos);
        };
        return replay(kind, {
          tell, tellLate,
          done: () => {
            if (kind === "redo") tell(message, undo);
            else if (lists.at(-1) !== show) tell(undone());
          },
          again: undo,
        });
      },
    };
    const undo = undoBy(() => undoChange(entry));
    const tellLate: Told["tell"] = (...notice) => {
      takeDown = say(...notice);
    };
    recordHistory(entry);
    let takeDown = show(message, undo);
    return { entry, tellLate, untell: () => takeDown() };
  }, [show]);

  const liveText = useCallback(
    (title: CanonicalTitle, uid: BlockUid): string | null => {
      const inSession = findNode(sessionBlocks(title), uid)?.text ?? null;
      const inFeed = textOf(uid);
      return isOutlineMounted(title)
        ? inSession ?? inFeed : inFeed ?? inSession;
    }, [textOf]);

  /** `onFailed` gets every edit refused so far, each time a batch is.
   * `undone` has the edit that each of a replay's undoes. */
  const sendEdits = useCallback((
    edits: readonly TodoEdit[],
    onFailed: (failed: readonly TodoEdit[], error: unknown) => void,
    undone?: ReadonlyMap<TodoEdit, TodoEdit>,
  ): void => {
    const failed: TodoEdit[] = [];
    for (const batch of chunks(edits, MAX_OPS_PER_BATCH)) {
      const fail = (error: unknown) => {
        failed.push(...batch);
        onFailed([...failed], error);
      };
      try {
        const run = () => send(sync, editOps(batch), titlesOf(batch), fail);
        if (undone) {
          asReplay(editOps(batch.map((e) => reversed(undone.get(e)!))), run);
        } else run();
      } catch (e: unknown) {
        fail(e);
      }
    }
  }, [sync]);

  /** Undoes `edits`, which for a redo are the reversed ones, and gives
   * `onSent` what that did. Runs to its end in the key press's or click's own
   * task unless a block must be read. */
  const undoEdits = useCallback(async function run(
    edits: readonly TodoEdit[], kind: Kind, told: Told,
    onSent: (did: readonly TodoEdit[]) => void = () => undefined,
  ): Promise<ListReplay> {
    const { tell, tellLate, done, again } = told;
    // A notice has no Redo to offer.
    const retry = (undo: NoticeUndo) => kind === "undo" ? undo : undefined;
    const read = new Map<BlockUid, string | null>();
    // Again after each read: a draft may have been typed during it.
    for (;;) {
      const unsaved = saveDrafts(titlesOf(edits));
      if (unsaved !== null) {
        tell(unsaved, retry(again));
        return "kept";
      }
      const unknown = edits.filter((e) =>
        liveText(e.title, e.uid) === null && !read.has(e.uid));
      if (unknown.length === 0) break;
      try {
        await readTexts(unknown, read);
      } catch (e: unknown) {
        tell(`${NAMES[kind]} failed: ${String(e)}`, retry(again));
        return "kept";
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
      tell(nothingTo(kind));
      return "gone";
    }
    const onFailed = (failed: readonly TodoEdit[], error: unknown) => {
      if (error instanceof WriteDiscardedError) return;
      const some = failed.flatMap((e) => undone.get(e) ?? []);
      const more = undoBy(() => {
        void run(some, kind,
                 { tell, tellLate, done: () => undefined, again: more });
      });
      tellLate(replayFailureMessage(NAMES[kind], failed, error), retry(more));
    };
    const refusal = refusalOf(inverses);
    if (refusal !== null) {
      tell(replayFailureMessage(NAMES[kind], inverses, refusal), retry(again));
      return "kept";
    }
    if (inverses.length < edits.length) {
      tell(`${inverses.length} of ${edits.length} put back.`
        + " The rest have changed since.");
    } else done();
    onSent(inverses);
    sendEdits(inverses, onFailed, undone);
    return "sent";
  }, [liveText, sendEdits]);

  /** Makes `change` to each target that it would alter, as one change. */
  const change = useCallback((targets: readonly TodoEntry[],
                              asked: TodoChange): void => {
    const unsaved = saveDrafts([...new Set(targets.map((t) => t.page_title))]);
    if (unsaved !== null) {
      show(unsaved);
      return;
    }
    const edits = targets.flatMap(({ uid, page_title: title }) => {
      // A list can still show a block that is gone, and the tab still have
      // the text it had when its page was last open.
      const gone = textOf(uid) === null && !isOutlineMounted(title);
      const live = gone ? null : liveText(title, uid);
      return live === null ? []
        : planChange(uid, title, live, asked) ?? [];
    });
    if (edits.length === 0) return;
    const refusal = refusalOf(edits);
    if (refusal !== null) {
      show(refusal);
      return;
    }
    // What Undo puts back: a part that was refused was never changed. After a
    // replay, what that did, so that the next one gives back what it found.
    let made: readonly TodoEdit[] = edits;
    // Before sending, which can fail at once.
    const { entry, tellLate, untell } = record(
      changeMessage(edits, asked, today), () => undoneMessage(made),
      (kind, told) => undoEdits(
        kind === "undo" ? made : made.map(reversed), kind, told,
        (did) => { made = kind === "undo" ? did.map(reversed) : did; }));
    sendEdits(edits, (failed, error) => {
      made = edits.filter((e) => !failed.includes(e));
      if (made.length === 0) dropHistory(entry);
      if (error instanceof WriteDiscardedError) {
        untell();
        return;
      }
      tellLate(failureMessage(failed, error), made.length > 0
        ? undoBy(() => undoChange(entry)) : undefined);
    });
  }, [liveText, textOf, sendEdits, undoEdits, record, show, today]);

  /** `noticeRef` goes on the element that holds the notice. */
  return { change, notice, noticeRef, dismiss };
}
