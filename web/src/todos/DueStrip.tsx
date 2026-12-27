// pattern: Imperative Shell
// What is due, between a daily note's title and its outline. It lists todos
// where they are written and writes nothing to the note. This part, in the
// entry chunk, only loads the rest and says when that or the feed failed.
import type { RefObject } from "react";
import type { CanonicalTitle, IsoDate } from "../api/brands";
import { lazyLoader, useLazy } from "../components/lazyComponent";
import { LoadFailure } from "../components/LoadFailure";
import { dateForTitle } from "../replica/daily";
import { useToday } from "../useToday";
import { stripNote } from "./openTodos";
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
  const entries = useTodoEntries();
  const feedError = useTodoFeedError();
  const retryFeed = useTodoFeedRetry();
  // Subscribed before the box is there, which then knows of a press begun
  // earlier.
  const held = useStripHold();
  const box = useLazy(loadBox, entries === null || entries.length === 0);
  const noFeed = entries === null && feedError !== null;
  const failed = useStill(noFeed || box.status === "error", held, false);

  if (failed) {
    // With a second button, a phone has one line's room for fewer words.
    const again = box.status === "error" && box.again;
    const retry = () => {
      if (noFeed) retryFeed();
      if (box.status === "error") box.retry();
    };
    return (
      <p className="due-strip-failed" role="status">
        <LoadFailure retry={retry} again={again}
                     message={again ? "Todos not loaded."
                       : "Could not load what is due."} />
      </p>
    );
  }
  if (box.status !== "ok") return null;
  const Box = box.value;
  return <Box note={note} titleRef={titleRef} />;
}

/** The strip of the page `title`, if it has one. Mount it anew for another
 * title. */
export function PageDueStrip(props: {
  title: CanonicalTitle; titleRef: TitleRef;
}) {
  // Any other page never has one, so need not render for each press.
  return dateForTitle(props.title) !== null && <NoteDueStrip {...props} />;
}

function NoteDueStrip({ title, titleRef }: {
  title: CanonicalTitle; titleRef: TitleRef;
}) {
  // Midnight makes today's note a past day's, which has none.
  const note = useStill(stripNote(title, useToday()), useStripHold());
  return note !== null && <DueStrip note={note} titleRef={titleRef} />;
}
