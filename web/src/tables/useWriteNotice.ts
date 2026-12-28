// pattern: Imperative Shell
// The one notice a surface shows for the writes it makes, with an Undo that
// runs once.
//
// A press on the notice can itself lead to a new one (a cell editor commits
// on mousedown), or one can arrive during it (a write that failed). Swapping
// the notice under the pointer would lose the click, or land it on the new
// notice's Undo, so a notice made during a press waits until the press ends.
import { useCallback, useEffect, useRef, useState } from "react";
import { runNoticeUndo, type NoticeUndo } from "../outline/ownWrites";

export interface ViewNotice {
  id: number;
  message: string;
  undo?: () => void;
  /** Takes this one down, and none that has replaced it. */
  dismiss: () => void;
}

export function useWriteNotice() {
  const [notice, setNotice] = useState<ViewNotice | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const press = useRef<{ on: boolean; held: ViewNotice | undefined }>(
    { on: false, held: undefined });
  const ids = useRef(0);

  useEffect(() => {
    // Window capture runs before the cell editor's document capture.
    const down = (e: MouseEvent) => {
      press.current.on = noticeRef.current?.contains(e.target as Node) ?? false;
    };
    // After the click this press makes, which follows mouseup in its task.
    const up = () => {
      if (!press.current.on) return;
      press.current.on = false;
      setTimeout(() => {
        const held = press.current.held;
        press.current.held = undefined;
        if (held !== undefined) setNotice(held);
      }, 0);
    };
    window.addEventListener("mousedown", down, true);
    window.addEventListener("mouseup", up, true);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("mouseup", up, true);
    };
  }, []);

  /** Replaces the notice, and gives what takes it down. Its Undo takes it
   * down, then does `undo`. */
  const show = useCallback((
    message: string, undo?: NoticeUndo,
  ): (() => void) => {
    const id = ++ids.current;
    const dismiss = () => setNotice((cur) => (cur?.id === id ? null : cur));
    const made: ViewNotice = { id, message, dismiss };
    if (undo) {
      let used = false;
      made.undo = () => {
        if (used) return;
        used = true;
        dismiss();
        runNoticeUndo(undo);
      };
    }
    if (press.current.on) press.current.held = made;
    else setNotice(made);
    return dismiss;
  }, []);

  const dismiss = useCallback(() => setNotice(null), []);

  /** `noticeRef` goes on the element that holds the notice. */
  return { notice, noticeRef, show, dismiss };
}
