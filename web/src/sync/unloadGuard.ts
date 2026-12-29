// pattern: Imperative Shell
// The page's one beforeunload listener: the only hook a browser gives before
// a reload or tab close discards what is only in this tab. Each owner says
// what it would lose when the page is about to go, and may save it there
// instead of asking.
//
// The listener is attached only while an owner has something to lose: one
// that stays attached keeps the page out of Firefox's back/forward cache.
//
// This is a desktop-only protection. beforeunload is unreliable in an iOS
// standalone PWA — the same sandboxing that suppresses window.confirm there
// (see useConfirm) — so this guard must not be described as covering the
// hazard everywhere; OfflineIndicator's own Reload confirm exists precisely
// because this does not hold on iPad.
import { useEffect } from "react";
import type { OpQueue } from "./opQueue";

/** Called as the page is about to go; true when the browser must ask. */
type Asks = () => boolean;

const owners = new Map<symbol, Asks>();

const onBeforeUnload = (event: BeforeUnloadEvent): void => {
  // Copied first: a draft that one owner saves can make the queue an owner.
  const answers = [...owners.values()].map((asks) => asks());
  if (!answers.includes(true)) return;
  event.preventDefault();
  // Legacy signal some browsers still require instead of preventDefault.
  event.returnValue = true;
};

/** `owner` has something a reload would lose, or with null, no longer has. */
export function guardUnload(owner: symbol, asks: Asks | null): void {
  const attached = owners.size > 0;
  if (asks === null) owners.delete(owner);
  else owners.set(owner, asks);
  const needed = owners.size > 0;
  if (needed === attached) return;
  if (needed) window.addEventListener("beforeunload", onBeforeUnload);
  else window.removeEventListener("beforeunload", onBeforeUnload);
}

/** Asks while the queue holds a batch that is only in this tab, with no copy
 * on the device, unless it `keepsUp`: where nothing can be copied, every
 * edit is such a batch for a moment. Heard from the queue
 * directly, not through React state, which would render every outline twice
 * more for each edit. */
export function useUnloadGuard(
  queue: Pick<OpQueue, "atRisk" | "onAtRisk">,
  keepsUp: () => boolean,
): void {
  useEffect(() => {
    const owner = Symbol("op queue");
    const update = () => guardUnload(owner, queue.atRisk() ? () => !keepsUp() : null);
    const off = queue.onAtRisk(update);
    // A child's effect may have written before this one ran.
    update();
    return () => {
      off();
      guardUnload(owner, null);
    };
  }, [queue, keepsUp]);
}
