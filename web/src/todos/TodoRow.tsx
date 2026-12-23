// pattern: Imperative Shell
// One todo in a list outside its page: the block's own text, whose checkbox
// and due chip ask for a change instead of writing it, and its page. The
// list makes the write, because its notice outlives the row.
import type { ReactNode } from "react";
import { quoteContent } from "../components/blockPresentation";
import { InlineSegments } from "../components/InlineSegments";
import { PageLink } from "../components/PageLink";
import { TodoCheckbox } from "../components/TodoCheckbox";
import { TodoMeta } from "../components/TodoMeta";
import { BlockEditContext, CellMediaContext,
         type BlockEditApi } from "../contexts";
import { tokenizeBlock } from "../grammar/tokenize";
import { useSyncEditability } from "../sync/SyncProvider";
import type { TodoEntry } from "./sections";
import type { TodoChange } from "./todoWrites";

/** `children` are the list's own buttons, after the due chip. */
export function TodoRow({ entry, writtenIn = false, onChange, children }: {
  entry: TodoEntry;
  /** Says what the page link is, for a list that is itself on a page. */
  writtenIn?: boolean;
  onChange: (change: TodoChange) => void;
  children?: ReactNode;
}) {
  const { canEdit } = useSyncEditability();
  const { uid, text, page_title: page } = entry;
  const edit: BlockEditApi = {
    text,
    toggleTodo: () => onChange({ kind: "toggle" }),
    setDue: (due) => onChange({ kind: "due", due }),
    // Only a query's Save and Edit call these, and a query is a label here.
    setText: () => false,
    editAsText: () => undefined,
  };
  const segments = tokenizeBlock(quoteContent(text) ?? text);
  const box = segments.find((s) => s.kind === "todo");
  const meta = segments.find((s) => s.kind === "todo-meta");
  return (
    <BlockEditContext.Provider value={canEdit ? edit : null}>
      <div className={box?.done ? "todo-row done" : "todo-row"}>
        {box && <TodoCheckbox done={box.done} />}
        <span className="todo-row-body">
          <span className="todo-row-text">
            <CellMediaContext.Provider value={{ table: "query", page, uid }}>
              <InlineSegments
                segments={segments.filter((s) => s !== box && s !== meta)} />
            </CellMediaContext.Provider>
          </span>
          <span className="todo-row-side">
            <span className="todo-row-page" title={page}>
              {writtenIn && <span>written in</span>}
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
