// pattern: Imperative Shell
// One feed of todos for the whole app, above the nav and the routes. The
// context value is a store that never changes identity, read through
// useSyncExternalStore, so a feed change re-renders only the components whose
// own reading of it changed.
import { createContext, useCallback, useContext, useEffect, useRef, useState,
         useSyncExternalStore, type ReactNode } from "react";
import type { BlockUid, RawTitle } from "../api/brands";
import { useResync, useSyncActions, useSyncHealth } from "../sync/SyncProvider";
import { useToday } from "../useToday";
import { createFeedStore, type FeedStore } from "./feedStore";
import { overdueCount } from "./openTodos";
import type { TodoEntry } from "./sections";

// Outside a provider the feed is one that never starts: empty, no requests.
const FeedContext = createContext<FeedStore>(createFeedStore(() => true));

export function TodoFeedProvider({ children }: { children: ReactNode }) {
  const { status } = useSyncHealth();
  const statusRef = useRef(status);
  statusRef.current = status;
  const [store] = useState(
    () => createFeedStore(() => statusRef.current === "connected"));
  const sync = useSyncActions();

  // Children's effects run first, so the view's own request goes out before
  // the feed's.
  useEffect(() => store.start(), [store]);
  useEffect(() => sync.subscribeLocal(store.local), [sync, store]);
  useEffect(() => sync.subscribe((batch) => store.remote(batch.ops, batch.ts)),
            [sync, store]);
  useEffect(() => sync.subscribeOtherWrites(store.outdated), [sync, store]);
  useResync(store.resync);
  const lastStatus = useRef(status);
  useEffect(() => {
    // An answer the replica gave while offline can lack a batch told just
    // before the drop, though its load covers that batch. The first
    // connection reloads only after a load that failed, or each start would
    // read everything twice. What
    // another device writes between the first answer and the first socket is
    // missed until the next load, as it is in the other views.
    if (status === "connected" && (
      lastStatus.current === "reconnecting" || store.error() !== null)) {
      store.outdated();
    }
    lastStatus.current = status;
  }, [status, store]);

  return <FeedContext.Provider value={store}>{children}</FeedContext.Provider>;
}

/** Null until the first load lands. */
export function useTodoEntries(): readonly TodoEntry[] | null {
  const store = useContext(FeedContext);
  return useSyncExternalStore(store.subscribe, store.entries);
}

/** Why the last load failed; the entries stay as they were. */
export function useTodoFeedError(): string | null {
  const store = useContext(FeedContext);
  return useSyncExternalStore(store.subscribe, store.error);
}

/** Whether the entries were read with the finished todos: false on a page
 * that has just asked for them. */
export function useTodoFeedHoldsDone(): boolean {
  const store = useContext(FeedContext);
  return useSyncExternalStore(store.subscribe, store.holdsDone);
}

/** Refreshes on mount, once no longer `skip`, and for each new `page`; with
 * `done`, the feed also holds finished todos while mounted. */
export function useTodoFeedRefresh(
  { done, skip = false, page }: {
    done: boolean; skip?: boolean; page?: RawTitle;
  },
): void {
  const store = useContext(FeedContext);
  useEffect(() => {
    if (skip) return;
    const release = done ? store.needDone() : undefined;
    store.ask();
    return release;
  }, [store, done, skip, page]);
}

/** Loads again after a failure. */
export function useTodoFeedRetry(): () => void {
  return useContext(FeedContext).ask;
}

export function useOverdueCount(): number {
  const store = useContext(FeedContext);
  const today = useToday();
  return useSyncExternalStore(
    store.subscribe, () => overdueCount(store.entries() ?? [], today));
}

/** The feed's current text for a uid, for a write to transform: what it is
 * when called, which may be newer than the last render. */
export function useTodoText(): (uid: BlockUid) => string | null {
  const store = useContext(FeedContext);
  return useCallback(
    (uid) => store.entries()?.find((e) => e.uid === uid)?.text ?? null,
    [store]);
}
