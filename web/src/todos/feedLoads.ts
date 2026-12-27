// pattern: Functional Core
// When the todo feed reads `/api/todos`, and what the answers hold. A wrong
// plan shows up as a request loop: but for one more try of a first load, an
// answer or a failure must never lead to another request unless something new
// was told.

import type { BlockUid } from "../api/brands";
import type { TodosPayload } from "../api/payloads";
import type { FeedState } from "./feed";
import type { TodoEntry } from "./sections";

export type LoadCause =
  /** The app starting, a view mounting, or Retry. */
  | "ask"
  /** Local state may have diverged from the server's. */
  | "resync"
  /** The feed moved or may be out of date: a batch, news of one, an answer,
   * a write that is no batch, a reconnect, or a failure to try again after. */
  | "change"
  /** A load failed with nothing told since it began, and is not tried
   * again. */
  | "failure";

/** `soon` waits RELOAD_DELAY_MS from the last such plan. */
export type LoadPlan = "now" | "soon" | "none";

/** Whether finished todos are needed, and whether the live load reads
 * them. */
export interface DoneReads { needed: boolean; live: boolean }

export function planLoad(
  cause: LoadCause, feed: Pick<FeedState, "load" | "wanted">, done: DoneReads,
): LoadPlan {
  switch (cause) {
    case "ask":
      // A live load is recent enough to share.
      return feed.load === null || (done.needed && !done.live)
        ? "now" : "none";
    case "resync":
      return "now";
    case "change":
      // With a load live, its answer makes the next plan.
      return feed.wanted && feed.load === null ? "soon" : "none";
    case "failure":
      return "none";
  }
}

/** The cause a failed load gives, from the feed as it was before it failed:
 * a load's start clears `wanted`, so if it is set, something was told since
 * that no load has asked for. `tryAgain` when it is a first load with its one
 * more try to come. */
export function failureCause(
  before: Pick<FeedState, "wanted">, tryAgain: boolean,
): LoadCause {
  return before.wanted || tryAgain ? "change" : "failure";
}

/** The page a write's scope names, when it names just one. */
export function onlyPage(scope: readonly string[]): string | null {
  const [kind, ...titles] = scope;
  return kind === "page" && new Set(titles).size === 1 ? titles[0] : null;
}

/** The answers' todos in order. Each status is its own read, so a todo
 * changed between two of them can be in both. */
export function answerEntries(answers: readonly TodosPayload[]): TodoEntry[] {
  const byUid = new Map<BlockUid, TodoEntry>();
  for (const { groups } of answers) {
    for (const { page_title, items } of groups) {
      for (const item of items) {
        const other = byUid.get(item.uid);
        if (other && (other.updated_at ?? 0) > (item.updated_at ?? 0)) continue;
        byUid.set(item.uid, { ...item, page_title });
      }
    }
  }
  return [...byUid.values()];
}
