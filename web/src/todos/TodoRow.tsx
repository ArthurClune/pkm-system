// pattern: Imperative Shell
// One todo in a daily note's strip: its text, the page it is written in and
// its date.
import type { ReactNode } from "react";
import { PageLink } from "../components/PageLink";
import { TodoMeta } from "../components/TodoMeta";
import { BlockEditContext } from "../contexts";
import type { TodoEntry } from "./sections";
import type { TodoChange } from "./todoWrites";
import { useTodoParts } from "./useTodoParts";

/** `children` are the list's own buttons, after the due chip. */
export function TodoRow({ entry, onChange, children }: {
  entry: TodoEntry;
  onChange: (change: TodoChange) => void;
  children?: ReactNode;
}) {
  const { edit, done, checkbox, body, meta } = useTodoParts(entry, onChange);
  const { uid, page_title: page } = entry;
  return (
    <BlockEditContext.Provider value={edit}>
      <div className={done ? "todo-row done" : "todo-row"}>
        {checkbox}
        <span className="todo-row-body">
          <span className="todo-row-text">{body}</span>
          <span className="todo-row-side">
            <span className="todo-row-page" title={page}>
              <span>written in</span>
              <PageLink title={page} tag={false} uid={uid} />
            </span>
            <span className="todo-row-when">
              {meta && <TodoMeta state={meta.state} due={meta.due} />}
              {children}
            </span>
          </span>
        </span>
      </div>
    </BlockEditContext.Provider>
  );
}
