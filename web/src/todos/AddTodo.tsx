// pattern: Imperative Shell
// The line that adds a todo, with the date it will get.
import { useRef } from "react";
import type { IsoDate } from "../api/brands";
import { dueLabel } from "../components/dueLabel";
import { DueButton } from "../components/TodoMeta";
import { historyChord } from "../outline/historyChord";
import { performRedo, performUndo } from "../outline/undoManager";
import { useSyncActions, useSyncEditability } from "../sync/SyncProvider";
import { useReducerRef } from "../useReducerRef";
import { useToday } from "../useToday";
import { EMPTY_DRAFT, keepWords, readDraft, submitDraft, typeLine,
         type Draft } from "./addDraft";

/** The words that leave the text for the date, and the day they stand for
 * unless they say it themselves. */
function TypedDay({ words, day }: { words: string; day: string }) {
  return (
    <>
      {words}
      {!words.toLowerCase().includes(day.toLowerCase())
        && <span className="todo-due-day"> · {day}</span>}
    </>
  );
}

const replace = (_: Draft, next: Draft): Draft => next;

export function AddTodo({ onAdd }: {
  /** False when the todo was not added, which leaves the line as it is; says
   * why itself. */
  onAdd: (line: string, due?: IsoDate | null) => boolean;
}) {
  const { canEdit } = useSyncEditability();
  const sync = useSyncActions();
  const today = useToday();
  const { state: draft, current, dispatch } =
    useReducerRef(replace, () => EMPTY_DRAFT);
  const input = useRef<HTMLInputElement>(null);
  // Since the last add. The browser has what was typed then to bring back,
  // also into a line that was cleared.
  const typed = useRef(false);
  // Hidden here, not by the page, so that a lost connection keeps the line.
  if (!canEdit) return null;

  const { shown, words, chipWords } = readDraft(draft, today);

  return (
    <div className="add-todo">
      <input ref={input} type="text" aria-label="Add a todo"
             placeholder="Add a todo… try: call the bank friday"
             autoComplete="off" enterKeyHint="done" value={draft.line}
             onChange={({ target: { value, selectionStart } }) => {
               typed.current = true;
               dispatch(
                 typeLine(current(), value, selectionStart ?? value.length));
             }}
             onKeyDown={(e) => {
               // The focus stays here after an add, which it then undoes. The
               // browser would only bring the words back into the line.
               const chord = historyChord(e);
               if (chord !== null && !typed.current) {
                 e.preventDefault();
                 if (chord === "undo") performUndo(sync);
                 else performRedo(sync);
                 return;
               }
               // 229 as well: WebKit ends a composition before it sends the
               // Enter that did so.
               if (e.key !== "Enter" || e.nativeEvent.isComposing
                   || e.keyCode === 229) return;
               e.preventDefault();
               const next = submitDraft(current(), today, onAdd);
               if (next === EMPTY_DRAFT) typed.current = false;
               dispatch(next);
             }} />
      <DueButton state="TODO" due={shown} typed={chipWords}
                 onPick={(picked) => {
                   dispatch({ ...current(), picked });
                   // Not the chip, where Enter would open the picker again.
                   input.current?.focus();
                 }}>
        {chipWords !== null && shown !== null
          && <TypedDay words={chipWords} day={dueLabel(shown, today)} />}
      </DueButton>
      {words !== null && (
        <button type="button" className="add-todo-keep"
                aria-label={`Keep "${words}" as text`}
                title={`Keep "${words}" as text`}
                onClick={() => {
                  dispatch(keepWords(current(), today));
                  input.current?.focus();
                }}>×</button>
      )}
    </div>
  );
}
