// pattern: Imperative Shell
// The Todos page: every todo in one table, changed in place.
// views/Todos.tsx loads it and asks for the finished todos.
import { useRef } from "react";
import { BlockRefProvider } from "../components/BlockRefProvider";
import { WriteNotice } from "../tables/WriteNotice";
import { useTodoEntries, useTodoFeedError,
         useTodoFeedRetry } from "./TodoFeedProvider";
import { TodosTable } from "./TodosTable";
import { CONTROL_OF, useRowFocus } from "./useRowFocus";
import { useTodoWrites } from "./useTodoWrites";

const NO_REFS = {};

export function TodosPage() {
  const entries = useTodoEntries();
  const error = useTodoFeedError();
  const retry = useTodoFeedRetry();
  const { change, notice, noticeRef, dismiss } = useTodoWrites();
  const heading = useRef<HTMLHeadingElement>(null);
  const { pageProps, rowProps, noticeProps, noticeIsAbout } =
    useRowFocus(heading);

  return (
    <article className="todos-page" {...pageProps}>
      <h1 className="page-title" ref={heading} tabIndex={-1}>Todos</h1>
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
          <TodosTable entries={entries} rowProps={rowProps}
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
