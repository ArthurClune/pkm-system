// pattern: Imperative Shell
// What is due, between a daily note's title and its outline. It lists todos
// where they are written and writes nothing to the note. What draws it loads
// the first time there is something to list, so the entry chunk goes without.
import { useLayoutEffect, useRef } from "react";
import type { IsoDate } from "../api/brands";
import { lazyLoader, useLazy } from "../components/lazyComponent";
import { useToday } from "../useToday";
import { holdEdited, stripEntries, type TodoEntry } from "./sections";
import { useTodoEntries } from "./TodoFeedProvider";
import { useEditedBlock } from "./useEditedBlock";

const loadBox =
  lazyLoader(() => import("./DueStripBox").then((m) => m.DueStripBox));

/** The rows to list; null until the feed has loaded. */
function useStripRows(
  note: "today" | IsoDate, today: IsoDate,
): readonly TodoEntry[] | null {
  const entries = useTodoEntries();
  const edited = useEditedBlock();
  const shown = useRef<readonly TodoEntry[] | null>(null);
  const rows = entries === null ? null : holdEdited({
    shown: shown.current, next: stripEntries(entries, note, today),
    entries, edited,
  });
  useLayoutEffect(() => { shown.current = rows; });
  return rows;
}

/** `note` is the day whose note it is on; "today" goes by this device's day,
 * whatever date the note has. */
export function DueStrip({ note }: { note: "today" | IsoDate }) {
  const today = useToday();
  const rows = useStripRows(note, today) ?? [];
  const loaded = useLazy(loadBox, rows.length === 0);
  if (loaded.status === "ok") {
    // With no rows too: its last notice may still be up.
    const Box = loaded.value;
    return <Box rows={rows} note={note} today={today} />;
  }
  if (loaded.status === "loading" || rows.length === 0) return null;
  return (
    <p className="due-strip-failed" role="status">
      Could not load what is due.
      <button type="button" className="btn-secondary btn-compact"
              onClick={loaded.retry}>Retry</button>
    </p>
  );
}
