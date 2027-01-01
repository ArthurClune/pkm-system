import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeliveryOutcome, WriteTicket } from "../sync/opQueue";
import { canonicalTitleOf, defer, ticketIdOf } from "../test-helpers";
import { trackActiveOutlineWrite, trackLeftoverWrite } from "./outlineSessions";
import type { ReadSource } from "./outlineState";
import { followRename } from "./followPages";
import { moveMark, titleSince } from "./knownPages";
import { readOwnWrites } from "./readOwnWrites";

const PAGE = canonicalTitleOf("Page");
const OTHER = canonicalTitleOf("Other");

let out: ReturnType<typeof defer<DeliveryOutcome>>;
let asked: ReadSource[];
let n = 0;

/** A write to PAGE that is on its way. */
function write(stored = true) {
  const ticket: WriteTicket = {
    id: ticketIdOf(`own-${n++}`), scope: ["page", PAGE],
    delivered: out.promise,
    settled: Promise.resolve(stored ? { status: "persisted", pending: 1 }
      : { status: "failed", error: "no room", pending: 1 }),
  };
  trackActiveOutlineWrite(ticket, []);
}
const read = (replica: string | null, title = PAGE) =>
  readOwnWrites(() => [title], async (source) => {
    asked.push(source);
    return source === "replica" ? replica : "server's";
  }, (answer) => `${answer} + own`);

beforeEach(() => {
  vi.useFakeTimers();
  out = defer();
  asked = [];
});
afterEach(async () => {
  out.resolve({ status: "delivered" });
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
});

it("asks the server when nothing is on its way to the page", async () => {
  write();
  expect(await read("own", OTHER)).toBe("server's");
  expect(asked).toEqual(["server"]);
});

it("asks this device's copy while a write of an earlier page load waits, "
  + "which does not say what pages it is on", async () => {
  trackLeftoverWrite({
    id: ticketIdOf(`own-${n++}`), scope: [], delivered: out.promise,
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
  }, []);
  expect(await read("own", OTHER)).toBe("own");
});

it("asks this device's copy while a write to the page is on its way",
  async () => {
    write();
    expect(await read("own")).toBe("own");
  });

it.each([["has no answer", true], ["did not take the write", false]])(
  "puts the write on the server's answer when the copy %s, without waiting "
    + "for it to be delivered", async (_, stored) => {
    write(stored);
    expect(await read(null)).toBe("server's + own");
    expect(asked.at(-1)).toBe("server");
  });

it("leaves out a write that was refused by the time the server answers",
  async () => {
    write(false);
    const answer = read(null);
    out.resolve({ status: "failed", error: "no" });
    expect(await answer).toBe("server's");
  });

it("reads again when the page is written to meanwhile", async () => {
  const answers = ["before", "after"];
  expect(await readOwnWrites(() => [PAGE], async (source) => {
    asked.push(source);
    if (answers.length === 2) write();
    return answers.shift() ?? null;
  }, (answer) => answer)).toBe("after");
  expect(asked).toEqual(["server", "replica"]);
});

it.each([
  ["answered", false, [OTHER], `of ${OTHER}`],
  ["refused", true, [OTHER], `of ${OTHER}`],
  ["answered, and back", false, [OTHER, PAGE], `of ${PAGE}, again`],
])("reads again when the page is renamed before it is %s",
   async (_, fails, names, expected) => {
    const since = moveMark();
    const title = () => titleSince(PAGE, since);
    let reads = 0;
    expect(await readOwnWrites(() => [title()], async () => {
      const asked = title();
      if (++reads > 1) return `of ${asked}${asked === PAGE ? ", again" : ""}`;
      for (const name of names) followRename(title(), name, false);
      if (fails) throw new Error("not found");
      return `of ${asked}`;
    }, (answer) => answer)).toBe(expected);
  });
