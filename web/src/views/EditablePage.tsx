// pattern: Imperative Shell
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { BlockUid, CanonicalTitle } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import { EditableBlockTree } from "../components/EditableBlockTree";
import { TableOfContents } from "../components/TableOfContents";
import { firstTocUid, tocEntries } from "../components/tocEntries";
import { FloatingTocContext, TocFloatRoomContext } from "../contexts";
import { useDnd } from "../dnd/DndContext";
import { useDropZone } from "../dnd/useDropZone";
import type { DropTarget } from "../outline/dnd";
import { noticeOf, type NoticeKind } from "../outline/notices";
import { selectionDragUids } from "../outline/blockSelection";
import { subtreeHeight } from "../outline/depthCap";
import { isOutlineEditorActive } from "../outline/outlineSessions";
import { findNode, hidingAncestors } from "../outline/tree";
import { useConfirm } from "../components/ConfirmDialog";
import { useRoomForNotice } from "../components/useRoomForNotice";
import { DismissibleNotice } from "../components/DismissibleNotice";
import { useOutline } from "../outline/useOutline";
import { PAGE_TEMPLATES } from "../templates/load";
import { templateFor } from "../templates/pageTemplates";

const NOTICE_CLASSES: Partial<Record<NoticeKind, string>> =
  { copy: "copy-notice", edit: "edit-notice" };

/** One editable outline (a page body or a journal day).
 *
 * A page can be mounted more than once in the same tab (main pane plus a
 * sidebar panel, or two panels on the same title): each mount would run its
 * own useOutline instance, but the websocket only dedupes a batch as "our
 * own echo" once per tab (see sync/SyncProvider), not per instance — so a
 * second live editor would never learn about edits flushed through the
 * first, and the two would silently diverge. A per-title session shares each
 * flushed tree and grants exactly one editor lease after commit. */
export function EditablePage({ title, initial, stamps = false, refCounts, reveal,
                              revealNavigation, onRevealed, seedTemplate = false,
                              onSeedTemplateHandled, floatToc = false }: {
  title: CanonicalTitle;
  initial: BlockNode[];
  /** Show the last-changed margin column. Only the main-pane
   * PageView passes this; the journal scroll and sidebar panels omit it. */
  stamps?: boolean;
  /** Incoming ((uid)) reference counts, threaded straight to the
   * tree exactly like `stamps`. */
  refCounts?: Record<string, number>;
  /** A navigation target (a #uid, a sidebar panel's shift-clicked uid):
   * every collapsed ancestor hiding it is expanded, persisted like any
   * toggle, and `onRevealed` fires once the uncovered rows have rendered,
   * so the caller's useScrollFlashTarget can find the row. A new
   * `revealNavigation` (the router's location key) reveals the same uid
   * again after the reader has collapsed it. */
  reveal?: BlockUid | null;
  revealNavigation?: unknown;
  onRevealed?: () => void;
  /** Search create or a followed link opened this page: once the outline is
   * editable, an empty page with a template seeds it, as the start-writing
   * click does, unless it may lack blocks (outlineState's mayTakeTemplate).
   * `onSeedTemplateHandled` then fires, seeded or not, so the host drops the
   * marker and no later mount (reload, back, a re-shown sidebar) seeds
   * again. */
  seedTemplate?: boolean;
  onSeedTemplateHandled?: () => void;
  /** Float the first {{toc}} beside the outline while App reports room
   * for it (TocFloatRoomContext). Only the main-pane PageView passes this;
   * the journal scroll and sidebar panels keep the card in place. */
  floatToc?: boolean;
}) {
  const ownerRef = useRef(Symbol(`editor:${title}`));
  // useOutline acquires and claims in one layout effect. That keeps render
  // pure, makes the initial render a safe fallback, and avoids an intermediate
  // committed fallback DOM after the lease is already available.
  const { confirm, dialog } = useConfirm();
  const outline = useOutline(title, initial, confirm, ownerRef.current);
  const ownsEditor = outline.ownsEditor;
  // Set by the tree when the /link-local-file picker chunk fails to load.
  const [pickerNotice, setPickerNotice] = useState<string | null>(null);

  // Only the editor can emit the expansion. A read-only outline (sync cannot
  // edit), or the fallback mount of a title already open elsewhere in the
  // tab, leaves a hidden target hidden and the caller's scroll a no-op. Each
  // navigation is revealed once: a later change of lease or editability must
  // not re-expand what the reader has collapsed since.
  const canReveal = ownsEditor && !outline.readOnly;
  const revealOutline = outline.reveal;
  const revealedRef = useRef<{ uid: BlockUid; navigation: unknown } | null>(null);
  const awaitingRevealRef = useRef<BlockUid | null>(null);
  useEffect(() => {
    if (!reveal || !canReveal) return;
    const last = revealedRef.current;
    if (last?.uid === reveal && last.navigation === revealNavigation) return;
    revealedRef.current = { uid: reveal, navigation: revealNavigation };
    if (revealOutline(reveal)) awaitingRevealRef.current = reveal;
  }, [reveal, revealNavigation, canReveal, revealOutline]);
  // The expansion lands in a later render than the one that ran it; this
  // effect runs after the commit that put the uncovered rows in the DOM.
  useEffect(() => {
    const uid = awaitingRevealRef.current;
    if (!uid || hidingAncestors(outline.blocks, uid).length > 0) return;
    awaitingRevealRef.current = null;
    onRevealed?.();
  }, [outline.blocks, onRevealed]);

  const dnd = useDnd();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const blocksRef = useRef(outline.blocks);
  blocksRef.current = outline.blocks;
  // Stable identity: a fresh arrow every render would rebuild useDropZone's
  // `process` (dep `getBlocks`) on every render, making that memoization
  // inert even though the ref read below is always current regardless.
  const getBlocks = useCallback(() => blocksRef.current, []);
  const seededRef = useRef(false);
  const createFirstBlock = outline.createFirstBlock;
  const session = outline.session;
  // A mount waiting for the editor drops the marker unused: seeding later,
  // when the other mount closes, would rewrite a template the reader may
  // have undone there. `session` is set in the same commit as the lease
  // claim, so this effect runs once the claim's outcome is known.
  useEffect(() => {
    if (!seedTemplate || seededRef.current) return;
    const editorWaiting = session !== null && !ownsEditor
      && isOutlineEditorActive(title);
    if (!canReveal && !editorWaiting) return;
    seededRef.current = true;
    if (canReveal && blocksRef.current.length === 0
        && templateFor(title, PAGE_TEMPLATES) !== null
        && session?.mayTakeTemplate()) {
      createFirstBlock();
    }
    onSeedTemplateHandled?.();
  }, [seedTemplate, canReveal, session, ownsEditor, title, createFirstBlock,
      onSeedTemplateHandled]);

  const uploadOutlineFiles = outline.onDropFiles;
  const onDropFiles = useCallback((files: File[], target: DropTarget) => {
    void uploadOutlineFiles(files, target);
  }, [uploadOutlineFiles]);
  const { indicator, zoneProps } = useDropZone(
    title, getBlocks, containerRef, onDropFiles);

  useEffect(() => {
    if (!ownsEditor) return undefined;
    const registration = dnd.registerOutline(title, outline.dnd);
    return registration.accepted ? registration.unregister : undefined;
  }, [dnd, title, outline.dnd, ownsEditor]);

  const onDragStartBlock = useCallback((uid: BlockUid) => {
    if (!ownsEditor || outline.readOnly) return;
    // Grabbing a block inside an active multi-block selection drags the
    // whole selection; grabbing any other block drags just it.
    const group = outline.selection
      ? selectionDragUids(blocksRef.current, outline.selection, uid) : null;
    const roots = group && group.length > 1 ? group : [uid];
    const height = Math.max(0, ...roots.map((root) => {
      const node = findNode(blocksRef.current, root);
      return node ? subtreeHeight(node) : 0;
    }));
    dnd.startDrag(group && group.length > 1
      ? { kind: "blocks", uid, pageTitle: title, uids: group, height }
      : { kind: "blocks", uid, pageTitle: title, height });
  }, [ownsEditor, outline.readOnly, outline.selection, dnd, title]);
  // The tree hands this object to every row, so a fresh literal per render
  // would defeat EditableBlock's memo — one Journal day's worth of wasted
  // rows per mounted day, on any re-render.
  const onDragEndBlock = useCallback(() => dnd.endDrag(), [dnd]);
  const handlers = useMemo(
    () => ({ ...outline.handlers, onDragStartBlock, onDragEndBlock }),
    [outline.handlers, onDragStartBlock, onDragEndBlock]);

  useRoomForNotice(containerRef,
                   ownsEditor ? noticeOf(outline.notices, "edit") : null);

  const tocRoom = useContext(TocFloatRoomContext);
  const floatingToc = floatToc && tocRoom ? firstTocUid(outline.blocks) : null;
  const floatingEntries = useMemo(
    () => floatingToc === null ? null : tocEntries(outline.blocks, floatingToc),
    [outline.blocks, floatingToc]);

  return (
    <div ref={containerRef}
         className={ownsEditor ? "outline-drop-zone" : undefined}
         style={ownsEditor ? { position: "relative" } : undefined}
         {...(ownsEditor && !outline.readOnly ? zoneProps : {})}>
      {ownsEditor && outline.notices.map((notice) => (
        <DismissibleNotice key={notice.kind} tone={notice.tone}
                           className={NOTICE_CLASSES[notice.kind]}
                           onDismiss={() => outline.dismissNotice(notice.kind)}>
          {notice.text}
        </DismissibleNotice>
      ))}
      {ownsEditor && pickerNotice && (
        <DismissibleNotice tone="status" onDismiss={() => setPickerNotice(null)}>
          {pickerNotice}
        </DismissibleNotice>
      )}
      {outline.readError !== null && (
        <p className="error">
          Could not load "{title}": {outline.readError}{" "}
          <button className="btn-secondary" onClick={outline.readAgain}>
            Try again
          </button>
        </p>
      )}
      {outline.unread ? (
        outline.readError === null && <p className="loading">Loading…</p>
      ) : outline.blocks.length === 0 && ownsEditor ? (
        <div className="empty-drop-zone">
          <button className="empty-page" disabled={outline.readOnly}
                  onClick={() => outline.createFirstBlock()}>
            Click to start writing…
          </button>
        </div>
      ) : (
        <FloatingTocContext.Provider value={floatingToc}>
          {/* One wrapper whether or not the toc floats: swapping the
              element type here would remount every row, reloading embeds. */}
          <div className={floatingEntries === null ? undefined : "outline-with-toc"}>
            <EditableBlockTree blocks={outline.blocks} focus={outline.focus}
                               selection={outline.selection} handlers={handlers}
                               readOnly={outline.readOnly || !ownsEditor}
                               fallback={!ownsEditor} stamps={stamps}
                               refCounts={refCounts}
                               onPickerNotice={setPickerNotice} />
            {floatingEntries !== null && (
              <aside className="toc-float">
                <TableOfContents entries={floatingEntries} />
              </aside>
            )}
          </div>
        </FloatingTocContext.Provider>
      )}
      {ownsEditor && indicator && (
        <div className="drop-indicator"
             style={{ top: indicator.top, left: indicator.left }} />
      )}
      {dialog}
    </div>
  );
}
