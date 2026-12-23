// pattern: Imperative Shell
// The local calendar day, re-read at local midnight and when the window is
// next looked at. The snapshot is a string, so a wake on the same day renders
// nothing. One timer and one pair of listeners serve every subscriber, as a
// page holds many chips.
import { useSyncExternalStore } from "react";
import type { IsoDate } from "./api/brands";
import { addDays, dateOfIso, isoDate } from "./grammar/isoDate";

const listeners = new Set<() => void>();
let midnight: ReturnType<typeof setTimeout> | undefined;

const readToday = (): IsoDate => isoDate(new Date());

/** (Re)sets the timer for the next local midnight. */
function arm() {
  clearTimeout(midnight);
  const next = dateOfIso(addDays(readToday(), 1));
  midnight = setTimeout(wake, next.getTime() - Date.now());
}

/** Also re-arms: a timer does not keep pace with a sleeping machine or a
 * changed clock, and one that comes early has to wait again. */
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
      clearTimeout(midnight);
    }
  };
}

export function useToday(): IsoDate {
  return useSyncExternalStore(subscribe, readToday);
}
