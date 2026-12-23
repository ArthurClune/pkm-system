// pattern: Imperative Shell
// The line that adds a todo, with the date it will get.
import { useRef } from "react";
import type { IsoDate } from "../api/brands";
import { DueButton } from "../components/TodoMeta";
import { useSyncEditability } from "../sync/SyncProvider";
import { useReducerRef } from "../useReducerRef";
import { useToday } from "../useToday";
import { EMPTY_DRAFT, keepWords, readDraft, typeLine,
         type Draft } from "./addDraft";

const replace = (_: Draft, next: Draft): Draft => next;

export function AddTodo({ onAdd }: {
  /** False when the todo was not added, which leaves the line as it is; says
   * why itself. */
  onAdd: (line: string, due?: IsoDate | null) => boolean;
}) {
  const { canEdit } = useSyncEditability();
  const today = useToday();
  const { state: draft, current, dispatch } =
    useReducerRef(replace, () => EMPTY_DRAFT);
  const input = useRef<HTMLInputElement>(null);
  // Hidden here, not by the page, so that a lost connection keeps the line.
  if (!canEdit) return null;

  const { shown, words } = readDraft(draft, today);

  const submit = () => {
    const { text, due } = readDraft(current(), today);
    if (text !== "" && onAdd(text, due)) dispatch(EMPTY_DRAFT);
  };

  return (
    <div className="add-todo">
      <input ref={input} type="text" aria-label="Add a todo"
             placeholder="Add a todo… try: call the bank friday"
             autoComplete="off" enterKeyHint="done" value={draft.line}
             onChange={({ target: { value, selectionStart } }) => dispatch(
               typeLine(current(), value, selectionStart ?? value.length))}
             onKeyDown={(e) => {
               // 229 as well: WebKit ends a composition before it sends the
               // Enter that did so.
               if (e.key !== "Enter" || e.nativeEvent.isComposing
                   || e.keyCode === 229) return;
               e.preventDefault();
               submit();
             }} />
      <DueButton state="TODO" due={shown}
                 onPick={(picked) => {
                   dispatch({ ...current(), picked });
                   // Not the chip, where Enter would open the picker again.
                   input.current?.focus();
                 }} />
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
