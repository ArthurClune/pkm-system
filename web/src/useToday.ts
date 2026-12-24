// pattern: Imperative Shell
// The local calendar day, re-read at local midnight, every hour and when the
// window is next looked at. The snapshot is a string, so a wake on the same
// day renders nothing. One timer and one pair of listeners serve every
// subscriber, as a page holds many chips.
import { useSyncExternalStore } from "react";
import type { IsoDate } from "./api/brands";
import { addDays, dateOfIso, isoDate } from "./grammar/isoDate";

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

const readToday = (): IsoDate => isoDate(new Date());

const HOUR = 3_600_000;

/** (Re)sets the timer for the next local midnight, or for an hour's time:
 * a timer does not count sleep, so one set for the night could be a night
 * late. */
function arm() {
  clearTimeout(timer);
  const next = dateOfIso(addDays(readToday(), 1));
  timer = setTimeout(wake, Math.min(next.getTime() - Date.now(), HOUR));
}

/** Also re-arms: the clock may have changed, and a timer that comes early
 * has to wait again. */
function wake() {
  arm();
  listeners.forEach((listener) => listener());
}

function subscribe(onStoreChange: () => void): () => void {
  if (listeners.size === 0) {
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    arm();
  }
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
    if (listeners.size === 0) {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      clearTimeout(timer);
    }
  };
}

export function useToday(): IsoDate {
  return useSyncExternalStore(subscribe, readToday);
}
