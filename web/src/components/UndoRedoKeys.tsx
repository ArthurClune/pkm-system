// pattern: Imperative Shell
// Window-level Cmd-Z / Shift-Cmd-Z, for when no block textarea
// owns the keystroke (block selection active, or nothing focused). Editable
// targets are left alone: block textareas run the chord through
// keyboardPolicy themselves (and preventDefault, so defaultPrevented guards
// the double-dispatch), as does the Todos page's add line while it is empty,
// while search/title inputs keep native input undo.
// Also registers router navigation so undoing an edit on an unmounted page
// can bring the user to it.
import { useEffect } from "react";
import { useNavigate } from "react-router";
import { isEditableTarget } from "../editableTarget";
import { historyChord } from "../outline/historyChord";
import { performRedo, performUndo,
         setHistoryNavigator } from "../outline/undoManager";
import { useSyncActions, useSyncEditability } from "../sync/SyncProvider";

export function UndoRedoKeys() {
  const sync = useSyncActions();
  const { canEdit } = useSyncEditability();
  const navigate = useNavigate();

  useEffect(() => setHistoryNavigator((path) => { void navigate(path); }), [navigate]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const chord = historyChord(e);
      if (chord === null || isEditableTarget(e.target)) return;
      if (!canEdit) return;
      e.preventDefault();
      if (chord === "redo") performRedo(sync);
      else performUndo(sync);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [canEdit, sync]);

  return null;
}
