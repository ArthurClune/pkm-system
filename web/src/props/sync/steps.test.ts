import { afterEach, beforeEach, expect, test, vi } from "vitest";

/** The suite's clock starts its interval as it loads: on the fake timers. */
const load = async () => {
  const [{ TIMED_OUT }, { waitUntil }] =
    await Promise.all([import("./quiesce"), import("./steps")]);
  return { TIMED_OUT, waitUntil };
};

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); });

test("waitUntil resolves once ready holds", async () => {
  const { waitUntil } = await load();
  let ready = false;
  const waiting = waitUntil(() => ready, 1_000);
  await vi.advanceTimersByTimeAsync(20);
  ready = true;
  await vi.advanceTimersByTimeAsync(5);
  expect(await waiting).toBeUndefined();
});

test("waitUntil stops polling once it times out", async () => {
  const { TIMED_OUT, waitUntil } = await load();
  const before = vi.getTimerCount();
  let polls = 0;
  const waiting = waitUntil(() => { polls += 1; return false; }, 50);
  await vi.advanceTimersByTimeAsync(60);
  expect(await waiting).toBe(TIMED_OUT);
  const atTimeout = polls;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(polls).toBe(atTimeout);
  expect(vi.getTimerCount()).toBe(before);
});
