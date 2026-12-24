// pattern: Imperative Shell
// The due strip's box: its rows, changed in place, and the notice of the last
// change, which outlives the row it is about. DueStrip.tsx loads it and says
// what to list.
import { useRef, type RefObject } from "react";
import type { IsoDate } from "../api/brands";
import { addDays } from "../grammar/isoDate";
import { DUE_STRIP_STORAGE_KEY, DUE_STRIP_VALUES } from "../prefKeys";
import { useSyncEditability } from "../sync/SyncProvider";
import { WriteNotice } from "../tables/WriteNotice";
import { useStoredToggle } from "../useStoredToggle";
import { stripSummary, type TodoEntry } from "./sections";
import { TodoRow } from "./TodoRow";
import type { TodoChange } from "./todoWrites";
import { CONTROL_OF, useRowFocus } from "./useRowFocus";
import { leaveEditor, useStill, useStripHold } from "./useStripHold";
import { useTodoWrites } from "./useTodoWrites";

export function DueStripBox({ rows, note, today, titleRef }: {
  rows: readonly TodoEntry[]; note: "today" | IsoDate; today: IsoDate;
  titleRef: RefObject<HTMLElement | null>;
}) {
  const { canEdit } = useSyncEditability();
  const [folded, toggleFolded] =
    useStoredToggle(DUE_STRIP_STORAGE_KEY, DUE_STRIP_VALUES, false);
  const { change, notice: newest, noticeRef, dismiss } = useTodoWrites();
  // One can come late, for a write that was refused, and makes room too.
  const notice = useStill(newest, useStripHold());
  const heading = useRef<HTMLHeadingElement>(null);
  const { pageProps, rowProps, noticeProps, noticeIsAbout } =
    useRowFocus(heading, titleRef);
  if (rows.length === 0 && notice === null) return null;

  const uids = rows.map((e) => e.uid);
  const ask = (entry: TodoEntry, asked: TodoChange, control: string) => {
    // The rows after it too, since a change mostly takes the row away.
    noticeIsAbout({ uids: uids.slice(uids.indexOf(entry.uid)), control });
    change([entry], asked);
  };
  return (
    <section className="due-strip" aria-label="Due" {...pageProps}
             onClickCapture={() => {
               leaveEditor();
               pageProps.onClickCapture();
             }}>
      <div className="due-strip-header">
        <h2 ref={heading} tabIndex={-1}>Due</h2>
        <span className="due-strip-summary">
          {stripSummary(rows, note, today)}
        </span>
        {rows.length > 0 && (
          <button type="button" className="btn-secondary btn-compact"
                  aria-expanded={!folded}
                  aria-label={`${folded ? "Show" : "Hide"} what is due`}
                  onClick={toggleFolded}>
            {folded ? "Show" : "Hide"}
          </button>
        )}
      </div>
      {!folded && rows.length > 0 && (
        <ul>
          {rows.map((entry) => (
            <li key={entry.uid} {...rowProps(entry.uid, uids)}>
              <TodoRow entry={entry} writtenIn
                       onChange={(asked) =>
                         ask(entry, asked, CONTROL_OF[asked.kind])}>
                {note === "today" && canEdit && (
                  <button type="button" className="btn-secondary btn-compact"
                          onClick={() => ask(
                            entry, { kind: "due", due: addDays(today, 1) },
                            CONTROL_OF.button)}>
                    Tomorrow
                  </button>
                )}
              </TodoRow>
            </li>
          ))}
        </ul>
      )}
      {notice && (
        <div className="due-strip-notice" ref={noticeRef} {...noticeProps}>
          <WriteNotice key={notice.id} message={notice.message}
                       onUndo={notice.undo} onDismiss={dismiss} />
        </div>
      )}
    </section>
  );
}
