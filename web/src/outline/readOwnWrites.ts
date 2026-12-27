// pattern: Imperative Shell
// A read of pages that this tab may have written to a moment ago, for a
// replay that needs their text as those writes leave it. The server may not
// have them yet, and a hash of the text it gives would come back as a
// conflict with the user's own change.
import type { CanonicalTitle } from "../api/brands";
import { writesWaitingOn, type WaitingWrite } from "./outlineSessions";
import type { ReadSource } from "./outlineState";

/** `read` gives null when the replica cannot answer. */
type Read<T> = (source: ReadSource) => Promise<T | null>;
/** An answer as one more write leaves it. The answer may have it already. */
type Put<T> = (answer: T, write: WaitingWrite) => T;

async function readWith<T>(waiting: readonly WaitingWrite[], read: Read<T>,
                           put: Put<T>): Promise<T | null> {
  if (waiting.length === 0) return read("server");
  const refused = new Set<WaitingWrite>();
  for (const write of waiting) {
    void write.ticket.delivered.then((outcome) => {
      if (outcome.status === "failed") refused.add(write);
    });
  }
  const stored = await Promise.all(waiting.map((w) => w.ticket.settled));
  if (stored.every((o) => o.status === "persisted")) {
    const answer = await read("replica");
    if (answer !== null) return answer;
  }
  // No copy on this device has them, so they go on the server's answer. It is
  // not worth waiting for them to be delivered: on a slow link the undo would
  // seem to do nothing.
  const answer = await read("server");
  return answer === null ? null
    : waiting.filter((w) => !refused.has(w)).reduce(put, answer);
}

export async function readOwnWrites<T>(
  titles: readonly CanonicalTitle[], read: Read<T>, put: Put<T>,
): Promise<T | null> {
  for (;;) {
    const waiting = writesWaitingOn(titles);
    const known = new Set(waiting.map((w) => w.ticket));
    const answer = await readWith(waiting, read, put);
    // One made meanwhile may be missing from it.
    if (writesWaitingOn(titles).every((w) => known.has(w.ticket))) {
      return answer;
    }
  }
}
