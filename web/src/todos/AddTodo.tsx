// pattern: Imperative Shell
// The line that adds a todo, with the date it will get.
import { useRef } from "react";
import type { IsoDate } from "../api/brands";
import { DueButton } from "../components/TodoMeta";
import { useSyncEditability } from "../sync/SyncProvider";
import { useReducerRef } from "../useReducerRef";
import { useToday } from "../useToday";
import { keepWords, readDraft, typeLine, type Draft } from "./addDraft";
import { EMPTY_ADD_LINE, isBlank, stepAddLine } from "./addLine";

export function AddTodo({ onAdd }: {
  /** False when the todo was not added; says why itself. It may wait long
   * for the page the todo goes on. */
  onAdd: (line: string, due?: IsoDate | null) => Promise<boolean>;
}) {
  const { canEdit } = useSyncEditability();
  const today = useToday();
  const { state: { draft, sent }, current, dispatch } =
    useReducerRef(stepAddLine, () => EMPTY_ADD_LINE);
  const input = useRef<HTMLInputElement>(null);
  // Hidden here, not by the page, so that a lost connection keeps the line.
  if (!canEdit) return null;

  const { shown, words } = readDraft(draft, today);

  const edit = (change: (draft: Draft) => Draft) =>
    dispatch({ type: "edit", draft: change(current().draft) });

  const submit = async () => {
    const { draft: entered, nextId: id } = current();
    dispatch({ type: "enter" });
    if (isBlank(entered)) return;
    const { text, due } = readDraft(entered, today);
    dispatch({ type: await onAdd(text, due) ? "added" : "refused", id });
  };

  return (
    <div className="add-todo">
      <div className="add-todo-line">
        <input ref={input} type="text" aria-label="Add a todo"
               placeholder="Add a todo… try: call the bank friday"
               autoComplete="off" enterKeyHint="done" value={draft.line}
               onChange={(e) => {
                 const line = e.target.value;
                 edit((d) => typeLine(d, line));
               }}
               onKeyDown={(e) => {
                 // 229 as well: WebKit ends a composition before it sends
                 // the Enter that did so.
                 if (e.key !== "Enter" || e.nativeEvent.isComposing
                     || e.keyCode === 229) return;
                 e.preventDefault();
                 // A held key would also send a line that has just come back.
                 if (!e.repeat) void submit();
               }} />
        <DueButton state="TODO" due={shown}
                   onPick={(picked) => {
                     edit((d) => ({ ...d, picked }));
                     // Not the chip, where Enter would open the picker again.
                     input.current?.focus();
                   }} />
        {words !== null && (
          <button type="button" className="add-todo-keep"
                  aria-label={`Keep "${words}" as text`}
                  title={`Keep "${words}" as text`}
                  onClick={() => {
                    edit((d) => keepWords(d, today));
                    input.current?.focus();
                  }}>×</button>
        )}
      </div>
      {sent.length > 0 && (
        <ul className="add-todo-sent">
          {sent.map(({ id, draft: { line }, failed }) => (
            <li key={id} className={failed ? "failed" : undefined}>
              {failed ? "Not added, comes back after this one: " : "Adding… "}
              {line}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
