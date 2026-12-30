// @vitest-environment node
// When the views are refreshed for text put back, and what is heard when.
// session.putBack.test.ts has the same flow over the real queue and replica.
import { afterEach, describe, expect, test, vi } from "vitest";
import { batchIdOf, clientIdOf, defer, fakeUnstoredEnv, ticketIdOf, uidOf }
  from "../test-helpers";
import type { DeliveryOutcome, PutBackOutcome } from "./opQueue";
import { CLAIM_LIMIT_MS, createPutBackFlow } from "./putBackFlow";
import { createUnstoredStore, type Claim, type UnstoredStore }
  from "./unstoredStore";

// The real one, for the tests that hold the clock.
const later = setTimeout;
const turn = () => new Promise((done) => { later(done, 0); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The flow beside a tab that keeps one batch, over a queue that answers as
 * `status` says, with one ticket unless it had `nothing` to send. */
async function flow(status: "stored" | "lane", { dead, nothing = false }:
                    { dead: boolean; nothing?: boolean }) {
  const env = fakeUnstoredEnv();
  const tab = createUnstoredStore(env.tab(clientIdOf("tab")));
  const unstored = createUnstoredStore(env.tab(clientIdOf("next")));
  await turn();
  tab.putBatch(batchIdOf("b1"), [{ op: "delete", uid: uidOf("tuid-a") }], null);
  if (dead) env.kill(clientIdOf("tab"));
  const delivered = defer<DeliveryOutcome>();
  const outcome: PutBackOutcome = { status, refused: [], left: [], tickets: nothing ? [] : [{
    id: ticketIdOf("t1"), scope: [], delivered: delivered.promise,
    settled: Promise.resolve({ status: "persisted", pending: 1 }) }] };
  const refresh = vi.fn(async () => undefined);
  const reread = vi.fn();
  const putBackLate = vi.fn(async () => outcome);
  let live = true;
  const made = createPutBackFlow({
    unstored, live: () => live, showRefused: () => undefined, refresh, reread,
    queue: { putBackLate,
             putBack: async (claims) => { await claims; return outcome; } },
  });
  return { made, refresh, reread, putBackLate, delivered,
           unmount: () => { live = false; },
           endTab: () => env.kill(clientIdOf("tab")) };
}

test("what startup stores needs no refresh: it is told as a leftover",
async () => {
  const { made, refresh, reread, delivered } =
    await flow("stored", { dead: true });
  await made.begin()?.();
  delivered.resolve({ status: "delivered" });
  await turn();
  expect(refresh).not.toHaveBeenCalled();
  expect(reread).not.toHaveBeenCalled();
});

test.each([
  { status: "delivered" }, { status: "failed", error: new Error("refused") },
] satisfies DeliveryOutcome[])(
  "what went to the lane is refreshed for once the server has answered: "
  + "$status", async (answer) => {
  const { made, refresh, delivered } = await flow("lane", { dead: true });
  await made.begin()?.();
  await turn();
  expect(refresh).not.toHaveBeenCalled();
  delivered.resolve(answer);
  await turn();
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("so is a claim that comes later", async () => {
  const { made, refresh, delivered, endTab } =
    await flow("stored", { dead: false });
  await made.begin()?.();
  endTab();
  await turn();
  expect(refresh).not.toHaveBeenCalled();
  delivered.resolve({ status: "delivered" });
  await turn();
  expect(refresh).toHaveBeenCalledTimes(1);
});

describe("once a later claim is put back, the views read again", () => {
  /** How often, before the server has any of it. */
  async function reads(status: "stored" | "lane", nothing = false) {
    const { made, reread, refresh, endTab } =
      await flow(status, { dead: false, nothing });
    await made.begin()?.();
    expect(reread).not.toHaveBeenCalled();
    endTab();
    await turn();
    if (!nothing) expect(refresh).not.toHaveBeenCalled();
    return reread.mock.calls.length;
  }

  test("once, for what the replica now holds", async () => {
    expect(await reads("stored")).toBe(1);
  });
  test("not when nothing was stored", async () => {
    expect(await reads("stored", true)).toBe(0);
  });
  test("not for the lane, which no view reads", async () => {
    expect(await reads("lane")).toBe(0);
  });

  test("not once the owner has unmounted", async () => {
    const { made, reread, putBackLate, unmount, endTab } =
      await flow("stored", { dead: false });
    await made.begin()?.();
    const store = putBackLate.getMockImplementation()!;
    putBackLate.mockImplementation(() => { unmount(); return store(); });
    endTab();
    await turn();
    expect(putBackLate).toHaveBeenCalledTimes(1);
    expect(reread).not.toHaveBeenCalled();
  });
});

test("a flow that has ended takes no later claim", async () => {
  const { made, putBackLate, endTab } = await flow("stored", { dead: false });
  await made.begin()?.();
  made.dispose();
  endTab();
  await turn();
  expect(putBackLate).not.toHaveBeenCalled();
});

describe("the wait for the locks at startup", () => {
  /** The flow over dead tabs a and b, each with a batch. The answer about a
   * tab's lock waits for its `answer`. */
  async function waiting() {
    const env = fakeUnstoredEnv();
    for (const name of ["a", "b"]) {
      const store = createUnstoredStore(env.tab(clientIdOf(name)));
      await turn();
      store.putBatch(batchIdOf(`of-${name}`),
                     [{ op: "delete", uid: uidOf("tuid-a") }], null);
      env.kill(clientIdOf(name));
    }
    const answer = { a: defer<void>(), b: defer<void>() };
    const tab = env.tab(clientIdOf("next"));
    const unstored: UnstoredStore = createUnstoredStore({ ...tab, locks: {
      request: async (name, options, callback) => {
        if (name.endsWith(".a")) await answer.a.promise;
        if (name.endsWith(".b")) await answer.b.promise;
        return tab.locks.request(name, options, callback);
      } } });
    await turn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let live = true;
    const idsOf = (claims: readonly Claim[]) =>
      claims.flatMap((c) => c.entries.map((e) => e.id));
    const atStartup: string[][] = [];
    const late: string[][] = [];
    const none: PutBackOutcome =
      { status: "stored", tickets: [], refused: [], left: [] };
    const made = createPutBackFlow({
      unstored, live: () => live, showRefused: () => undefined,
      refresh: async () => undefined, reread: () => undefined,
      queue: {
        putBack: async (claims) => { atStartup.push(idsOf(await claims)); return none; },
        putBackLate: async (claim) => { late.push(idsOf([claim])); return none; },
      },
    });
    const locks = () => Object.keys(env.held()).map((n) => n.split(".").at(-1));
    return { made, answer, atStartup, late, locks,
             end: () => { live = false; made.dispose(); } };
  }

  test("ends at the limit with the claims that came, and later ones go in "
    + "when they come", async () => {
    const { made, answer, atStartup, late } = await waiting();
    const warned = vi.spyOn(console, "warn").mockReturnValue();
    let done = false;
    void made.begin()?.().then(() => { done = true; });
    answer.b.resolve();
    await turn();
    vi.advanceTimersByTime(CLAIM_LIMIT_MS - 1);
    await turn();
    expect(done).toBe(false);
    expect(warned).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await turn();
    expect(done).toBe(true);
    expect(warned.mock.calls).toEqual([
      ["unstored text from an earlier page load is still waiting"]]);
    expect(atStartup).toEqual([["of-b"]]);
    expect(late).toEqual([]);
    answer.a.resolve();
    await turn();
    expect(atStartup).toEqual([["of-b"]]);
    expect(late).toEqual([["of-a"]]);
    vi.advanceTimersByTime(CLAIM_LIMIT_MS);
    expect(warned).toHaveBeenCalledTimes(1);
  });

  test("ends with the last answer, and leaves no timer", async () => {
    const { made, answer, atStartup } = await waiting();
    const warned = vi.spyOn(console, "warn").mockReturnValue();
    const done = made.begin()?.();
    answer.a.resolve();
    answer.b.resolve();
    await done;
    expect(atStartup[0].sort()).toEqual(["of-a", "of-b"]);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(CLAIM_LIMIT_MS);
    expect(warned).not.toHaveBeenCalled();
  });

  test("ends with the session, whose timer goes; a claim that comes after is "
    + "given back", async () => {
    const { made, answer, late, locks, end } = await waiting();
    const warned = vi.spyOn(console, "warn").mockReturnValue();
    const done = made.begin()?.();
    answer.b.resolve();
    await turn();
    expect(locks()).toContain("b");
    end();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(CLAIM_LIMIT_MS);
    expect(warned).not.toHaveBeenCalled();
    await done;
    answer.a.resolve();
    await turn();
    expect(late).toEqual([]);
    expect(locks()).toEqual(["next"]);
  });
});
