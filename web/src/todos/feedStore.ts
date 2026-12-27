// pattern: Imperative Shell
// The todo feed's one instance: holds feed.ts's state, runs the loads
// feedLoads.ts plans, and turns the queue's tickets into the feed's events.
// It reads and starts nothing until `start`, and nothing after its stop.
import type { BlockOp } from "../api/ops";
import { apiGet } from "../api/typedClient";
import { listeners } from "../sync/listeners";
import { QueueDisposedError } from "../sync/opQueue";
import type { LocalBatch } from "../sync/session";
import { plainSpaceTitleCanonicalizationNow,
         titleReaderFor } from "../sync/titleCanonicalization";
import { feedEntries, initialFeed, stepFeed, type FeedEvent } from "./feed";
import { answerEntries, failureCause, onlyPage, planLoad,
         type LoadCause } from "./feedLoads";
import type { TodoEntry } from "./sections";

export const RELOAD_DELAY_MS = 300;

export interface FeedStore {
  subscribe(fn: () => void): () => void;
  entries(): readonly TodoEntry[] | null;
  error(): string | null;
  /** Whether the last load to land read the finished todos too. */
  holdsDone(): boolean;
  /** Loads, and keeps loading as needed until the returned stop. */
  start(): () => void;
  /** Loads unless a live load will serve. */
  ask(): void;
  /** News may have been missed. */
  resync(): void;
  /** The server may hold a change the feed was not told of. Loads after the
   * same wait as an edit. */
  outdated(): void;
  /** Has loads read finished todos too, until the returned release. */
  needDone(): () => void;
  local(batch: LocalBatch): void;
  remote(ops: readonly BlockOp[], ts: number): void;
}

async function readTodos(done: boolean): Promise<TodoEntry[]> {
  // no-store: a browser may hold a request back behind an unfinished one for
  // the same URL, to share its answer.
  const read = (status: "open" | "done") =>
    apiGet("/api/todos", { query: { status }, init: { cache: "no-store" } });
  return answerEntries(
    await Promise.all(done ? [read("open"), read("done")] : [read("open")]));
}

export function createFeedStore(connected: () => boolean): FeedStore {
  let feed = initialFeed;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastLoad = 0;
  let liveReadsDone = false;
  let doneNeeds = 0;
  let triedAgain = false;
  let holdsDone = false;
  const changed = listeners<void>();

  const load = () => {
    clearTimeout(timer);
    const id = ++lastLoad;
    liveReadsDone = doneNeeds > 0;
    // Before the request: what is told once it has left may be missing from
    // its answer, so must not count as covered by it.
    feed = stepFeed(feed, { type: "load-started", load: id });
    const done = liveReadsDone;
    void readTodos(done).then(
      (entries) => {
        // Before the listeners hear of it. A superseded load lands nothing.
        if (id === lastLoad) holdsDone = done;
        tell({ type: "loaded", load: id, entries });
      },
      (e: unknown) => {
        // The connection coming up is what loads again after a failure while
        // it was down.
        const tryAgain = !triedAgain && running && connected()
          && feed.load === id && feed.base === null;
        triedAgain ||= tryAgain;
        tell({ type: "load-failed", load: id, message: String(e) },
             failureCause(feed, tryAgain));
      });
  };

  const plan = (cause: LoadCause) => {
    if (!running) return;
    const next = planLoad(
      cause, feed, { needed: doneNeeds > 0, live: liveReadsDone });
    if (next === "now") {
      load();
    } else if (next === "soon") {
      clearTimeout(timer);
      timer = setTimeout(load, RELOAD_DELAY_MS);
    }
  };

  /** Whether the event changed the feed. */
  const tell = (event: FeedEvent, cause: LoadCause = "change"): boolean => {
    const next = stepFeed(feed, event);
    if (next === feed) return false;
    feed = next;
    plan(cause);
    changed.emit();
    return true;
  };

  const want = (cause: LoadCause) => {
    feed = stepFeed(feed, { type: "want" });
    plan(cause);
  };

  return {
    subscribe: changed.add,
    entries: () => feedEntries(feed),
    error: () => feed.error,
    holdsDone: () => holdsDone,
    start: () => {
      running = true;
      plan("ask");
      return () => {
        running = false;
        clearTimeout(timer);
      };
    },
    ask: () => plan("ask"),
    resync: () => want("resync"),
    outdated: () => want("change"),
    needDone: () => {
      doneNeeds += 1;
      return () => { doneNeeds -= 1; };
    },
    local: ({ ticket, ops, leftover }) => {
      const { id } = ticket;
      const page = onlyPage(ticket.scope);
      const title = page === null ? null
        : titleReaderFor(plainSpaceTitleCanonicalizationNow())(page);
      if (!tell({ type: "local", id, ops, title, nowMs: Date.now(),
                  leftover })) return;
      void ticket.settled.then((outcome) => {
        // Connected, a load reads the server, which has it only once
        // delivered. A failed settle left the replica without it.
        if (outcome.status === "persisted" && !connected()) {
          // A failed load left a reload wanted, so this may change nothing.
          if (!tell({ type: "stored", id })) plan("change");
        }
      });
      void ticket.delivered.then((outcome) => {
        if (outcome.status === "delivered") tell({ type: "delivered", id });
        // Every other failure is a refusal, after which the server never
        // gets the batch.
        else if (!(outcome.error instanceof QueueDisposedError)) {
          tell({ type: "dropped", id });
        }
      });
    },
    remote: (ops, ts) => { tell({ type: "remote", ops, nowMs: ts }); },
  };
}
