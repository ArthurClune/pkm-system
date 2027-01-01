// pattern: Imperative Shell
// The changes feed for a tab that has no replica, which nothing else reads
// it for: only to hear where the pages it has open have gone. It starts at
// the head, since what the tab reads is as the server has it.
import type { SyncSeq } from "../api/brands";
import { coalesce } from "./coalesce";
import { windowOfChanges, type HearPages } from "./pageMoves";
import { changesOfWire } from "./wire";

/** The server's answer to a cursor past its head is the head, and no rows.
 * The largest cursor it takes, which no number here can hold exactly. */
export const PAST_ANY_HEAD = "9223372036854775807";

export interface PageFeed {
  /** Reads to the head, as of the call or later. Never rejects: what a
   * failed read missed is in the next. */
  catchUp(): Promise<void>;
}

export function createPageFeed({ fetchJson, hearPages }: {
  fetchJson: (path: string) => Promise<unknown>;
  hearPages: HearPages;
}): PageFeed {
  let at: { since: SyncSeq; generation: string } | null = null;

  const readOn = coalesce(async () => {
    for (let more = true; more;) {
      const feed = changesOfWire(await fetchJson(
        `/api/sync/changes?since=${at?.since ?? PAST_ANY_HEAD}`));
      const { generation, next_since: next } = feed;
      if (at === null || feed.reset || generation !== at.generation) {
        if (at !== null) hearPages(null);
        at = { since: feed.latest_seq, generation };
        return;
      }
      more = next > at.since && next < feed.latest_seq;
      at = { since: next, generation };
      hearPages(windowOfChanges(feed));
    }
  }, { merge: () => undefined });

  return { catchUp: () => readOn(undefined).catch(() => undefined) };
}
