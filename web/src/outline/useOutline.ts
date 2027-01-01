// pattern: Imperative Shell
// Owns one page's editable outline: block state, focus, the text-op
// debounce, and the wiring between pure edit commands, the op queue, and
// remote websocket batches. All op semantics live in edits.ts / tree.ts.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef,
         useState } from "react";
import { ApiError } from "../api/client";
import type { BlockUid, CanonicalTitle, Sha256Hex } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import type { BlockOp, CreateOp, UpdateTextOp } from "../api/ops";
import { apiPost } from "../api/typedClient";
import { toggleTodo } from "../grammar/todo";
import { findOpTitleViolation, linkedTitleRefusal,
         titleRefusalNotice } from "../replica/titles";
import { assetMarkdown, uploadAsset } from "../sync/assets";
import { useSyncActions, useSyncEditability } from "../sync/SyncProvider";
import { guardUnload } from "../sync/unloadGuard";
import { newBatchId, newUid } from "../uid";
import { PAGE_TEMPLATES } from "../templates/load";
import { firstBlockTexts, NO_TEMPLATES } from "../templates/pageTemplates";
import { FIRST_ORDER_IDX, orderIdxPlus } from "./orderIdx";
import type { DropTarget, OutlineDndApi } from "./dnd";
import { planCommand } from "./command";
import { fileDropNotice, type FileDropPlan, partitionUploadable, planFileDropBlocks,
         planUploadBlocks } from "./fileDrop";
import { backspaceAtStart, deleteSelection, indentBlock, indentSelection,
         moveBlocksTo, moveSelectionDown, moveSelectionUp, moveSubtreeDown,
         moveSubtreeUp, outdentBlock, outdentSelection, revealBlock,
         setCollapsed, setHeading, splitBlock, setViewType,
         spliceUploadedMarkdown, validateOutlineFocus, type EditResult,
         type FocusTarget } from "./edits";
import { goodlinksAttribute, goodlinksCandidates, goodlinksNotice } from "./goodlinks";
import { clearNoticeIf, copyFailedNotice, NO_NOTICES, noticeList, type NoticeKind,
         type NoticeSlots, type OutlineNotice, withNotice } from "./notices";
import type { OutlineHandlers } from "./handlers";
import { localCopyAttribute } from "./localFiles";
import { loadOutlineBlocks } from "./loadOutlineBlocks";
import { substituteMissingDaily } from "./missingPage";
import { planOutlinePaste } from "./paste";
import { applyOps, findNode, hidingAncestors, insertSubtree, removeSubtree,
         visibleNeighbor } from "./tree";
import { extendSelection, needsDeleteConfirmation, pruneSelection,
         selectedUids, startSelection,
         type BlockSelection } from "./blockSelection";
import { keepCaret, takeCaret } from "./keptCaret";
import { moveMark, opsSince, titleSince } from "./knownPages";
import { NO_TREE } from "./outlineState";
import { acquireOutlineSession,
         type OutlineSessionHandle } from "./outlineSessions";
import { dropDraft, setRefusedDraftPending } from "./droppedDrafts";
import { draftSends, openDraft, pendingTextOps,
         type PendingDraft } from "./draft";
import { performRedo, performUndo, recordHistory,
         registerOutlineHistory, releaseUnusedAssets } from "./undoManager";

const TEXT_DEBOUNCE_MS = 500;

export interface Outline {
  blocks: BlockNode[];
  session: OutlineSessionHandle | null;
  ownsEditor: boolean;
  focus: FocusTarget | null;
  selection: BlockSelection | null;
  readOnly: boolean;
  /** Nothing has read the page yet, so `blocks` says nothing about it. */
  unread: boolean;
  /** Why the page could not be read, while what it shows is not up to
   * date. */
  readError: string | null;
  readAgain(): void;
  handlers: OutlineHandlers;
  dnd: OutlineDndApi;
  createFirstBlock(): void;
  /** Expand every collapsed ancestor hiding `uid` (revealBlock); true when
   * that took any ops. Never an undo step: set_collapsed is not inverted. */
  reveal(uid: BlockUid): boolean;
  /** Upload files dragged in from outside the app and create one new block
   * per file at `target`. Resolves once the blocks are in (or nothing was). */
  onDropFiles: (files: File[], target: DropTarget) => Promise<void>;
  /** The notices showing, in render order. The same array until one
   * changes. */
  notices: readonly OutlineNotice[];
  dismissNotice(kind: NoticeKind): void;
}

/** `initial`: what the first mount shows until the session has a tree. A later
 * one is not taken: a page that is read again goes into the session. */
export function useOutline(
  pageTitle: CanonicalTitle,
  initial: BlockNode[],
  confirm: (message: string) => Promise<boolean>,
  editorOwner?: symbol,
): Outline {
  // Actions and editability only, deliberately: `sync` is a dependency of
  // run(), handlers and dnd below, so subscribing to the delivery counters
  // here would rebuild all three — for every mounted Journal day — twice per
  // flushed edit.
  const sync = useSyncActions();
  const { canEdit } = useSyncEditability();
  const [blocks, setBlocks] = useState(initial);
  const [session, setSession] = useState<OutlineSessionHandle | null>(null);
  const [ownsEditor, setOwnsEditor] = useState(false);
  const [focus, setFocus] = useState<FocusTarget | null>(null);
  const [noticeSlots, setNoticeSlots] = useState<NoticeSlots>(NO_NOTICES);
  const setNotice = useCallback((kind: NoticeKind, text: string | null) => {
    setNoticeSlots((s) => withNotice(s, kind, text));
  }, []);
  const notices = useMemo(() => noticeList(noticeSlots), [noticeSlots]);
  const dismissNotice = useCallback(
    (kind: NoticeKind) => setNotice(kind, null), [setNotice]);
  // A live multi-block selection (Shift+Arrow), mutually exclusive with an
  // editing focus: starting one blurs the textarea, focusing a block clears it.
  const [selection, setSelection] = useState<BlockSelection | null>(null);
  const [unread, setUnread] = useState(initial === NO_TREE);
  const [readError, setReadError] = useState<string | null>(null);
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  // run() needs the focus at record time (undo history's focusBefore).
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const sessionRef = useRef<OutlineSessionHandle | null>(null);
  // The page can be renamed elsewhere while it is shown here, and an upload
  // can end after that. What is planned names `pageTitle`, and what leaves
  // this hook goes by titleNow or opsSince.
  const openedAt = useMemo(() => ({ pageTitle, mark: moveMark() }), [pageTitle]).mark;
  const titleNow = useCallback(
    () => titleSince(pageTitle, openedAt), [pageTitle, openedAt]);
  const bootstrapRef = useRef(initial);
  bootstrapRef.current = initial;
  // The only record of unsaved text: a textarea is dirty exactly while this
  // holds a draft for its block (handlers.pendingDraft), and hears when it
  // ends (handlers.subscribeDraftEnd).
  const pendingRef = useRef<PendingDraft | null>(null);
  // What the copy of the pending draft on the device holds: older than the
  // draft when the last write failed.
  const keptRef = useRef<{ text: string; pageTitle: CanonicalTitle } | null>(
    null);
  // Where the pending draft's textarea left its selection when it unmounted
  // without a flush; a textarea remounted over the draft restores it. Only
  // meaningful while that draft is pending, so every flush drops it.
  const draftSelectionRef =
    useRef<{ uid: BlockUid; start: number; end: number } | null>(null);
  const draftEndListenersRef = useRef(new Set<() => void>());
  // This outline's key in the unload guard, and in droppedDrafts.ts's.
  const [unloadOwner] = useState(() => Symbol("outline"));
  // Set each render, below, once flushNow exists.
  const draftAsksRef = useRef<() => boolean>(() => false);
  const endDraft = useCallback(() => {
    pendingRef.current = null;
    keptRef.current = null;
    draftSelectionRef.current = null;
    guardUnload(unloadOwner, null);
    for (const listener of [...draftEndListenersRef.current]) listener();
  }, [unloadOwner]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopTimer = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);
  // The notice a refused draft showed, cleared once a flush gets past it.
  const draftNoticeRef = useRef<string | null>(null);
  // What an undo or redo last said here.
  const historyNoticeRef = useRef<string | null>(null);
  // Set each render, below: what the pending draft needs once the tree has
  // changed under it. The session subscription is wired once per page.
  const treeChangedRef = useRef(() => {});
  /** Tell the unload guard whether the pending draft holds a refused title:
   * after a reload it could come back only as a notice (droppedDrafts.ts). */
  const markRefusedPending = useCallback(() => {
    const pending = pendingRef.current;
    setRefusedDraftPending(unloadOwner, pending !== null
      && pending.text !== pending.base
      && linkedTitleRefusal(pending.text) !== null);
  }, [unloadOwner]);

  // Set below, once flushNow exists. A layout cleanup declared before the
  // session's: React runs an unmounting component's cleanups in declaration
  // order, so the last draft is applied to the shared session, and shows on
  // any other surface of this page, before this outline releases its handle
  // and editor lease to it.
  const flushOnUnmount = useRef(() => {});
  useLayoutEffect(() => () => flushOnUnmount.current(), []);

  useLayoutEffect(() => {
    const handle = acquireOutlineSession(pageTitle, bootstrapRef.current);
    sessionRef.current = handle;
    const adoptShared = () => {
      const { blocks: shared, tree, readError } = handle.getSnapshot();
      setUnread(tree === "unread");
      setReadError(readError);
      blocksRef.current = shared;
      treeChangedRef.current();
      setBlocks(shared);
      setFocus((current) => validateOutlineFocus(current, shared));
      setSelection((current) => pruneSelection(shared, current));
    };
    const unsubscribe = handle.subscribe(adoptShared);
    // Registered as the "editable" kind: the session prefers a page-load or
    // journal-day loader when one is mounted for this title, and reads for
    // this outline still go through the shared missing-daily policy either
    // way (see outlineSessions' LOADER_PRECEDENCE).
    const removeLoader = handle.setAuthoritativeLoader(
      "editable", (source, onBehind) => loadOutlineBlocks(
        pageTitle, substituteMissingDaily, source, onBehind),
    );
    const lease = editorOwner ? handle.claimEditor(editorOwner) : null;
    const updateLease = () => setOwnsEditor(lease?.granted ?? false);
    const unsubscribeLease = lease?.subscribe(updateLease);
    adoptShared();
    setSession(handle);
    updateLease();
    const caret = takeCaret(pageTitle);
    if (caret && (lease?.granted ?? true)) {
      setFocus(validateOutlineFocus(caret, blocksRef.current));
    }
    return () => {
      const { moved } = handle.getSnapshot();
      const focused = focusRef.current;
      const input = document.activeElement;
      if (moved && focused && input instanceof HTMLTextAreaElement) {
        keepCaret(moved.to, { uid: focused.uid, cursor: input.selectionStart });
      }
      unsubscribeLease?.();
      lease?.release();
      unsubscribe();
      removeLoader();
      if (sessionRef.current === handle) sessionRef.current = null;
      handle.release();
    };
  }, [pageTitle, editorOwner]);

  const publishBlocks = useCallback((next: BlockNode[]) => {
    blocksRef.current = next;
    setBlocks(next);
    sessionRef.current?.applyOptimistic(next);
  }, []);

  const noteDraft = useCallback(() => {
    sessionRef.current?.noteDraft(pendingRef.current !== null);
  }, []);

  /** End the pending draft and hand it over for flushing. */
  const takePendingDraft = useCallback((): PendingDraft | null => {
    stopTimer();
    const pending = pendingRef.current;
    if (pending) endDraft();
    return pending;
  }, [endDraft, stopTimer]);

  /** The notice when the pending draft holds a ref whose title the server
   * refuses, else null. Typing judges every ref but the one whose title the
   * caret is in while the flush is held (useBlockDraft.admit), so a draft can
   * hold one by the time it is saved. */
  const draftRefusal = useCallback((): string | null => {
    const pending = pendingRef.current;
    if (!pending) return null;
    const ops = pendingTextOps(pending, blocksRef.current, pageTitle);
    return titleRefusalNotice(findOpTitleViolation(ops)?.reason ?? null);
  }, [pageTitle]);

  /** Make the pending draft's copy on the device what a flush would send, or
   * nothing when it would send nothing. False when it could not be written.
   * It writes only when the copy is out of date, so that the unload guard and
   * every change of the tree can ask, and a write that failed is tried
   * again. */
  const keepDraftCopy = useCallback((): boolean => {
    const pending = pendingRef.current;
    if (!pending) return true;
    const { id, uid, text, base } = pending;
    if (!draftSends(pending, blocksRef.current)) {
      keptRef.current = null;
      sync.forgetDraft(id);
      return true;
    }
    const kept = keptRef.current;
    const now = titleNow();
    if (kept?.text === text && kept.pageTitle === now) return true;
    if (!sync.keepDraft(id, { uid, text, base, pageTitle: now })) return false;
    keptRef.current = { text, pageTitle: now };
    return true;
  }, [sync, titleNow]);

  /** Hand a draft run() refuses to the app-level notice (droppedDrafts.ts)
   * and forget it. Called when it can no longer stay on screen to be fixed,
   * so it neither pins the outline nor is replaced unseen. */
  const dropRefusedDraft = useCallback((notice: string) => {
    const pending = pendingRef.current;
    if (!pending) return;
    keepDraftCopy(); // its last write may have failed, and this is the last
    endDraft();
    stopTimer();
    draftNoticeRef.current = null;
    setNoticeSlots((s) => clearNoticeIf(s, "edit", notice));
    // listed first, so the unload guard is not detached and attached again
    dropDraft({ pageTitle: titleNow(), text: pending.text, notice,
                forget: () => sync.forgetDraft(pending.id) });
    markRefusedPending();
    noteDraft();
  }, [titleNow, sync, markRefusedPending, keepDraftCopy, endDraft,
      stopTimer, noteDraft]);

  /** Drop a refused draft whose block has left the tree or is hidden under
   * a collapsed ancestor: no textarea can show it there. */
  const releaseUnshownDraft = useCallback(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    const blocks = blocksRef.current;
    if (findNode(blocks, pending.uid)
        && hidingAncestors(blocks, pending.uid).length === 0) return;
    const notice = draftRefusal();
    if (notice !== null) dropRefusedDraft(notice);
  }, [draftRefusal, dropRefusedDraft]);
  treeChangedRef.current = () => {
    releaseUnshownDraft();
    keepDraftCopy();
  };

  /** Flush any pending text op, run the command against the flushed tree,
   * apply + enqueue everything in order, then move focus. A draft the
   * server would refuse is never sent. While its block is on screen it
   * stays pending, its textarea dirty, and the command, planned against the
   * tree without it, applies nothing; otherwise it is dropped to the notice
   * and the command goes ahead. */
  const run = useCallback((fn: (b: BlockNode[]) => EditResult,
                           opts?: { freshAssets?: readonly Sha256Hex[] },
  ): boolean => {
    releaseUnshownDraft();
    const draftNotice = draftRefusal();
    if (draftNotice !== null) {
      stopTimer();
      draftNoticeRef.current = draftNotice;
      markRefusedPending();
      setNotice("edit", draftNotice);
      if (opts?.freshAssets && opts.freshAssets.length > 0) {
        releaseUnusedAssets(opts.freshAssets);
      }
      return false;
    }
    const cleared = draftNoticeRef.current;
    if (cleared !== null) {
      draftNoticeRef.current = null;
      setNoticeSlots((s) => clearNoticeIf(s, "edit", cleared));
    }
    const pending = takePendingDraft();
    markRefusedPending();
    const freshAssets = opts?.freshAssets ?? [];
    const plan = planCommand(blocksRef.current, pending, fn, pageTitle,
                             focusRef.current, freshAssets);
    if (plan.verdict.kind !== "none") {
      setNotice("edit",
                plan.verdict.kind === "refused" ? plan.verdict.notice : null);
    }
    // the uploads that made a refused command already stored their files,
    // and no history entry will ever own them
    if (plan.verdict.kind === "refused" && freshAssets.length > 0) {
      releaseUnusedAssets(freshAssets);
    }
    const applied = plan.verdict.kind === "applied";
    if (plan.wireOps.length === 0) {
      if (pending) sync.forgetDraft(pending.id);
      noteDraft();
      return applied;
    }
    const wireOps = opsSince(plan.wireOps, openedAt);
    const write = sync.enqueue(wireOps, ["page", titleNow()], pending?.id);
    const handle = sessionRef.current;
    if (handle) handle.applyLocal(write, wireOps);
    else {
      blocksRef.current = plan.next;
      setBlocks(plan.next);
    }
    if (plan.entry) recordHistory(plan.entry, openedAt);
    if (plan.focus) {
      setSelection(null);
      setFocus(plan.focus);
    }
    noteDraft();
    return applied;
  }, [releaseUnshownDraft, draftRefusal, takePendingDraft, stopTimer, noteDraft,
      markRefusedPending, pageTitle, openedAt, titleNow, sync, setNotice]);

  const edit = useCallback((uid: BlockUid, plan: (node: BlockNode,
                            title: CanonicalTitle) => (CreateOp | UpdateTextOp)[],
  ): boolean =>
    run((b) => {
      const node = findNode(b, uid);
      const ops = node ? plan(node, pageTitle) : [];
      return { blocks: ops.length > 0 ? applyOps(b, ops, pageTitle) : b, ops,
               focus: null };
    }), [run, pageTitle]);

  /** Save the pending draft now. False when run() kept it unsaved, and the
   * caller must then leave the editor on its block. */
  const flushNow = useCallback((): boolean => {
    run((b) => ({ blocks: b, ops: [], focus: null }));
    return pendingRef.current === null;
  }, [run]);

  // The global undo manager needs to flush this outline's draft before
  // undoing, to place focus after a history batch applies here, and to say
  // why one was refused.
  useEffect(() => registerOutlineHistory(pageTitle, {
    flushPending: flushNow,
    applyFocus: (f) => {
      setSelection(null);
      setFocus(f ? validateOutlineFocus(f, blocksRef.current) : null);
    },
    showNotice: (text) => {
      historyNoticeRef.current = text;
      setNotice("edit", text);
    },
    clearNotice: () => {
      const said = historyNoticeRef.current;
      historyNoticeRef.current = null;
      if (said !== null) setNoticeSlots((s) => clearNoticeIf(s, "edit", said));
    },
  }), [pageTitle, flushNow, setNotice]);

  // The page is about to go with a draft pending. One with a copy on the
  // device is left as it is: the page may stay, and a flush could make a page
  // from a half-typed title. Without a copy it is flushed, which sends it to
  // the replica before the page goes, unless something is in its way
  // (storesAtOnce); then the browser asks, and the draft is left as it is.
  draftAsksRef.current = () => {
    if (keepDraftCopy()) return false;
    if (!sync.storesAtOnce()) return true;
    flushNow();
    return false;
  };

  // A hidden tab can be killed without blur ever firing: flush the draft as
  // soon as the tab hides.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushNow();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () =>
      document.removeEventListener("visibilitychange", onVisibility);
  }, [flushNow]);

  // Unmount is the last commit point (the effect is declared above the
  // session's). A flush-held draft (caret mid [[ref / #tag token) has no
  // timer at all, and React delivers no blur for a node it removes, so any
  // navigation that never touches the textarea (App's global Ctrl-Shift-D
  // chord, browser back/forward) would otherwise drop the block's text. An
  // ordinary draft's timer would fire after this outline is gone, too late
  // to reach the session. Deliberately unmount-only: a ref, not a dep, so a
  // changing flushNow identity can't turn this into a mid-edit flush.
  // A draft run() refuses has nowhere left to show, so it goes to the
  // app-level notice.
  flushOnUnmount.current = () => {
    if (flushNow()) return;
    const notice = draftRefusal();
    if (notice !== null) dropRefusedDraft(notice);
  };
  useEffect(() => () => setRefusedDraftPending(unloadOwner, false),
            [unloadOwner]);


  // Unknown target content needs an authoritative tree. The session allocates
  // the read token before the loader dispatches and coalesces same-title reads.
  const refetch = useCallback(() => {
    const handle = sessionRef.current;
    if (!handle) return;
    void handle
      .requestAuthoritative((source, onBehind) => loadOutlineBlocks(
        pageTitle, substituteMissingDaily, source, onBehind))
      .catch(() => undefined); // next resync will repair
  }, [pageTitle]);

  // A draft on another block is flushed before this block's focus or draft
  // takes over. Its textarea may have unmounted with no blur (a remote batch
  // removed the block), and replacing the draft would drop its text.
  const flushOtherDraft = useCallback((uid: BlockUid): boolean => {
    if (pendingRef.current && pendingRef.current.uid !== uid) {
      return flushNow();
    }
    return true;
  }, [flushNow]);

  const scrollToUidRef = useRef<BlockUid | null>(null);
  // Uploads, then places one block per upload with the plan the caller
  // supplies, planned against the tree as it is once the uploads finish:
  // the target may have gone meanwhile.
  const uploadAndPlace = useCallback(async (
    files: readonly File[], rejected: readonly string[],
    plan: (b: BlockNode[], texts: string[], uids: BlockUid[]) => FileDropPlan,
  ): Promise<boolean> => {
    setNotice("upload", null);
    const texts: string[] = [];
    const fresh: Sha256Hex[] = [];
    const failures: string[] = [];
    for (const file of files) {
      try {
        const info = await uploadAsset(file);
        if (!info.existing) fresh.push(info.sha256);
        texts.push(assetMarkdown(info));
      } catch (err) {
        // a failed upload adds no block; the others still land
        const reason = err instanceof Error ? err.message : String(err);
        failures.push(`${file.name}: ${reason}`);
      }
    }
    const notice = fileDropNotice(failures, [...rejected]);
    if (notice !== null) setNotice("upload", notice);
    if (texts.length === 0) return false;
    const uids = texts.map(() => newUid());
    let fallbackUid: BlockUid | null = null;
    const applied = run((b) => {
      const placed = plan(b, texts, uids);
      fallbackUid = placed.fellBack ? placed.firstUid : null;
      return placed.result;
    }, { freshAssets: fresh });
    if (applied && fallbackUid !== null) scrollToUidRef.current = fallbackUid;
    return applied;
  }, [run, setNotice]);
  const handlers = useMemo<OutlineHandlers>(() => ({
    // A draft run() would not save keeps the editor on its block: focus
    // does not move off it (here, onBlurBlock, onArrow, block selection),
    // so the textarea goes on showing it beside the notice.
    onFocusBlock: (uid, cursor) => {
      if (!flushOtherDraft(uid)) return;
      setSelection(null); // focusing a block to edit ends any block selection
      setFocus({ uid, cursor });
    },
    onBlurBlock: (uid) => {
      if (!flushNow()) return;
      // Only clear if this block still owns focus — a structural op may
      // already have moved it (the old textarea's unmount-blur arrives late).
      setFocus((f) => (f?.uid === uid ? null : f));
    },
    onDraftStart: (uid, shown) => {
      if (!flushOtherDraft(uid)) return false;
      pendingRef.current = openDraft(newBatchId(), uid, shown);
      guardUnload(unloadOwner, () => draftAsksRef.current());
      markRefusedPending();
      noteDraft();
      return true;
    },
    onDraftChange: (uid, text, holdFlush) => {
      const pending = pendingRef.current;
      if (pending?.uid !== uid) return;
      pendingRef.current = { ...pending, text };
      // First, and held or not: the page can be killed at any moment.
      keepDraftCopy();
      markRefusedPending();
      stopTimer();
      // held: the caret is mid [[ref / #tag token — autosaving now
      // would create a page from the half-typed title. The draft stays
      // pending; blur, structural edits, undo, tab-hide and navigation
      // (onFlushDraft, below) still flush it.
      if (holdFlush) return;
      timerRef.current = setTimeout(flushNow, TEXT_DEBOUNCE_MS);
    },
    pendingDraft: (uid) => {
      const pending = pendingRef.current;
      if (pending?.uid !== uid) return null;
      const sel = draftSelectionRef.current;
      return { text: pending.text,
               selection: sel?.uid === uid ? { start: sel.start, end: sel.end }
                                           : null };
    },
    subscribeDraftEnd: (listener) => {
      const listeners = draftEndListenersRef.current;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onInputUnmount: (uid, selStart, selEnd) => {
      if (pendingRef.current?.uid !== uid) return;
      draftSelectionRef.current = { uid, start: selStart, end: selEnd };
    },
    // In-editor navigation: the tree asks for the flush before it
    // takes the user off this page, because its own unmount produces no blur.
    // Focus is deliberately left alone — Ctrl-Shift-O only opens the sidebar,
    // and the caret stays in the block the ref was typed in.
    onFlushDraft: flushNow,
    onSplit: (uid, cursor) =>
      run((b) => splitBlock(b, pageTitle, uid, cursor, newUid())),
    onIndent: (uid) => run((b) => indentBlock(b, pageTitle, uid)),
    onOutdent: (uid) => run((b) => outdentBlock(b, pageTitle, uid)),
    onMoveSubtreeUp: (uid) => run((b) => moveSubtreeUp(b, pageTitle, uid)),
    onMoveSubtreeDown: (uid) => run((b) => moveSubtreeDown(b, pageTitle, uid)),
    onBackspaceAtStart: (uid) => run((b) => backspaceAtStart(b, pageTitle, uid)),
    onArrow: (uid, dir) => {
      const to = visibleNeighbor(blocksRef.current, uid,
        dir === "up" || dir === "left" ? "up" : "down");
      if (!to || !flushNow()) return;
      const node = findNode(blocksRef.current, to);
      setSelection(null);
      setFocus({
        uid: to,
        cursor: dir === "right" ? 0 : (node?.text.length ?? 0),
      });
    },
    onToggleCollapsed: (uid, collapsed) =>
      run((b) => setCollapsed(b, pageTitle, uid, collapsed)),
    onSetHeading: (uid, heading) =>
      run((b) => setHeading(b, pageTitle, uid, heading)),
    onSetViewType: (uid, viewType) =>
      run((b) => setViewType(b, pageTitle, uid, viewType)),
    onToggleTodo: (uid) => edit(uid, (n) => {
      const flipped = toggleTodo(n.text);
      return flipped === null ? [] : [{ op: "update_text", uid, text: flipped }];
    }),
    onSetText: (uid, text) => edit(uid, (n) =>
      n.text === text ? [] : [{ op: "update_text", uid, text }]),
    onEditInBlock: edit,
    onFiles: (uid, files) => uploadAndPlace(files, [],
      (b, texts, uids) => planUploadBlocks(b, pageTitle, uid, texts, uids,
                                           focusRef.current?.uid ?? null)),
    onGoodlinks: (uid, cursor) => {
      setNotice("goodlinks", null);
      const url = goodlinksCandidates(blocksRef.current, uid)[0];
      if (!url) {
        setNotice("goodlinks", "No URL nearby");
        return;
      }
      void (async () => {
        let link;
        try {
          link = await apiPost("/api/goodlinks/resolve", { body: { url, save: true } });
        } catch (err) {
          setNotice("goodlinks", err instanceof ApiError
            ? goodlinksNotice(err.status, err.detail) : goodlinksNotice(0));
          return;
        }
        run((b) => {
          const node = findNode(b, uid);
          if (!node) return { blocks: b, ops: [], focus: null };
          // Splice at the recorded offset, clamped, and re-focusing only
          // if this block still owns focus (the pick has already blurred
          // it, so normally it does not).
          const spliced = spliceUploadedMarkdown(node.text, cursor, goodlinksAttribute(link.id));
          const ops: BlockOp[] = [{ op: "update_text", uid, text: spliced.text }];
          const focus = focusRef.current?.uid === uid
            ? { uid, cursor: spliced.selStart } : null;
          return { blocks: applyOps(b, ops, pageTitle), ops, focus };
        });
        if (link.created) setNotice("goodlinks", "Saved to Goodlinks");
      })();
    },
    onLinkLocalFile: (uid, cursor, file) =>
      run((b) => {
        const node = findNode(b, uid);
        if (!node) return { blocks: b, ops: [], focus: null };
        // Same splice as /goodlinks, without the round trip.
        const spliced = spliceUploadedMarkdown(node.text, cursor, localCopyAttribute(file));
        const ops: BlockOp[] = [{ op: "update_text", uid, text: spliced.text }];
        const focus = focusRef.current?.uid === uid
          ? { uid, cursor: spliced.selStart } : null;
        return { blocks: applyOps(b, ops, pageTitle), ops, focus };
      }),
    // Multi-line text paste: one planned batch through run() —
    // flushed draft, optimistic apply, single server batch, single undo entry.
    onPasteOutline: (uid, selStart, selEnd, text) =>
      run((b) => planOutlinePaste(b, pageTitle, uid, selStart, selEnd, text,
                                  newUid)),
    // Multi-block selection (Shift+Arrow). Starting one flushes the current
    // draft and blurs the textarea (focus → null) so the whole run renders
    // read-only while selected.
    onStartBlockSelection: (uid, dir) => {
      if (!flushNow()) return;
      const next = startSelection(blocksRef.current, uid, dir);
      setFocus(null);
      setSelection(next);
    },
    // Ctrl+Cmd+Up/Down in a block: a one-block selection anchored
    // on that block — the "select the whole block" step that further presses
    // then extend. Same flush/blur contract as onStartBlockSelection.
    onSelectBlock: (uid) => {
      if (!flushNow()) return;
      setFocus(null);
      setSelection(startSelection(blocksRef.current, uid, null));
    },
    onExtendBlockSelection: (dir) =>
      setSelection((s) => (s ? extendSelection(blocksRef.current, s, dir) : s)),
    onClearBlockSelection: () => setSelection(null),
    onIndentSelection: () => {
      if (!selection) return;
      run((b) => indentSelection(b, pageTitle, selectedUids(b, selection)));
    },
    onOutdentSelection: () => {
      if (!selection) return;
      run((b) => outdentSelection(b, pageTitle, selectedUids(b, selection)));
    },
    // Shift+Cmd+Arrow while a block selection is active: the pure planner
    // preflights every selected root run and run() keeps the gesture in one
    // optimistic, synced, undoable batch. Selection state remains active.
    onMoveSelectionUp: () => {
      if (!selection) return;
      run((b) => moveSelectionUp(b, pageTitle, selectedUids(b, selection)));
    },
    onMoveSelectionDown: () => {
      if (!selection) return;
      run((b) => moveSelectionDown(b, pageTitle, selectedUids(b, selection)));
    },
    // Backspace/Delete while a block selection is active: delete
    // every selected block as a set, confirming first for a large selection.
    // The confirm goes through the app's own dialog rather than
    // window.confirm, which iPadOS Safari can suppress in standalone mode.
    // The wording must stay truthful: this delete is a normal history entry
    // (undoManager.ts), undoable per tab until reload, not irreversible.
    onDeleteBlockSelection: () => {
      if (!selection) return;
      const uids = selectedUids(blocksRef.current, selection);
      if (uids.length === 0) return;
      void (async () => {
        if (needsDeleteConfirmation(uids.length)
            && !(await confirm(
              `Delete ${uids.length} blocks? Cmd+Z undoes this until you reload.`))) {
          return;
        }
        setSelection(null);
        run((b) => deleteSelection(b, pageTitle, selectedUids(b, selection)));
      })();
    },
    // App-level undo/redo: global history, not per-outline. This outline's
    // draft is flushed first, so a refused one returns false and BlockInput
    // keeps it. performUndo/performRedo flush every other outline's, and when
    // one keeps a refused draft they do nothing and say so here.
    onUndo: () => {
      if (!flushNow()) return false;
      performUndo(sync, (notice) => setNotice("edit", notice));
      return true;
    },
    onRedo: () => {
      if (!flushNow()) return false;
      performRedo(sync, (notice) => setNotice("edit", notice));
      return true;
    },
    onRefusedEdit: (notice) => setNotice("edit", notice),
    onCopyNotice: (text) => setNotice(
      "copy", text === null ? null : copyFailedNotice(text)),
  }), [run, edit, flushNow, flushOtherDraft, stopTimer, markRefusedPending,
      keepDraftCopy, noteDraft,
      unloadOwner, pageTitle, selection, sync, confirm, uploadAndPlace, setNotice]);

  const dnd = useMemo<OutlineDndApi>(() => ({
    title: titleNow,
    flushDraft: flushNow,
    moveTo: (uids, target) => run((b) =>
      moveBlocksTo(b, pageTitle, uids, target.parent_uid, target.order_idx)),
    removeSubtreeLocal: (uid) => {
      flushNow();
      const { tree, node } = removeSubtree(blocksRef.current, uid);
      if (!node) return null;
      publishBlocks(tree);
      setFocus((f) => (f && findNode(tree, f.uid) ? f : null));
      return node;
    },
    insertSubtreeLocal: (node, target) => {
      publishBlocks(insertSubtree(
        blocksRef.current, node, target.parent_uid, target.order_idx));
    },
    refuse: (notice) => setNotice("edit", notice),
  }), [run, flushNow, pageTitle, titleNow, publishBlocks, setNotice]);

  // The first block of a drop or upload that fell back to the end of the
  // page, waiting for the render that puts it in the DOM.
  useEffect(() => {
    const uid = scrollToUidRef.current;
    if (!uid) return;
    const el = document.querySelector(`[data-uid="${CSS.escape(uid)}"]`);
    if (!el) return;
    scrollToUidRef.current = null;
    // Centred, and never focused: focusing shows the raw-markdown textarea
    // instead of the rendered asset.
    el.scrollIntoView({ block: "center" });
  }, [blocks]);

  const onDropFiles = useCallback(async (files: File[], target: DropTarget) => {
    const { accepted, rejected } = partitionUploadable(files);
    await uploadAndPlace(accepted, rejected.map((f) => f.name),
      (b, texts, uids) => planFileDropBlocks(b, pageTitle, target, texts, uids));
  }, [uploadAndPlace, pageTitle]);

  const createFirstBlock = useCallback(() => {
    run((b) => {
      if (b.length > 0) return { blocks: b, ops: [], focus: null };
      const templates = sessionRef.current?.mayTakeTemplate()
        ? PAGE_TEMPLATES : NO_TEMPLATES;
      const seeds = firstBlockTexts(pageTitle, templates)
        .map((text) => ({ uid: newUid(), text }));
      const ops: BlockOp[] = seeds.map(({ uid, text }, i) => ({
        op: "create", uid, page_title: pageTitle, parent_uid: null,
        order_idx: orderIdxPlus(FIRST_ORDER_IDX, i), text }));
      const [first] = seeds;
      return { blocks: applyOps(b, ops, pageTitle), ops,
               focus: { uid: first.uid, cursor: first.text.length } };
    });
  }, [run, pageTitle]);

  // Checked before run(), which would otherwise flush a pending draft for a
  // navigation to a block that is already on screen.
  const reveal = useCallback((uid: BlockUid) => {
    if (hidingAncestors(blocksRef.current, uid).length === 0) return false;
    run((b) => revealBlock(b, pageTitle, uid));
    return true;
  }, [run, pageTitle]);

  return {
    blocks,
    session,
    ownsEditor,
    unread,
    readError,
    readAgain: refetch,
    focus,
    selection,
    // offline editing: the replica persists + renders edits
    readOnly: !canEdit,
    handlers,
    dnd,
    createFirstBlock,
    reveal,
    onDropFiles,
    notices,
    dismissNotice,
  };
}
