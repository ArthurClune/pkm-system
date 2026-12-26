// pattern: Imperative Shell
// A component whose chunk loads on first use, so a page without one never
// pays for it in the entry chunk.
import { useEffect, useState } from "react";
import { reloadIfSafe } from "../cleanReload";

export interface Loader<T> {
  (): Promise<T>;
  /** The loaded value once the load has resolved. */
  peek(): T | undefined;
}

/** One load shared by every caller; a failed one is forgotten, so the next
 * mount retries instead of replaying the rejection. */
export function lazyLoader<T>(load: () => Promise<T>): Loader<T> {
  let promise: Promise<T> | null = null;
  let loaded: T | undefined;
  const get = () => promise ??= load().then(
    (value) => (loaded = value),
    (e: unknown) => { promise = null; throw e; });
  return Object.assign(get, { peek: () => loaded });
}

export type Lazy<T> =
  | { status: "loading" }
  | { status: "ok"; value: T }
  | { status: "error"; message: string; retry: () => void };

/** What `load` gave; nothing loads while `skip`. A mount after the load
 * has resolved starts with the value, so it renders the loaded component on
 * its first render instead of a placeholder for a frame.
 *
 * `retry` loads again, and reloads the page if that fails too while the
 * server answers: Safari keeps a failed import, and fails every later one of
 * the same address without a request, until the document goes. */
export function useLazy<T>(load: Loader<T>, skip = false): Lazy<T> {
  const [state, setState] = useState<Lazy<T>>(() => {
    const value = load.peek();
    return value === undefined ? { status: "loading" } : { status: "ok", value };
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (skip) return;
    let live = true;
    load().then(
      (value) => { if (live) setState({ status: "ok", value }); },
      async (e: unknown) => {
        if (attempt > 0 && await reloadIfSafe(() => live)) return;
        if (!live) return;
        setState({ status: "error", message: String(e), retry: () => {
          setState({ status: "loading" });
          setAttempt(attempt + 1);
        } });
      });
    return () => { live = false; };
  }, [load, skip, attempt]);
  return state;
}
