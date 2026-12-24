// pattern: Imperative Shell
// A read of pages that this tab may have written to a moment ago, for a
// replay that needs their text as those writes leave it. The server may not
// have them yet, and a hash of the text it gives would come back as a
// conflict with the user's own change.
import { REFRESH_WAIT_MS } from "../api/client";
import type { CanonicalTitle } from "../api/brands";
import { writesWaitingOn } from "./outlineSessions";
import type { WriteTicket } from "../sync/opQueue";
import type { ReadSource } from "./outlineState";

const wait = () =>
  new Promise((resolve) => { setTimeout(resolve, REFRESH_WAIT_MS); });

/** `read` gives null when the replica cannot answer. */
type Read<T> = (source: ReadSource) => Promise<T | null>;

async function readWith<T>(waiting: readonly WriteTicket[],
                           read: Read<T>): Promise<T | null> {
  if (waiting.length > 0) {
    const stored = await Promise.all(waiting.map((w) => w.settled));
    if (stored.every((o) => o.status === "persisted")) {
      const answer = await read("replica");
      if (answer !== null) return answer;
    }
    // No copy on this device has them, so the server must; not for ever,
    // since they may be waiting for a connection.
    await Promise.race([Promise.all(waiting.map((w) => w.delivered)), wait()]);
  }
  return read("server");
}

export async function readOwnWrites<T>(
  titles: readonly CanonicalTitle[], read: Read<T>,
): Promise<T | null> {
  for (;;) {
    const waiting = writesWaitingOn(titles);
    const answer = await readWith(waiting, read);
    // One made meanwhile may be missing from it.
    if (writesWaitingOn(titles).every((w) => waiting.includes(w))) {
      return answer;
    }
  }
}
