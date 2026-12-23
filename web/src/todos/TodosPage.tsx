// pattern: Imperative Shell
// The Todos page: every todo by when it is due, changed in place.
// views/Todos.tsx loads it and asks for the finished todos.
import { useRef } from "react";
import type { IsoDate } from "../api/brands";
import { BlockRefProvider } from "../components/BlockRefProvider";
import { quickDays } from "../components/dueLabel";
import { useSyncEditability } from "../sync/SyncProvider";
import { WriteNotice } from "../tables/WriteNotice";
import { AddTodo } from "./AddTodo";
import { todoSections, type SectionId, type TodoEntry,
         type TodoSection } from "./sections";
import { useTodoEntries, useTodoFeedError,
         useTodoFeedRetry } from "./TodoFeedProvider";
import { TodoRow } from "./TodoRow";
import type { TodoChange } from "./todoWrites";
import { ROW_ATTR, useRowFocus } from "./useRowFocus";
import { useTodoWrites } from "./useTodoWrites";
import { useToday } from "../useToday";

const NAMES: Record<SectionId, string> = {
  overdue: "Overdue", today: "Today", next7: "Next 7 days", later: "Later",
  none: "No date", done: "Done this week",
};

const NO_REFS = {};

export function TodosPage() {
  const entries = useTodoEntries();
  const error = useTodoFeedError();
  const retry = useTodoFeedRetry();
  const { change, add, notice, noticeRef, dismiss } = useTodoWrites();
  const heading = useRef<HTMLHeadingElement>(null);
  const { listProps, follow } = useRowFocus(heading);

  return (
    <article className="todos-page">
      <h1 className="page-title" ref={heading} tabIndex={-1}>Todos</h1>
      <AddTodo onAdd={add} />
      {error !== null && (
        <p className="error upload-error" role="alert">
          {entries === null ? "Could not load todos" : "Could not refresh todos"}
          : {error}
          <button type="button" className="btn-secondary btn-compact"
                  onClick={retry}>Retry</button>
        </p>
      )}
      {entries === null && error === null && (
        <p className="loading">Loading…</p>
      )}
      {entries !== null && (
        <div {...listProps}>
          <BlockRefProvider seed={NO_REFS}>
            <Sections entries={entries}
                      onChange={(targets, asked, focus) => {
                        follow(focus.map((e) => e.uid), asked.kind);
                        change(targets, asked);
                      }} />
          </BlockRefProvider>
        </div>
      )}
      {/* After the rows, so that a notice moves none of them */}
      {notice && (
        <div className="todos-notice" ref={noticeRef}>
          <WriteNotice key={notice.id} message={notice.message}
                       onUndo={notice.undo} onDismiss={dismiss} />
        </div>
      )}
    </article>
  );
}

/** Makes `change` to `targets`; `focus` is the rows the keyboard goes to
 * after it, in order of preference. */
type OnChange = (targets: readonly TodoEntry[], change: TodoChange,
                 focus: readonly TodoEntry[]) => void;

function Sections({ entries, onChange }: {
  entries: readonly TodoEntry[]; onChange: OnChange;
}) {
  const today = useToday();
  // Read when rendering: a finished todo leaves with the first render after
  // its week, which is at midnight at the latest.
  const sections = todoSections(entries, today, Date.now());
  if (sections.length === 0) {
    return <p className="empty">No open todos, and none done this week.</p>;
  }
  return sections.map((section) => (
    <Section key={section.id} section={section} today={today}
             onChange={onChange} />
  ));
}

function Section({ section: { id, entries }, today, onChange }: {
  section: TodoSection; today: IsoDate; onChange: OnChange;
}) {
  const { canEdit } = useSyncEditability();
  return (
    <section className="todo-section" aria-label={NAMES[id]}>
      <div className="todo-section-header">
        <h2>
          {NAMES[id]} <span className="todo-section-count">{entries.length}</span>
        </h2>
        {id === "overdue" && canEdit && (
          <button type="button" className="btn-secondary btn-compact"
                  onClick={() => onChange(
                    entries, { kind: "due", due: today }, [])}>
            Move all to today
          </button>
        )}
      </div>
      <ul>
        {entries.map((entry, i) => {
          const ask = (change: TodoChange) =>
            onChange([entry], change, entries.slice(i));
          return (
            <li key={entry.uid} {...{ [ROW_ATTR]: entry.uid }}>
              <TodoRow entry={entry} onChange={ask}>
                {id === "none" && canEdit && quickDays(today).map(
                  ([label, due]) => (
                    <button key={label} type="button"
                            className="btn-secondary btn-compact"
                            onClick={() => ask({ kind: "due", due })}>
                      {label}
                    </button>
                  ))}
              </TodoRow>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
