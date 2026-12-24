// pattern: Imperative Shell
// A read of pages that this tab may have written to a moment ago, for a
// replay that needs their text as those writes leave it. The server may not
// have them yet, and a hash of the text it gives would come back as a
// conflict with the user's own change.
import { REFRESH_WAIT_MS } from "../api/client";
import type { CanonicalTitle } from "../api/brands";
import { writesWaitingOn } from "./outlineSessions";
import type { ReadSource } from "./outlineState";

const wait = () =>
  new Promise((resolve) => { setTimeout(resolve, REFRESH_WAIT_MS); });

/** `read` gives null when the replica cannot answer. */
export async function readOwnWrites<T>(
  titles: readonly CanonicalTitle[],
  read: (source: ReadSource) => Promise<T | null>,
): Promise<T | null> {
  const waiting = writesWaitingOn(titles);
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
