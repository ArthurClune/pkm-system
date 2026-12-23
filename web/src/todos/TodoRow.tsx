// pattern: Imperative Shell
// One todo in a list outside its page: the block's own text, whose checkbox
// and due chip ask for a change instead of writing it, and its page. The
// list makes the write, because its notice outlives the row.
import type { ReactNode } from "react";
import { quoteContent } from "../components/blockPresentation";
import { InlineSegments } from "../components/InlineSegments";
import { PageLink } from "../components/PageLink";
import { BlockEditContext, CellMediaContext,
         type BlockEditApi } from "../contexts";
import { tokenizeBlock } from "../grammar/tokenize";
import { useSyncEditability } from "../sync/SyncProvider";
import type { TodoEntry } from "./sections";
import type { TodoChange } from "./todoWrites";

export function TodoRow({ entry, onChange, children }: {
  entry: TodoEntry;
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
  return (
    <div className="todo-row">
      <span className="todo-row-text">
        <BlockEditContext.Provider value={canEdit ? edit : null}>
          <CellMediaContext.Provider value={{ table: "query", page, uid }}>
            <InlineSegments segments={tokenizeBlock(quoteContent(text) ?? text)} />
          </CellMediaContext.Provider>
        </BlockEditContext.Provider>
      </span>
      <span className="todo-row-page">
        <PageLink title={page} tag={false} uid={uid} />
      </span>
      {children}
    </div>
  );
}
