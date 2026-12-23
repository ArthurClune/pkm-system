// pattern: Imperative Shell
// The local calendar day, re-read when the window is next looked at rather
// than on a timer. The snapshot is a string, so a wake on the same day
// renders nothing. One pair of listeners serves every subscriber, as a page
// holds many chips.
import { useSyncExternalStore } from "react";
import type { IsoDate } from "./api/brands";
import { isoDate } from "./grammar/isoDate";

const listeners = new Set<() => void>();

function notifyAll() {
  listeners.forEach((listener) => listener());
}

function subscribe(onStoreChange: () => void): () => void {
  if (listeners.size === 0) {
    document.addEventListener("visibilitychange", notifyAll);
    window.addEventListener("focus", notifyAll);
  }
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
    if (listeners.size === 0) {
      document.removeEventListener("visibilitychange", notifyAll);
      window.removeEventListener("focus", notifyAll);
    }
  };
}

const readToday = (): IsoDate => isoDate(new Date());

export function useToday(): IsoDate {
  return useSyncExternalStore(subscribe, readToday);
}
