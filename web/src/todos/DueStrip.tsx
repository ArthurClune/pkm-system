// pattern: Imperative Shell
// What is due, between a daily note's title and its outline. It lists todos
// where they are written and writes nothing to the note. What draws it loads
// the first time there is something to list, so the entry chunk goes without.
import { useLayoutEffect, useRef, type RefObject } from "react";
import type { CanonicalTitle, IsoDate } from "../api/brands";
import { lazyLoader, useLazy } from "../components/lazyComponent";
import { useToday } from "../useToday";
import { NOTHING_SHOWN, stripView } from "./heldRows";
import { stripEntries, stripNote } from "./sections";
import { useTodoEntries, useTodoFeedError,
         useTodoFeedRetry } from "./TodoFeedProvider";
import { useStill, useStripHold } from "./useStripHold";

const loadBox =
  lazyLoader(() => import("./DueStripBox").then((m) => m.DueStripBox));

/** The day's title, which gets the focus when the strip goes with it. */
type TitleRef = RefObject<HTMLElement | null>;

/** `note` is the day whose note it is on; "today" goes by this device's day,
 * whatever date the note has. */
export function DueStrip({ note, titleRef }: {
  note: "today" | IsoDate; titleRef: TitleRef;
}) {
  const today = useToday();
  const entries = useTodoEntries();
  const feedError = useTodoFeedError();
  const retryFeed = useTodoFeedRetry();
  const held = useStripHold();
  const due = entries === null ? [] : stripEntries(entries, note, today);
  const box = useLazy(loadBox, due.length === 0);
  const noFeed = entries === null && feedError !== null;
  const noBox = box.status === "error" && due.length > 0;

  const shown = useRef(NOTHING_SHOWN);
  const { rows, failed } = stripView({
    held, shown: shown.current, entries: entries ?? [],
    now: { rows: box.status === "ok" ? due : [], failed: noFeed || noBox },
  });
  useLayoutEffect(() => { shown.current = { rows, failed }; });

  if (failed) {
    const retry = () => {
      if (noFeed) retryFeed();
      if (box.status === "error") box.retry();
    };
    return (
      <p className="due-strip-failed" role="status">
        Could not load what is due.
        <button type="button" className="btn-secondary btn-compact"
                onClick={retry}>Retry</button>
      </p>
    );
  }
  if (box.status !== "ok") return null;
  // With no rows too: its last notice may still be up.
  const Box = box.value;
  return <Box rows={rows} note={note} today={today} titleRef={titleRef} />;
}

/** The strip of the page `title`, if it has one. */
export function PageDueStrip({ title, titleRef }: {
  title: CanonicalTitle; titleRef: TitleRef;
}) {
  // Midnight makes today's note a past day's, which has none.
  const note = useStill(stripNote(title, useToday()), useStripHold());
  return note !== null && <DueStrip note={note} titleRef={titleRef} />;
}
