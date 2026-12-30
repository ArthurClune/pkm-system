// pattern: Imperative Shell
// This page load's one store of text not yet stored (unstoredStore.ts), over
// the browser's localStorage and Web Locks. Importing it asks for the page
// load's lock, since nothing is kept until that is granted.
//
// The store outlives a sync session, and the app starts one session for each
// page load. A second would not be offered what the first released, nor take
// what the first had not stored: the next page load does. It would also go on
// as a page load with no replica if the first had found none.
import { clientId } from "./opQueue";
import { createUnstoredStore, type UnstoredStore } from "./unstoredStore";

/** What `read` gives, or null in a browser that lacks it or, as Safari does
 * with cookies blocked, throws on reading it. */
function orNull<T>(read: () => T | undefined): T | null {
  try { return read() ?? null; } catch { return null; }
}

export const appUnstored: UnstoredStore = createUnstoredStore({
  owner: clientId,
  storage: orNull(() => window.localStorage),
  // Typed as always there, but missing outside a secure context.
  locks: orNull((): LockManager | undefined => navigator.locks),
  onStorage: (fn) => {
    const hear = (event: StorageEvent): void => fn(event.key);
    window.addEventListener("storage", hear);
    return () => window.removeEventListener("storage", hear);
  },
  onShown: (fn) => {
    window.addEventListener("pageshow", fn);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") fn();
    });
  },
});
