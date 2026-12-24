// pattern: Imperative Shell
// The parts of one todo in a list outside its page, for the due strip's rows
// and the Todos page's table to lay out: the checkbox, the block's own text,
// and its marker. They ask for a change instead of writing it; the list makes
// the write, because its notice outlives the row.
import { quoteContent } from "../components/blockPresentation";
import { InlineSegments } from "../components/InlineSegments";
import { TodoCheckbox } from "../components/TodoCheckbox";
import { CellMediaContext, type BlockEditApi } from "../contexts";
import { tokenizeBlock } from "../grammar/tokenize";
import { useSyncEditability } from "../sync/SyncProvider";
import type { TodoEntry } from "./sections";
import type { TodoChange } from "./todoWrites";

/** `edit` goes in a BlockEditContext around the parts; null where nothing can
 * be changed. */
export function useTodoParts(
  { uid, text, page_title: page }: TodoEntry,
  onChange: (change: TodoChange) => void,
) {
  const { canEdit } = useSyncEditability();
  const edit: BlockEditApi | null = canEdit ? {
    text,
    toggleTodo: () => onChange({ kind: "toggle" }),
    setDue: (due) => onChange({ kind: "due", due }),
    // Only a query's Save and Edit call these, and a query is a label here.
    setText: () => false,
    editAsText: () => undefined,
  } : null;
  const segments = tokenizeBlock(quoteContent(text) ?? text);
  const box = segments.find((s) => s.kind === "todo");
  const meta = segments.find((s) => s.kind === "todo-meta");
  return {
    edit, meta, done: box?.done ?? false,
    checkbox: box && <TodoCheckbox done={box.done} />,
    body: (
      <CellMediaContext.Provider value={{ table: "query", page, uid }}>
        <InlineSegments
          segments={segments.filter((s) => s !== box && s !== meta)} />
      </CellMediaContext.Provider>
    ),
  };
}
