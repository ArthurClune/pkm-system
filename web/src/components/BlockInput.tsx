// pattern: Imperative Shell
// The one live textarea: the focused block's input surface. It wires three
// engine-owned pieces together and executes what they decide —
// outline/useBlockDraft.ts (the draft value, IME, adoption, caret placement),
// outline/useAutocomplete.ts (the completion popup's state), and
// outline/keyboardPolicy.ts (what a keystroke means) — and adds the surfaces
// that only exist while a block is focused: the completion popup and its
// picks (slash commands, /upload, /date, /todo), the inline date picker,
// paste and drop, and Ctrl-O ref navigation. Every semantic mutation goes
// out through the OutlineHandlers port; nothing here touches the block tree.
import { useContext, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { apiPost } from "../api/typedClient";
import type { BlockUid, IsoDate, NormalizedTitle } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import { SidebarContext } from "../contexts";
import { dateOfIso, isoDate } from "../grammar/isoDate";
import { caretAfterEdit, todoOf, withDue } from "../grammar/todo";
import { editsAsCode } from "../grammar/tokenize";
import { applyCompletion, detectAutocomplete,
         holdsDraftFlush } from "../outline/autocomplete";
import { measureCaretDisplayLine } from "../outline/caretDisplayLine";
import type { OutlineHandlers } from "../outline/handlers";
import { type CaretOffset, type TextSelection } from "../outline/keyEdits";
import { insertTypedChar, isPhoneUserAgent,
         type KeyboardBarKey } from "../outline/keyboardBar";
import { decideEditorKey, type EditorKeyInput,
         type KeyDecision } from "../outline/keyboardPolicy";
import { isOutlinePaste, isOutlinePasteChord } from "../outline/paste";
import { matchSlashCommands, planPick } from "../outline/slashCommands";
import { useAutocomplete } from "../outline/useAutocomplete";
import { useBlockDraft } from "../outline/useBlockDraft";
import { pagePath } from "../paths";
import { PAGE_TEMPLATES } from "../templates/load";
import { seedTemplateState } from "../templates/pageTemplates";
import { titleForDate } from "../replica/daily";
import { editorGone } from "../todos/useStripHold";
import { useSelectedRowInSight } from "../useSelectedRowInSight";
import { AutocompletePopup, buildRows, useTitleOptions,
         type AcRow } from "./AutocompletePopup";
import { DatePickerPopup } from "./DatePickerPopup";
import { KeyboardBar } from "./KeyboardBar";
import { useEditorPlacement } from "./useEditorPlacement";

/** A keystroke as the policy reads it: key, modifiers and the measured
 * display-line flags. Selection, draft and popup state are read live. */
type KeyPress = Pick<EditorKeyInput, "key" | "code" | "metaKey" | "ctrlKey"
  | "altKey" | "shiftKey" | "caretOnFirstDisplayLine"
  | "caretOnLastDisplayLine" | "composing">;

/** `caret` when typing there holds the draft's flush, else null. */
function heldCaret(text: string, caret: number): number | null {
  return holdsDraftFlush(detectAutocomplete(text, caret)) ? caret : null;
}

export function BlockInput({ node, cursor, handlers, readOnly,
                             onRequestUpload, onRequestLocalFile }: {
  node: BlockNode; cursor: CaretOffset;
  handlers: OutlineHandlers; readOnly: boolean;
  onRequestUpload: (uid: BlockUid) => void;
  onRequestLocalFile: (uid: BlockUid, at: CaretOffset) => void;
}) {
  const headingClass =
    node.heading === 1 ? " heading-1" :
    node.heading === 2 ? " heading-2" :
    node.heading === 3 ? " heading-3" : "";
  // The open date picker. `at` is /date's insertion offset, where the
  // stripped "/" trigger sat. Every path that replaces the draft closes the
  // picker (onChange / applyKeyEdit / the draft's onAdopt below), so the
  // offset can't go stale; pickLink still clamps as a backstop.
  const [picker, setPicker] =
    useState<{ kind: "link"; at: number } | { kind: "due" } | null>(null);
  useEffect(() => editorGone, []);
  // A draft typed with the caret inside an open [[ ref / #tag token is
  // flush-held: the debounced autosave would turn the half-typed
  // title into a page. The plain two-arg call is kept when not held.
  const draft = useBlockDraft({
    text: node.text,
    cursor,
    onEdit: (text, holdFlush) => {
      placement.edited();
      if (holdFlush) handlers.onDraftChange(node.uid, text, true);
      else handlers.onDraftChange(node.uid, text);
    },
    onDirty: (shown) => handlers.onDraftStart(node.uid, shown),
    onAdopt: () => setPicker(null), // adopted text invalidates the offset
    onRefused: (notice) => handlers.onRefusedEdit(notice),
    // `?? null`: a handler fake may answer undefined.
    pendingDraft: () => handlers.pendingDraft(node.uid) ?? null,
    subscribeDraftEnd: (listener) => handlers.subscribeDraftEnd(listener),
    onUnmount: (selStart, selEnd) =>
      handlers.onInputUnmount(node.uid, selStart, selEnd),
  });
  const onPhone = isPhoneUserAgent(navigator.userAgent);
  const placement = useEditorPlacement(draft.ref, onPhone && !readOnly);
  // From the draft, not node.text: the font changes as the closing fence
  // is typed, before the edit is saved.
  const codeClass = editsAsCode(draft.text) ? " code-input" : "";
  // The completion context and the caret a pick splices at are re-derived
  // from the live textarea selection, so a click or a selection-only caret
  // move (neither fires an input event) can't leave a completion pointing at
  // where the caret used to be.
  const ac = useAutocomplete();
  const navigate = useNavigate();
  const { openInSidebar } = useContext(SidebarContext);
  // Armed by a Shift-Cmd-V keydown, consumed by the paste event that follows:
  // a ClipboardEvent carries no modifier state, so this is how
  // the paste handler knows the user asked for the outline split. Any other
  // keydown clears it, so a stale arm (chord pressed but no paste delivered)
  // can't hijack a later plain Cmd-V.
  const outlinePasteArmedRef = useRef(false);
  // The "/" trigger is served from the static command list, not the titles
  // API, so only fetch titles for ref/tag contexts.
  const options = useTitleOptions(
    ac.ctx && ac.ctx.kind !== "command" ? ac.ctx.query : null);
  const acRows: AcRow[] = !ac.ctx ? [] : ac.ctx.kind === "command"
    ? matchSlashCommands(ac.ctx.query).map((c) => ({ label: c.label, isNew: false, command: c.name }))
    : buildRows(options, ac.ctx.query);
  // Title rows can shrink under the highlight with no edit to reset it, when
  // a slower fetch for the current query lands.
  const acSelected = Math.min(ac.selected, Math.max(acRows.length - 1, 0));
  useSelectedRowInSight(placement.list, acSelected,
                        acRows.map((row) => row.label));

  /** Replace the draft with `text`, placing a collapsed caret at `cursorPos`.
   * Used by the completion/command paths, which have already decided the new
   * text and never leave the caret inside a half-typed token. False when the
   * edit was refused. */
  const setText = (text: string, cursorPos: number): boolean =>
    draft.replace(text, cursorPos, cursorPos, false);

  // Apply a bracket/link key edit. Unlike a normal keystroke this bypasses
  // onChange (we preventDefault), so we re-derive the autocomplete context here
  // — that's what lets typing "[" twice open the [[ page-link popup. The
  // context is detected at the selection END: wrapping a selection in "[["
  // keeps the inner text selected, and that text is the query.
  // Detecting at the start would see "[[" followed by nothing. For a
  // collapsed caret the two are the same offset.
  const applyKeyEdit = (r: TextSelection) => {
    setPicker(null);
    const ctx = ac.onEdit(r.text, r.selEnd);
    // A refused edit leaves the draft as it was, so a completion context
    // read off the refused text points at nothing.
    if (!draft.replace(r.text, r.selStart, r.selEnd, holdsDraftFlush(ctx))) {
      ac.close();
    }
  };

  // Ctrl-O / Ctrl-Shift-O over a [[page reference]]: the target
  // page may not exist server-side yet. A ref only gets-or-created when its
  // block text actually flushes (ops_apply.py, mirroring every ref in the
  // committed text) -- while the caret still sits inside the [[...]] token
  // the draft flush is held, so a brand-new reference typed this
  // session has no row at all. POST /api/pages is idempotent (creating an
  // existing page just returns it, routes_pages.create_page) so it's safe
  // to call unconditionally before navigating/opening, the same
  // create-then-go sequence SearchBar's "Create page" row uses. Best-effort:
  // if creation fails (e.g. offline), still navigate/open as before -- the
  // destination view surfaces its own error if the page truly isn't there.
  //
  // The held draft is flushed FIRST: navigating unmounts this tree and
  // React delivers no blur for a removed node, so the only other commit
  // point never runs and the typed text -- including the ref we are
  // navigating to -- would otherwise be lost. Flushing before POST
  // /api/pages also keeps the ref row a product of the normal ops path
  // instead of racing it.
  const ensureRefPageThenOpen = async (title: NormalizedTitle, sidebar: boolean) => {
    // A draft that may not be saved stays on screen with its notice.
    if (!handlers.onFlushDraft()) return;
    try {
      await apiPost("/api/pages", { body: { title } });
    } catch {
      // fall through regardless
    }
    if (sidebar) {
      openInSidebar(title, undefined, seedTemplateState(title, PAGE_TEMPLATES));
    }
    else void navigate(pagePath(title),
                       { state: seedTemplateState(title, PAGE_TEMPLATES) });
  };

  const pick = (row: AcRow) => {
    const target = ac.resolve(draft.ref.current);
    if (!target) return; // caret has moved off the token; resolve closed it
    const { ctx, caret, text } = target;
    if (row.command === undefined) {
      const applied = applyCompletion(text, caret, ctx, row.pageTitle);
      ac.close();
      setText(applied.text, applied.cursor);
      return;
    }
    const plan = planPick(row.command, text, caret, ctx, node.heading,
                          new Date());
    ac.close();
    // The hand-offs set the stripped text first: onBlurBlock flushes the
    // draft, and the flush needs the text this setText registered. They
    // blur before opening the picker because a native file dialog does not
    // reliably blur the textarea, and the tree-owned picker outlives this
    // component. /date and /todo keep focus: their picker is mouse-down-only,
    // so the eventual edit goes through the normal draft path.
    switch (plan.kind) {
      case "text":
        setText(plan.text, plan.cursor);
        if (plan.heading !== undefined) {
          handlers.onSetHeading(node.uid, plan.heading);
        }
        return;
      case "todo":
        if (setText(plan.text, plan.cursor)) setPicker({ kind: "due" });
        return;
      case "date-picker":
        setText(plan.text, plan.at);
        setPicker({ kind: "link", at: plan.at });
        return;
      case "hand-off":
        setText(plan.text, plan.at);
        handlers.onBlurBlock(node.uid);
        switch (plan.to) {
          case "upload": onRequestUpload(node.uid); return;
          case "goodlinks": handlers.onGoodlinks(node.uid, plan.at); return;
          case "local-file": onRequestLocalFile(node.uid, plan.at); return;
          default: {
            const exhaustive: never = plan.to;
            return exhaustive;
          }
        }
      default: {
        const exhaustive: never = plan;
        return exhaustive;
      }
    }
  };

  const pickLink = (d: IsoDate) => {
    if (picker?.kind !== "link") return;
    const at = Math.min(picker.at, draft.text.length);
    setPicker(null);
    const link = `[[${titleForDate(dateOfIso(d))}]]`;
    setText(draft.text.slice(0, at) + link + draft.text.slice(at),
            at + link.length);
  };

  const pickDue = (due: IsoDate | null) => {
    setPicker(null);
    const caret = draft.ref.current?.selectionStart ?? draft.text.length;
    const text = withDue(draft.text, due);
    setText(text, caretAfterEdit(draft.text, text, caret));
  };

  // Read from the draft on every render: a due picker marks the date the
  // text holds now, and has nothing to date once the marker is gone.
  const todo = picker?.kind === "due" ? todoOf(draft.text) : null;
  const pickerOpen = !readOnly && (picker?.kind === "link" || todo !== null);

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setPicker(null); // any typed edit invalidates the stored offset
    const value = e.target.value;
    // A text past a limit never becomes the draft: React puts the old value
    // back once this returns.
    const pos = e.target.selectionStart ?? value.length;
    if (!draft.admit(value, heldCaret(value, pos))) return;
    const ctx = ac.onEdit(value, pos);
    draft.typed(value, holdsDraftFlush(ctx));
  };

  // The keydown POLICY lives in the functional core (keyboardPolicy.ts); this
  // shell only reads the live DOM/autocomplete state, then executes the
  // returned semantic decision (preventDefault, blur, navigation, edits).
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    // Arm the outline split on Shift-Cmd-V, clear it on anything else. No
    // preventDefault: the browser's own paste must still fire so onPaste
    // below receives the clipboard.
    outlinePasteArmedRef.current = isOutlinePasteChord(e);
    const composing = draft.imeOwns(e.nativeEvent);
    // Display-line measurement is real layout work, so it's only done for
    // the plain (unmodified) arrow that would actually consult it
    // — never for the Shift/Meta/Ctrl chords, which have their own logic,
    // and never for any other key. ArrowUp only needs "first" (measured at
    // selStart, matching the core's own up-check); ArrowDown only needs
    // "last" (at selEnd) — never both, so only one mirror is ever built.
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
    const caretOnFirstDisplayLine = plain && e.key === "ArrowUp"
      ? measureCaretDisplayLine(el, el.selectionStart)?.first : undefined;
    const caretOnLastDisplayLine = plain && e.key === "ArrowDown"
      ? measureCaretDisplayLine(el, el.selectionEnd)?.last : undefined;
    const decision = decideKey({
      key: e.key, code: e.code,
      metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey,
      shiftKey: e.shiftKey, caretOnFirstDisplayLine, caretOnLastDisplayLine,
      composing,
    }, el);
    runDecision(decision, el, e);
  };

  const decideKey = (k: KeyPress, el: HTMLTextAreaElement): KeyDecision => {
    // A popup the caret has moved away from must not claim the key: Enter
    // stays a split, Tab stays an indent. resolve() drops the
    // stale context, so the policy is told the popup is closed. A read-only
    // outline hides the popup, and a pick would edit it.
    const acLive = !readOnly && ac.resolve(el) !== null;
    return decideEditorKey({
      ...k,
      selStart: el.selectionStart, selEnd: el.selectionEnd,
      draft: draft.text, readOnly,
      acRowsLength: acLive ? acRows.length : 0, acSelected,
      datePickerOpen: pickerOpen,
      today: isoDate(new Date()),
    });
  };

  /** Carry out a key decision. `e` cancels the native keystroke; a bar
   * press has none, so it passes a no-op. */
  const runDecision = (decision: KeyDecision, el: HTMLTextAreaElement,
                       e: { preventDefault: () => void }) => {
    switch (decision.type) {
      case "none":
        return;
      case "blur":
        el.blur();
        return;
      case "close-date-picker":
        e.preventDefault();
        setPicker(null);
        return;
      case "ac-move":
        e.preventDefault();
        ac.setSelected(decision.selected);
        return;
      case "ac-pick":
        e.preventDefault();
        pick(acRows[acSelected]);
        return;
      case "ac-close":
        e.preventDefault();
        ac.close();
        return;
      case "navigate-ref":
        e.preventDefault();
        void ensureRefPageThenOpen(decision.title, decision.sidebar);
        return;
      case "start-block-selection":
        e.preventDefault();
        handlers.onStartBlockSelection(node.uid, decision.dir);
        return;
      case "select-to-block-edge":
        // Ctrl+Cmd+Left/Right: the native binding stops at the
        // display line of a wrapped block; we select to the block boundary.
        e.preventDefault();
        if (decision.edge === "start") {
          el.setSelectionRange(0, el.selectionEnd, "backward");
        } else {
          el.setSelectionRange(el.selectionStart, el.value.length, "forward");
        }
        return;
      case "select-range":
        // Shift+Cmd+Left/Right: line-wise selection over logical
        // lines; the policy computed the exact range from the draft.
        e.preventDefault();
        el.setSelectionRange(decision.selStart, decision.selEnd,
                             decision.direction);
        return;
      case "select-whole-block":
        e.preventDefault();
        handlers.onSelectBlock(node.uid);
        return;
      case "set-heading":
        e.preventDefault();
        handlers.onSetHeading(node.uid, decision.heading);
        return;
      case "key-edit":
        e.preventDefault();
        applyKeyEdit(decision.edit);
        return;
      case "split":
        e.preventDefault();
        handlers.onSplit(node.uid, decision.cursor);
        return;
      case "indent":
        e.preventDefault();
        handlers.onIndent(node.uid);
        return;
      case "outdent":
        e.preventDefault();
        handlers.onOutdent(node.uid);
        return;
      case "move-subtree-up":
        // Shift-Cmd-Arrow is a macOS text-selection key and must not extend
        // the textarea's native selection.
        e.preventDefault();
        handlers.onMoveSubtreeUp(node.uid);
        return;
      case "move-subtree-down":
        e.preventDefault();
        handlers.onMoveSubtreeDown(node.uid);
        return;
      case "backspace-at-start":
        e.preventDefault();
        handlers.onBackspaceAtStart(node.uid);
        return;
      case "arrow":
        e.preventDefault();
        handlers.onArrow(node.uid, decision.dir);
        return;
      case "undo":
        e.preventDefault(); // kill native textarea undo
        handlers.onUndo();
        return;
      case "redo":
        e.preventDefault();
        handlers.onRedo();
        return;
      default: {
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
  };

  // A bar key goes through the same policy as the key it names. When the
  // policy leaves a character to the textarea there is no native keystroke
  // to type it, so it is typed here.
  const pressBarKey = (k: KeyboardBarKey) => {
    const el = draft.ref.current;
    if (!el) return;
    outlinePasteArmedRef.current = false;
    const decision = decideKey({
      key: k.key, code: "", metaKey: false, ctrlKey: false, altKey: false,
      shiftKey: k.shiftKey, composing: false,
    }, el);
    if (decision.type === "none" && k.key.length === 1) {
      applyKeyEdit(insertTypedChar(draft.text, el.selectionStart,
                                   el.selectionEnd, k.key));
      return;
    }
    runDecision(decision, el, { preventDefault: () => {} });
  };

  const uploadFiles = (files: File[]) => {
    void handlers.onFiles(node.uid, files);
  };

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const armed = outlinePasteArmedRef.current;
    outlinePasteArmedRef.current = false; // one arm serves exactly one paste
    if (readOnly) return;
    const files = Array.from(e.clipboardData.files);
    if (files.length > 0) {
      e.preventDefault();
      uploadFiles(files);
      return;
    }
    const text = e.clipboardData.getData("text/plain");
    // Plain paste is native unless it would put the block past a text limit:
    // judged here, so a refused paste never reaches the textarea at all.
    // The split needs both the Shift-Cmd-V arm and a clipboard with actual
    // structure to splice into; run() judges what it plans.
    if (!armed || !isOutlinePaste(text)) {
      const el = e.currentTarget;
      const next = draft.text.slice(0, el.selectionStart) + text
        + draft.text.slice(el.selectionEnd);
      const caret = el.selectionStart + text.length;
      if (!draft.admit(next, heldCaret(next, caret))) e.preventDefault();
      return;
    }
    e.preventDefault();
    handlers.onPasteOutline(node.uid, e.currentTarget.selectionStart,
                            e.currentTarget.selectionEnd, text);
  };

  const onDrop = (e: React.DragEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0 || readOnly) return;
    e.preventDefault();
    uploadFiles(files);
  };

  return (
    <div className="block-input-wrap">
      <textarea ref={draft.ref} className={`block-input${headingClass}${codeClass}`} rows={1}
                value={draft.text} readOnly={readOnly}
                onChange={onChange} onKeyDown={onKeyDown}
                onClick={(e) => ac.resolve(e.currentTarget)}
                onBlur={() => handlers.onBlurBlock(node.uid)}
                onPaste={onPaste} onDrop={onDrop}
                onCompositionStart={draft.onCompositionStart}
                onCompositionEnd={draft.onCompositionEnd} />
      {!readOnly && (
        <AutocompletePopup rows={acRows} selected={acSelected}
                           onPick={pick} ref={placement.list} />
      )}
      {pickerOpen && (todo !== null
        ? <DatePickerPopup kind="due" selected={todo.due} onPick={pickDue}
                           ref={placement.picker} />
        : <DatePickerPopup kind="link" selected={null} onPick={pickLink}
                           ref={placement.picker} />)}
      {!readOnly && onPhone && <KeyboardBar onPress={pressBarKey} />}
    </div>
  );
}
