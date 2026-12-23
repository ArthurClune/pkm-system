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
import { useTodoEntries, useTodoFeedError, useTodoFeedHoldsDone,
         useTodoFeedRetry } from "./TodoFeedProvider";
import { TodoRow } from "./TodoRow";
import type { TodoChange } from "./todoWrites";
import { CONTROL_OF, useRowFocus } from "./useRowFocus";
import { useTodoWrites } from "./useTodoWrites";
import { useToday } from "../useToday";

const NAMES: Record<SectionId, string> = {
  overdue: "Overdue", today: "Today", next7: "Next 7 days", later: "Later",
  none: "No date", done: "Done this week",
};

const NO_REFS = {};
const ADD_LINE = ".add-todo input";

export function TodosPage() {
  const entries = useTodoEntries();
  const error = useTodoFeedError();
  const retry = useTodoFeedRetry();
  const { change, add, notice, noticeRef, dismiss } = useTodoWrites();
  const heading = useRef<HTMLHeadingElement>(null);
  const { pageProps, rowProps, noticeProps, noticeIsAbout } =
    useRowFocus(heading);

  return (
    <article className="todos-page" {...pageProps}>
      <h1 className="page-title" ref={heading} tabIndex={-1}>Todos</h1>
      <AddTodo onAdd={(line, due) => {
        noticeIsAbout({ uids: [], control: ADD_LINE });
        return add(line, due);
      }} />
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
        <BlockRefProvider seed={NO_REFS}>
          <Sections entries={entries} rowProps={rowProps}
                    onChange={(targets, asked) => {
                      noticeIsAbout({ uids: targets.map((e) => e.uid),
                                      control: CONTROL_OF[asked.kind] });
                      change(targets, asked);
                    }} />
        </BlockRefProvider>
      )}
      {/* After the rows, so that a notice moves none of them */}
      {notice && (
        <div className="todos-notice" ref={noticeRef} {...noticeProps}>
          <WriteNotice key={notice.id} message={notice.message}
                       onUndo={notice.undo} onDismiss={dismiss} />
        </div>
      )}
    </article>
  );
}

interface ListProps {
  onChange: (targets: readonly TodoEntry[], change: TodoChange) => void;
  rowProps: ReturnType<typeof useRowFocus>["rowProps"];
}

function Sections({ entries, ...list }: ListProps & {
  entries: readonly TodoEntry[];
}) {
  const today = useToday();
  const holdsDone = useTodoFeedHoldsDone();
  const failed = useTodoFeedError() !== null;
  // Read when rendering: a finished todo leaves with the first render after
  // its week, which is at midnight at the latest.
  const sections = todoSections(entries, today, Date.now());
  if (sections.length === 0) {
    // Opened from another page, the feed holds only open todos at first.
    if (!holdsDone) return failed ? null : <p className="loading">Loading…</p>;
    return <p className="empty">No open todos, and none done this week.</p>;
  }
  return sections.map((section) => (
    <Section key={section.id} section={section} today={today}
             {...list} />
  ));
}

function Section({ section: { id, entries }, today, onChange, rowProps }:
                 ListProps & { section: TodoSection; today: IsoDate }) {
  const { canEdit } = useSyncEditability();
  const uids = entries.map((e) => e.uid);
  return (
    <section className="todo-section" aria-label={NAMES[id]}>
      <div className="todo-section-header">
        <h2>
          {NAMES[id]} <span className="todo-section-count">{entries.length}</span>
        </h2>
        {id === "overdue" && canEdit && (
          <button type="button" className="btn-secondary btn-compact"
                  onClick={() => onChange(
                    entries, { kind: "due", due: today, dueBefore: today })}>
            Move all to today
          </button>
        )}
      </div>
      <ul>
        {entries.map((entry) => {
          const ask = (change: TodoChange) => onChange([entry], change);
          return (
            <li key={entry.uid} {...rowProps(entry.uid, uids)}>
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
