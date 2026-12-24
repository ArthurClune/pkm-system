// pattern: Imperative Shell
// The outliner: the read-side rendering of the block tree, the bullet menu,
// the tree-owned upload input, and the keyboard of a multi-block selection
// (which has no focused textarea to own it). The focused block's live
// textarea is BlockInput.tsx. Every semantic decision is delegated — key
// meanings to outline/keyboardPolicy.ts, mutations to the OutlineHandlers
// port (implemented by useOutline).
import { memo, useCallback, useEffect, useMemo, useRef,
         useState, type ComponentType } from "react";
import type { BlockUid } from "../api/brands";
import type { HeadingLevel } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import type { FocusTarget } from "../outline/edits";
import type { OutlineHandlers } from "../outline/handlers";
import { BlockEditContext, RootBlocksContext } from "../contexts";
import { copyText } from "../copyText";
import { isEditableTarget, isInTableIsland } from "../editableTarget";
import { withDue } from "../grammar/todo";
import { tokenizeBlock } from "../grammar/tokenize";
import { BLOCK_DRAG_TYPE } from "../outline/dnd";
import { decideSelectionKey } from "../outline/keyboardPolicy";
import { selectedUids, selectionText,
         type BlockSelection } from "../outline/blockSelection";
import { ancestorChain, findNode, hidesChildren } from "../outline/tree";
import { roamTable } from "../outline/roamTableRows";
import { formatStamp, formatStampTitle, stampBand,
         stampTs } from "../outline/blockStamps";
import type { LocalFile } from "../outline/localFiles";
import { BlockInput } from "./BlockInput";
import { BlockMenu } from "./BlockMenu";
import { BlockRefBacklinksPopover } from "./BlockRefBacklinksPopover";
import { InlineSegments } from "./InlineSegments";
import { lazyLoader } from "./lazyComponent";
import { RoamTable } from "./roamTable";
import { TocBlock } from "./TableOfContents";
import { quoteContent } from "./blockPresentation";
import { effectiveChildView, type EffectiveBlockView } from "./blockView";
import { isTocMacro } from "./tocEntries";

type PickerComponent = ComponentType<{
  onPick: (file: LocalFile) => void;
  onClose: () => void;
}>;

const PICKER_LOAD_FAILED = "Couldn't load the file picker; try again";

// Loaded on first use so the picker and fzf, which only it reaches, stay out
// of the entry chunk.
const loadPicker = lazyLoader(() => import("./LocalFilePicker").then((m) => m.LocalFilePicker));

interface TreeProps {
  blocks: BlockNode[];
  focus: FocusTarget | null;
  // The live multi-block selection, if any. Optional so simple render sites
  // (and tests) that don't exercise selection can omit it.
  selection?: BlockSelection | null;
  handlers: OutlineHandlers;
  readOnly: boolean;
  fallback?: boolean;
  /** Render the last-changed margin column. A PROP, never a
   * context read: only PageView passes it, which is exactly what keeps the
   * journal scroll and sidebar panels bare. */
  stamps?: boolean;
  /** Incoming ((uid)) reference counts. Payload-fresh, like
   * block_ref_texts: PageView and Journal pass it; sidebar panels stay bare. */
  refCounts?: Record<string, number>;
  /** Where the /link-local-file picker reports a failed chunk load (and
   * clears it on the next request); the page renders it in its notice slot,
   * like the /goodlinks outcome. Pass a stable function. */
  onPickerNotice?: (notice: string | null) => void;
}

export function EditableBlockTree({ blocks, focus, selection = null, handlers,
                                    readOnly, fallback = false,
                                    stamps = false,
                                    refCounts = undefined,
                                    onPickerNotice }: TreeProps) {
  const treeRef = useRef<HTMLDivElement | null>(null);
  // One instant for the whole tree, so two rows a millisecond either side of
  // a band edge can't be tinted inconsistently within a single paint. Re-read
  // only when the tree itself changes: every row takes it as a prop, so a
  // fresh Date.now() per render would defeat their memo — and the
  // bands are hours wide, while a new tree is exactly when a stamp moves.
  const nowRef = useRef(0);
  const nowBlocksRef = useRef<BlockNode[] | null>(null);
  if (nowBlocksRef.current !== blocks) {
    nowBlocksRef.current = blocks;
    nowRef.current = Date.now();
  }
  const nowMs = nowRef.current;
  // The /upload file picker: owned by the tree root, not the
  // focus-scoped BlockInput. The pick blurs the block itself before opening
  // the dialog (not relying on the native dialog to do it), which
  // unmounts BlockInput while the dialog is still open; a picker-owned input
  // would be detached from the DOM by the time the user picks a file, so its
  // change event would never dispatch. This one input is shared across every
  // block, with the pending target recorded here.
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadTargetRef = useRef<BlockUid | null>(null);
  const requestUpload = useCallback((uid: BlockUid) => {
    uploadTargetRef.current = uid;
    fileInputRef.current?.click();
  }, []);
  const onPickUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ""; // let the same file be picked again later
    const target = uploadTargetRef.current;
    uploadTargetRef.current = null;
    if (files.length === 0 || !target) return;
    void handlers.onFiles(target, files);
  };
  // The /link-local-file picker: tree-owned for the same reason as the upload
  // input (the pick blurs, and so unmounts, the block's BlockInput). State,
  // not a ref, because the open picker renders from it.
  const [localFileTarget, setLocalFileTarget] = useState<{
    uid: BlockUid; at: number;
  } | null>(null);
  const [Picker, setPicker] = useState<PickerComponent | null>(null);
  // Bumped by every request and cancel, so a load that settles after the user
  // gave up neither opens the picker nor shows a notice.
  const localFileRequest = useRef(0);
  const requestLocalFile = useCallback((uid: BlockUid, at: number) => {
    const request = ++localFileRequest.current;
    onPickerNotice?.(null);
    setLocalFileTarget({ uid, at });
    loadPicker().then(
      (component) => setPicker(() => component),
      () => {
        if (request !== localFileRequest.current) return;
        setLocalFileTarget(null);
        onPickerNotice?.(PICKER_LOAD_FAILED);
      },
    );
  }, [onPickerNotice]);
  const closeLocalFile = useCallback(() => {
    localFileRequest.current++;
    setLocalFileTarget(null);
  }, []);
  // The picker's own Escape handling only exists once it has mounted.
  const loadingLocalFile = localFileTarget !== null && Picker === null;
  useEffect(() => {
    if (!loadingLocalFile) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closeLocalFile();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [loadingLocalFile, closeLocalFile]);
  const pickLocalFile = useCallback((file: LocalFile) => {
    if (localFileTarget) {
      handlers.onLinkLocalFile(localFileTarget.uid, localFileTarget.at, file);
    }
    setLocalFileTarget(null);
  }, [handlers, localFileTarget]);
  // A target left set while editing is off would reopen the picker uninvited
  // when editing returns.
  const editingOff = fallback || readOnly;
  useEffect(() => {
    if (!editingOff) return;
    localFileRequest.current++;
    setLocalFileTarget(null);
  }, [editingOff]);
  // Bullet context menu; one per tree, anchored at the pointer.
  const [menu, setMenu] = useState<{
    uid: BlockUid;
    x: number;
    y: number;
    viewMode: EffectiveBlockView;
    trigger: HTMLElement;
  } | null>(null);
  // The badge's references popover; one per tree, anchored at
  // the badge that opened it. Renders in fallback trees too -- read-only
  // navigation to a referencing block is fine even where editing isn't.
  const [refPopover, setRefPopover] = useState<{
    uid: BlockUid; x: number; y: number;
  } | null>(null);
  // Both sets are memoised on what they are derived from, not rebuilt per
  // render: they are props of every row, so a fresh Set would re-render the
  // whole tree.
  const selected = useMemo(() => (!fallback && selection
    ? new Set(selectedUids(blocks, selection)) : EMPTY_SET),
    [blocks, selection, fallback]);
  // The focused block and its ancestors, walked ONCE for the whole tree. Each
  // row asks "is the focus inside my subtree?" to decide whether a table block
  // shows its table or its raw editable rows; asking by walking its own
  // subtree cost the tree a pass per row on every keystroke's re-render.
  const focusUid = focus?.uid ?? null;
  const focusChain = useMemo(() => (!fallback && focusUid !== null
    ? new Set(ancestorChain(blocks, focusUid)) : EMPTY_SET),
    [blocks, focusUid, fallback]);
  const closeMenu = () => {
    menu?.trigger.focus();
    setMenu(null);
  };
  // Row props, so they must survive a re-render like the sets above.
  const openMenu = useCallback((uid: BlockUid, x: number, y: number,
                                viewMode: EffectiveBlockView,
                                trigger: HTMLElement) =>
    setMenu({ uid, x, y, viewMode, trigger }), []);
  const openRefPopover = useCallback((uid: BlockUid, x: number, y: number) =>
    setRefPopover({ uid, x, y }), []);

  // When a block selection is active there is no focused textarea, so the tree
  // container itself takes focus and owns the keyboard (extend / copy / clear).
  useEffect(() => {
    if (selection) treeRef.current?.focus();
  }, [selection]);

  // Like BlockInput's, this keydown only executes: what the key MEANS while a
  // selection is active — including which branches are read-only-gated — is
  // decideSelectionKey's, in the policy core. Anything it doesn't claim is
  // left uncancelled for the platform. Portalled surfaces (BlockMenu, the
  // ref popover, the local-file picker) sit outside the tree's DOM but
  // inside its React tree, so their keys bubble here and are not selection
  // commands. Nor are keys typed into a field inside a block, or anywhere
  // in a table (a focused cell, its editor, the filter): a click there
  // leaves the selection standing, and Cmd-Backspace, Shift-Cmd-Arrow or
  // Cmd-C there would act on the selected blocks.
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (fallback || !selection) return;
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (isEditableTarget(e.target) || isInTableIsland(e.target)) return;
    const decision = decideSelectionKey({
      key: e.key,
      metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey,
      shiftKey: e.shiftKey,
      readOnly,
    });
    if (decision.type === "none") return;
    e.preventDefault();
    switch (decision.type) {
      case "indent-selection":
        handlers.onIndentSelection();
        return;
      case "outdent-selection":
        handlers.onOutdentSelection();
        return;
      case "move-selection":
        if (decision.dir === "up") handlers.onMoveSelectionUp();
        else handlers.onMoveSelectionDown();
        return;
      case "extend-selection":
        handlers.onExtendBlockSelection(decision.dir);
        return;
      case "copy-selection":
        void copyAndReport(handlers, selectionText(blocks, selection));
        return;
      case "clear-selection":
        handlers.onClearBlockSelection();
        return;
      case "delete-selection":
        handlers.onDeleteBlockSelection();
        return;
      case "focus-selection-head":
        handlers.onFocusBlock(selection.head, 0);
        return;
      default: {
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
  };

  return (
    <div className="block-tree" ref={treeRef}
         tabIndex={selection ? -1 : undefined} onKeyDown={onKeyDown}>
      {/* The whole tree, for the one row kind that has to see past its own
          node: a {{toc}} block listing the page's headings. A
          context, not a prop, so the rows themselves keep the props they
          had and their memo is untouched. */}
      <RootBlocksContext.Provider value={blocks}>
        {blocks.map((b, index) => (
          <EditableBlock key={b.uid} node={b} focus={focus} selected={selected}
                         focusChain={focusChain}
                         handlers={handlers} readOnly={readOnly}
                         fallback={fallback} onRequestUpload={requestUpload}
                         onRequestLocalFile={requestLocalFile}
                         viewMode="document" number={index + 1}
                         openMenuUid={menu?.uid ?? null}
                         stamps={stamps} nowMs={nowMs} refCounts={refCounts}
                         onOpenMenu={openMenu}
                         onOpenRefPopover={openRefPopover} />
        ))}
      </RootBlocksContext.Provider>
      {!fallback && !readOnly && (
        <input ref={fileInputRef} type="file" multiple
               className="upload-input" aria-label="Upload file"
               accept={"image/*,application/pdf,text/plain,text/markdown,"
                 + "text/csv,application/json,.doc,.docx,.xls,.xlsx,.ppt,.pptx"}
               onChange={onPickUpload} />
      )}
      {!editingOff && localFileTarget && Picker && (
        <Picker onPick={pickLocalFile} onClose={closeLocalFile} />
      )}
      {!fallback && menu && (
        <BlockMenu x={menu.x} y={menu.y} onClose={closeMenu}
          items={blockMenuItems(
            menu.uid,
            findNode(blocks, menu.uid)?.heading ?? null,
            menu.viewMode,
            handlers,
            readOnly,
          )} />
      )}
      {refPopover && (
        <BlockRefBacklinksPopover uid={refPopover.uid}
          x={refPopover.x} y={refPopover.y}
          onClose={() => setRefPopover(null)} />
      )}
    </div>
  );
}

async function copyAndReport(handlers: OutlineHandlers, text: string) {
  handlers.onCopyNotice(null);
  if (!(await copyText(text))) handlers.onCopyNotice(text);
}

const EMPTY_SET: ReadonlySet<BlockUid> = new Set();

function blockMenuItems(
  uid: BlockUid,
  heading: HeadingLevel | null,
  viewMode: EffectiveBlockView,
  handlers: OutlineHandlers,
  readOnly: boolean,
) {
  const headingItem = (label: string, value: HeadingLevel | null) => ({
    label,
    group: "Text style",
    checked: heading === value,
    disabled: readOnly,
    action: () => handlers.onSetHeading(uid, value),
  });
  const viewItem = (label: string, value: EffectiveBlockView) => ({
    label,
    group: "Children view",
    checked: viewMode === value,
    disabled: readOnly,
    action: () => handlers.onSetViewType(uid, value),
  });
  return [
    {
      label: "Copy block reference",
      // Copying is read-only-safe (same rationale as multi-block copy).
      action: () => void copyAndReport(handlers, `((${uid}))`),
    },
    headingItem("Plain text", null),
    headingItem("Heading 1", 1),
    headingItem("Heading 2", 2),
    headingItem("Heading 3", 3),
    viewItem("View as numbered list", "numbered"),
    viewItem("View as document", "document"),
  ];
}

/** The margin cell: always rendered when the column is on, even with no
 * timestamp to show. A missing span would let that row's text claim the
 * gutter and break the column's alignment. */
function BlockStamp({ node, nowMs }: { node: BlockNode; nowMs: number }) {
  const ts = stampTs(node);
  if (ts === null) return <span className="block-stamp" />;
  return (
    <span className={`block-stamp block-stamp-${stampBand(nowMs, ts)}`}
          title={formatStampTitle(ts)}>
      {formatStamp(ts)}
    </span>
  );
}

/** The gutter count of incoming ((uid)) refs. Sparse — rendered
 * only on rows that have any — so unlike BlockStamp it is not a column and
 * needs no empty placeholder; it borrows width from the flexible text cell
 * on exactly the rows where it appears. */
function RefCountBadge({ uid, count, onOpen }: {
  uid: BlockUid; count: number;
  onOpen: (uid: BlockUid, x: number, y: number) => void;
}) {
  const label = count === 1 ? "1 reference" : `${count} references`;
  return (
    <button className="block-ref-badge" title={label} aria-label={label}
            aria-haspopup="dialog"
            onClick={(e) => {
              // never bubble into the row's click-to-edit
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              onOpen(uid, rect.left, rect.bottom + 4);
            }}>
      {count}
    </button>
  );
}

/** Memoised, and the tree above keeps every prop it passes stable for as long
 * as the rendered tree is unchanged. Safe because block trees are immutable:
 * `applyOps` clones the whole tree and mutates only the clone
 * (outline/tree.ts), so a changed block always arrives as a new object. The
 * gain is on the renders that are NOT edits — a Sync context update, a
 * sibling day's fetch, a menu opening — where the Journal would otherwise
 * re-render every row of every mounted day. */
const EditableBlock = memo(function EditableBlock(
                        { node, focus, selected, focusChain, handlers, readOnly,
                          fallback, onRequestUpload, onRequestLocalFile, viewMode, number,
                          openMenuUid, stamps, nowMs, refCounts, onOpenMenu,
                          onOpenRefPopover }: {
  node: BlockNode; focus: FocusTarget | null;
  selected: ReadonlySet<BlockUid>;
  /** The focused block plus its ancestors, from the tree root:
   * membership is this block's constant-time "focus is in my subtree" test.
   * Empty in a fallback tree, which never reveals a table's raw rows. */
  focusChain: ReadonlySet<BlockUid>;
  handlers: OutlineHandlers; readOnly: boolean; fallback: boolean;
  /** Click the tree-owned upload input for `uid` once files are
   * chosen — see EditableBlockTree for why the input can't live in
   * BlockInput itself. */
  onRequestUpload: (uid: BlockUid) => void;
  /** Open the tree-owned local file picker for `uid`, splicing at `at`. */
  onRequestLocalFile: (uid: BlockUid, at: number) => void;
  viewMode: EffectiveBlockView;
  number: number;
  openMenuUid: string | null;
  stamps: boolean;
  nowMs: number;
  refCounts?: Record<string, number>;
  onOpenMenu: (uid: BlockUid, x: number, y: number,
               viewMode: EffectiveBlockView, trigger: HTMLElement) => void;
  onOpenRefPopover: (uid: BlockUid, x: number, y: number) => void;
}) {
  const focused = !fallback && focus?.uid === node.uid;
  const isSelected = selected.has(node.uid);
  const refCount = refCounts?.[node.uid] ?? 0;
  const hasChildren = node.children.length > 0;
  const Tag: "h1" | "h2" | "h3" | "div" =
    node.heading === 1 ? "h1" :
    node.heading === 2 ? "h2" :
    node.heading === 3 ? "h3" : "div";
  const quoted = quoteContent(node.text);
  const childrenView = effectiveChildView(node.view_type);
  const table = roamTable(node);
  const editingTableSubtree = focusChain.has(node.uid);
  const showTable = !editingTableSubtree && table !== null;
  // A toc renders whenever this row isn't the focused one -- unlike a table,
  // whose raw rows are its children, so editing anywhere in the subtree has
  // to reveal them. A toc's children are ordinary blocks and keep rendering.
  const showToc = !focused && isTocMacro(node.text);
  const WrapperTag: "h1" | "h2" | "h3" | "div" =
    showTable || showToc ? "div" : Tag;
  const childrenHidden = hidesChildren(node);
  const chevronHasChildren = showTable ? false : hasChildren;
  const chevronClosed = childrenHidden;
  const bulletClosed = childrenHidden;
  return (
    <div className="block">
      <div className={"block-row" + (focused ? " focused" : "")
             + (isSelected ? " selected" : "")}
           data-uid={node.uid}>
        <button
          className={"chevron" + (chevronClosed ? " closed" : "") + (chevronHasChildren ? "" : " hidden")}
          onClick={() => handlers.onToggleCollapsed(node.uid, !node.collapsed)}
          disabled={fallback || readOnly || !chevronHasChildren}
          aria-label="toggle children"
        >
          ▸
        </button>
        <span className={"bullet" + (viewMode === "numbered" ? " numbered" : "")
              + (bulletClosed ? " closed" : "")}
              draggable={!fallback && !readOnly}
              onDragStart={(e) => {
                if (fallback) return;
                e.dataTransfer.setData("text/plain", node.uid);
                e.dataTransfer.setData(BLOCK_DRAG_TYPE, node.uid);
                e.dataTransfer.effectAllowed = "move";
                // On the handle itself: a handle a remote batch removed
                // mid-drag gets its dragend detached, out of React's reach.
                e.currentTarget.addEventListener(
                  "dragend", () => handlers.onDragEndBlock?.(), { once: true });
                handlers.onDragStartBlock?.(node.uid);
              }}
              // Click or right-click opens the block menu; plain
              // click included because iPad Safari doesn't fire contextmenu
              // from touch. Drag suppresses click, so DnD is unaffected.
              onClick={(e) => {
                if (!fallback) onOpenMenu(
                  node.uid, e.clientX, e.clientY, childrenView, e.currentTarget,
                );
              }}
              onContextMenu={(e) => {
                if (fallback) return;
                e.preventDefault();
                onOpenMenu(
                  node.uid, e.clientX, e.clientY, childrenView, e.currentTarget,
                );
              }}
              onKeyDown={(e) => {
                if (fallback) return;
                const opens = e.key === "Enter" || e.key === " "
                  || e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");
                if (!opens) return;
                e.preventDefault();
                const rect = e.currentTarget.getBoundingClientRect();
                onOpenMenu(
                  node.uid, rect.left, rect.bottom, childrenView, e.currentTarget,
                );
              }}
              role={fallback ? undefined : "button"}
              tabIndex={fallback ? undefined : 0}
              aria-label={fallback ? undefined : "Open block menu"}
              aria-haspopup={fallback ? undefined : "menu"}
              aria-expanded={fallback ? undefined : openMenuUid === node.uid}>
          {viewMode === "numbered" ? `${number}.` : ""}
        </span>
        {focused ? (
          <BlockInput node={node} cursor={focus.cursor} handlers={handlers}
                      readOnly={readOnly} onRequestUpload={onRequestUpload}
                      onRequestLocalFile={onRequestLocalFile} />
        ) : (
          <WrapperTag className={"block-text" + (quoted !== null ? " quote-block" : "")}
                      onClick={() => {
                        if (!fallback) handlers.onFocusBlock(node.uid, node.text.length);
                      }}>
            {showTable
              ? <RoamTable node={node} rows={table!.rows} options={table!.options}
                           handlers={handlers} editable={!readOnly && !fallback} />
              : showToc
              ? <TocBlock selfUid={node.uid} />
              : <BlockEditContext.Provider
                  value={readOnly || fallback ? null : {
                    toggleTodo: () => handlers.onToggleTodo(node.uid),
                    setDue: (due) => handlers.onEditInBlock(node.uid, (live) => {
                      const text = withDue(live.text, due);
                      return text === live.text ? []
                        : [{ op: "update_text", uid: live.uid, text }];
                    }),
                    text: node.text,
                    setText: (next) => handlers.onSetText(node.uid, next),
                    editAsText: () =>
                      handlers.onFocusBlock(node.uid, node.text.length),
                  }}>
                  <InlineSegments segments={tokenizeBlock(quoted ?? node.text)} />
                </BlockEditContext.Provider>}
          </WrapperTag>
        )}
        {refCount > 0 && (
          <RefCountBadge uid={node.uid} count={refCount}
                         onOpen={onOpenRefPopover} />
        )}
        {stamps && <BlockStamp node={node} nowMs={nowMs} />}
      </div>
      {hasChildren && !showTable && !childrenHidden && (
        <div className={`block-children ${childrenView}-view`}>
          {node.children.map((c, index) => (
            <EditableBlock key={c.uid} node={c} focus={focus} selected={selected}
                           focusChain={focusChain}
                           handlers={handlers} readOnly={readOnly}
                           fallback={fallback} onRequestUpload={onRequestUpload}
                           onRequestLocalFile={onRequestLocalFile}
                           viewMode={childrenView} number={index + 1}
                           openMenuUid={openMenuUid}
                           stamps={stamps} nowMs={nowMs} refCounts={refCounts}
                           onOpenMenu={onOpenMenu}
                           onOpenRefPopover={onOpenRefPopover} />
          ))}
        </div>
      )}
    </div>
  );
});
