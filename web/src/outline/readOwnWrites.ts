// pattern: Imperative Shell
// A read of pages that this tab may have written to a moment ago, for a
// replay that needs their text as those writes leave it. The server may not
// have them yet, and a hash of the text it gives would come back as a
// conflict with the user's own change.
import { REFRESH_WAIT_MS } from "../api/client";
import type { CanonicalTitle } from "../api/brands";
import { moveMark } from "./knownPages";
import { writesMadeOn, writesWaitingOn,
         type WaitingWrite } from "./outlineSessions";
import type { ReadSource } from "./outlineState";

/** What the pages are called now. */
type Titles = () => readonly CanonicalTitle[];
/** `read` gives null when the replica cannot answer. */
type Read<T> = (source: ReadSource) => Promise<T | null>;
/** An answer as one more write leaves it. The answer may have it already. */
type Put<T> = (answer: T, write: WaitingWrite) => T;

/** Whether it matters that an answer has the write already. A block placed
 * twice moves the ones after it along twice, and nothing in an answer tells
 * which writes it has. */
const places = ({ ops }: WaitingWrite): boolean =>
  ops.some(({ op }) => op === "create" || op === "move" || op === "delete");

/** An answer that was out when a page moved is none: it may be of another page
 * that had the title by then, even if this one has it back. */
async function readInPlace<T>(read: Read<T>,
                              source: ReadSource): Promise<T | null | "again"> {
  const asked = moveMark();
  const hasMoved = () => moveMark() !== asked;
  try {
    const answer = await read(source);
    return hasMoved() ? "again" : answer;
  } catch (e: unknown) {
    if (hasMoved()) return "again";
    throw e;
  }
}

/** The server's answer with this tab's waiting writes on it, or "again" when
 * it may have one that cannot be put on it twice. */
async function readServer<T>(waiting: readonly WaitingWrite[], read: Read<T>,
                             put: Put<T>, limit: () => Promise<void>,
): Promise<T | null | "again"> {
  const ended = new Map<WaitingWrite, "delivered" | "failed">();
  for (const write of waiting) {
    void write.ticket.delivered.then(({ status }) => {
      ended.set(write, status);
    });
  }
  const placing = waiting.filter(places);
  if (placing.length > 0) {
    // Not for ever, since they may be waiting for a connection.
    await Promise.race(
      [Promise.all(placing.map((w) => w.ticket.delivered)), limit()]);
  }
  const lacked = waiting.filter((w) => !ended.has(w));
  const answer = await readInPlace(read, "server");
  if (answer === null || answer === "again") return answer;
  if (lacked.some((w) => places(w) && ended.get(w) === "delivered")) {
    return "again";
  }
  return lacked.filter((w) => ended.get(w) !== "failed").reduce(put, answer);
}

async function readWith<T>(waiting: readonly WaitingWrite[], read: Read<T>,
                           put: Put<T>, limit: () => Promise<void>,
): Promise<T | null | "again"> {
  if (waiting.length === 0) return readInPlace(read, "server");
  const stored = await Promise.all(waiting.map((w) => w.ticket.settled));
  if (stored.every((o) => o.status === "persisted")) {
    const answer = await readInPlace(read, "replica");
    if (answer !== null) return answer;
  }
  // No copy on this device has them, so they go on the server's answer. It is
  // not worth waiting for a text to be delivered: on a slow link the undo
  // would seem to do nothing.
  return readServer(waiting, read, put, limit);
}

export async function readOwnWrites<T>(
  titles: Titles, read: Read<T>, put: Put<T>,
): Promise<T | null> {
  let wait: Promise<void> | null = null;
  const limit = () => wait ??= new Promise((resolve) => {
    setTimeout(resolve, REFRESH_WAIT_MS);
  });
  for (;;) {
    const made = writesMadeOn(titles());
    const answer = await readWith(writesWaitingOn(titles()), read, put, limit);
    // A write made meanwhile may be missing from it.
    if (answer !== "again" && writesMadeOn(titles()) === made) return answer;
  }
}
