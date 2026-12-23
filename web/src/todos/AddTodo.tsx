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
  /** False when the todo was not added; says why itself. */
  onAdd: (line: string, due?: IsoDate | null) => Promise<boolean>;
}) {
  const { canEdit } = useSyncEditability();
  const today = useToday();
  const { state: draft, current, dispatch } =
    useReducerRef(replace, () => EMPTY_DRAFT);
  /** Lines not added while another was being typed. */
  const failed = useRef<Draft[]>([]);
  const input = useRef<HTMLInputElement>(null);
  // Hidden here, not by the page, so that a lost connection keeps the line.
  if (!canEdit) return null;

  const { shown, words } = readDraft(draft, today);

  const submit = async () => {
    const sent = current();
    const { text, due } = readDraft(sent, today);
    if (text === "") return;
    // Not after the answer: the next todo may be typed by then.
    dispatch(failed.current.shift() ?? EMPTY_DRAFT);
    if (await onAdd(text, due)) return;
    if (current().line === "") dispatch(sent);
    else failed.current.push(sent);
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
               void submit();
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
