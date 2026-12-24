// pattern: Imperative Shell
// The Todos page's table: a body for each group, sorted by topic or by due
// date, whose rows ask for changes to their todo.
import { useId, useLayoutEffect, useRef, type CSSProperties } from "react";
import type { IsoDate } from "../api/brands";
import { PageLink } from "../components/PageLink";
import { TodoMeta } from "../components/TodoMeta";
import { BlockEditContext } from "../contexts";
import { TODOS_SORT_STORAGE_KEY, TODOS_SORT_VALUES } from "../prefKeys";
import { useSyncEditability } from "../sync/SyncProvider";
import { useStoredPref } from "../useStoredPref";
import { useToday } from "../useToday";
import type { TodoEntry } from "./sections";
import { useTodoFeedError, useTodoFeedHoldsDone } from "./TodoFeedProvider";
import { heldGroups, listedTopics, placeTopic, todoGroups, type TodoSort,
         type TodoTableGroup, type TodoTableRow } from "./todoTable";
import { TODO_PAGE, type TodoChange } from "./todoWrites";
import { RowDate } from "./RowDate";
import { TopicButton } from "./TopicButton";
import { lineTopic } from "./topics";
import type { useRowFocus } from "./useRowFocus";
import { useTodoParts } from "./useTodoParts";

interface TableProps {
  onChange: (targets: readonly TodoEntry[], change: TodoChange) => void;
  rowProps: ReturnType<typeof useRowFocus>["rowProps"];
}

interface GroupProps extends TableProps {
  today: IsoDate;
  topics: readonly string[];
  topicByPlace: (entry: TodoEntry) => string | null;
  held: boolean;
}

interface Shown {
  sort: TodoSort;
  groups: readonly TodoTableGroup[];
}

const isSort = (value: string | null | undefined): value is TodoSort =>
  TODOS_SORT_VALUES.some((sort) => sort === value);

export function TodosTable({ entries, popoverOpen, ...table }: TableProps & {
  entries: readonly TodoEntry[];
  /** One in a row; the rows then stay in their places. */
  popoverOpen: boolean;
}) {
  const today = useToday();
  const holdsDone = useTodoFeedHoldsDone();
  const failed = useTodoFeedError() !== null;
  const [sort, setSort] =
    useStoredPref<TodoSort>(TODOS_SORT_STORAGE_KEY, isSort, "topic");
  // Read when rendering: a finished todo leaves with the first render after
  // its week, which is at midnight at the latest.
  const now = todoGroups(entries, sort, today, Date.now());
  const shown = useRef<Shown>({ sort, groups: now });
  const held = popoverOpen && shown.current.sort === sort;
  const groups = heldGroups({ held, shown: shown.current.groups, now });
  useLayoutEffect(() => { shown.current = { sort, groups }; });
  if (groups.length === 0) {
    // Opened from another page, the feed holds only open todos at first.
    if (!holdsDone) return failed ? null : <p className="loading">Loading…</p>;
    return <p className="empty">No open todos, and none done this week.</p>;
  }
  const heading = (by: TodoSort, name: string) => (
    <th scope="col" className={`todo-col-${by}`}
        aria-sort={sort === by ? "ascending" : undefined}>
      <button type="button" className="todo-sort" onClick={() => setSort(by)}>
        {name}
        {sort === by && <span aria-hidden="true">▲</span>}
      </button>
    </th>
  );
  const topics = listedTopics(groups);
  return (
    <div className="todo-table-box">
      <table className="todo-table">
        <thead>
          <tr>
            <th scope="col" className="todo-col-text">Todo</th>
            {heading("topic", "Topic")}
            {heading("due", "Due")}
            <th scope="col" className="todo-col-page">
              <span className="visually-hidden">Page</span>
            </th>
          </tr>
        </thead>
        {groups.map((group) => (
          <Group key={group.id} group={group} today={today} topics={topics}
                 topicByPlace={(entry) => placeTopic(entries, entry.uid)}
                 held={held}
                 {...table} />
        ))}
      </table>
    </div>
  );
}

function Group({ group: { id, name, kind, rows }, today, ...table }:
               GroupProps & { group: TodoTableGroup }) {
  const { canEdit } = useSyncEditability();
  const nameId = useId();
  const uids = rows.map((r) => r.entry.uid);
  return (
    <tbody aria-labelledby={nameId}>
      <tr className="todo-group">
        <th scope="rowgroup" colSpan={4}>
          <div className="todo-group-heading">
            <span className="todo-group-name" id={nameId} title={name}>
              {name}
            </span>
            {" "}<span className="todo-group-count">{rows.length}</span>
            {kind === "due" && id === "overdue" && canEdit && (
              <button type="button" className="btn-secondary btn-compact"
                      onClick={() => table.onChange(
                        rows.map((r) => r.entry),
                        { kind: "due", due: today, dueBefore: today })}>
                Move all to today
              </button>
            )}
          </div>
        </th>
      </tr>
      {rows.map((row) => (
        <Row key={row.entry.uid} row={row} uids={uids} {...table} />
      ))}
    </tbody>
  );
}

/** Deeper rows are not indented more, or a phone has no room for text. */
const MOST_INDENTS = 5;
const INDENT_PX = 22;

function Row({ row: { entry, topic, ownTopic, depth, under }, uids, topics,
               topicByPlace, held, onChange, rowProps }:
             Omit<GroupProps, "today"> & {
  row: TodoTableRow; uids: readonly TodoEntry["uid"][];
}) {
  const { edit, done, checkbox, body, meta } =
    useTodoParts(entry, (change) => onChange([entry], change));
  const { uid, page_title: page } = entry;
  const due = meta?.due ?? null;
  const indent = {
    "--todo-indent": `${Math.min(depth, MOST_INDENTS) * INDENT_PX}px`,
  } as CSSProperties;
  const textId = useId();
  const parent = under === null ? null : lineTopic(under);
  return (
    <BlockEditContext.Provider value={edit}>
      <tr className={done ? "todo-item done" : "todo-item"} style={indent}
          // While held, a row goes only when another device deletes its todo,
          // and a key meant for its popover must reach no other row.
          {...rowProps(uid, held ? [uid] : uids)}>
        <td className="todo-cell">
          <div className="todo-main">
            {checkbox}
            <div className="todo-words">
              <span className="todo-row-text" id={textId}>{body}</span>
              {/* Not beside the date, so that the dates line up */}
              {meta && <>{" "}<TodoMeta state={meta.state} due={null} /></>}
              {parent !== null && (
                <div className="todo-under" title={parent}>
                  under {parent}
                </div>
              )}
            </div>
          </div>
        </td>
        <td className="todo-topic">
          {edit
            ? <TopicButton topic={topic} ownTopic={ownTopic} topics={topics}
                           placeTopic={() => topicByPlace(entry)}
                           describedBy={textId}
                           onPick={(picked) => onChange(
                             [entry], { kind: "topic", topic: picked })} />
            : topic !== null && (
              <span className="todo-topic-name" title={topic}>{topic}</span>
            )}
        </td>
        <td className="todo-row-when">
          {edit && (due !== null || !done)
            ? <RowDate state={done ? "DONE" : "TODO"} due={due}
                       describedBy={textId} onPick={edit.setDue} />
            : due !== null
              && <TodoMeta state={done ? "DONE" : "TODO"} due={due} />}
        </td>
        <td className="todo-row-page">
          <PageLink title={page} tag={false} uid={uid} describedBy={textId}>
            {page === TODO_PAGE
              ? <span className="visually-hidden">Open on {page}</span>
              : <span className="todo-page-name" title={page}>{page}</span>}
            <span aria-hidden="true">↗</span>
          </PageLink>
        </td>
      </tr>
    </BlockEditContext.Provider>
  );
}
