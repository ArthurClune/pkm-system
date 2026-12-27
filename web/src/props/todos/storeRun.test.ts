import { describe, expect, it } from "vitest";
import { createFeedStore } from "../../todos/feedStore";
import type { StoreExample, StoreOpDraw, StoreStep } from "./storeArbitraries";
import { fakeStoreClock, runStoreExample, type MakeStore } from "./storeRun";

fakeStoreClock();

const lands: StoreStep = { t: "answer", pick: 0, ok: true, whole: true };
const fails: StoreStep = { ...lands, ok: false };
const wait: StoreStep = { t: "wait", ms: 300 };
const local = (...ops: StoreOpDraw[]): StoreStep =>
  ({ t: "local", ops, onePage: true });
const remote = (...ops: StoreOpDraw[]): StoreStep => ({ t: "remote", ops });
const tick: StoreOpDraw = { t: "text", pick: 0, mark: "DONE" };
const run = (steps: StoreStep[], make?: MakeStore,
             given: Partial<StoreExample> = {}) =>
  runStoreExample({ started: true, connected: true, healthy: true,
                    ...given, steps }, make);

describe("the todo feed store property's runner", () => {
  it("reaches a load that fails with news told during it", async () => {
    const { problems, reached } = await run(
      [remote(tick), { t: "tell" }, fails, wait, lands]);
    expect(problems).toEqual([]);
    expect(reached).toContain("load fails with news told during it");
    expect(reached).toContain("at rest");
  });

  it("reaches a delete stored offline after a failed load", async () => {
    const { problems, reached } = await run(
      [local({ t: "delete", pick: 0 }), fails,
       { t: "settle", pick: 0, ok: true }, wait, lands],
      undefined, { connected: false });
    expect(problems).toEqual([]);
    expect(reached).toContain("delete or move stored after a failure");
    expect(reached).toContain("load answered by the replica");
  });

  it("reaches a change between a load's two reads", async () => {
    const { problems, reached } = await run([
      lands, { t: "mount", done: true }, { t: "read", pick: 0 },
      remote(tick), lands, { t: "tell" }, wait, lands,
    ]);
    expect(problems).toEqual([]);
    expect(reached).toContain("the server changes between a load's two reads");
    expect(reached).toContain("at rest with finished todos needed");
  });

  it("reaches a first load tried again, and failing again", async () => {
    const { problems, reached } = await run([fails, wait, fails, wait, wait]);
    expect(problems).toEqual([]);
    expect(reached).toContain("first load tried again");
    expect(reached).toContain("first load fails again");
  });

  it("reaches a first load that fails offline, then connected", async () => {
    const { problems, reached } = await run(
      [fails, wait, { t: "reconnect" }, wait, fails, wait, lands], undefined,
      { connected: false });
    expect(problems).toEqual([]);
    expect(reached).toContain("first load fails offline");
    expect(reached).toContain("first load tried again");
  });

  it("sees a store that never hears of another device's batch", async () => {
    const deaf: MakeStore = (connected) =>
      ({ ...createFeedStore(connected), remote: () => undefined });
    const { problems } = await run([lands, remote(tick), { t: "tell" }], deaf);
    expect(problems.some((p) => p.startsWith("equal: "))).toBe(true);
  });

  it("sees a store that asks a failing server again and again", async () => {
    const stubborn: MakeStore = (connected) => {
      const store = createFeedStore(connected);
      store.subscribe(() => { if (store.error() !== null) store.outdated(); });
      return store;
    };
    const { problems } = await run([fails, wait, fails, wait], stubborn);
    expect(problems.some((p) => p.startsWith("cause: "))).toBe(true);
  });

  it("sees a store that claims finished todos it never read", async () => {
    const boastful: MakeStore = (connected) => {
      const store = createFeedStore(connected);
      return { ...store, holdsDone: () => store.entries() !== null };
    };
    const { problems } = await run([lands], boastful);
    expect(problems.some((p) => p.startsWith("holds: "))).toBe(true);
  });

  it("ends, with a problem, on a store that asks again at once", async () => {
    const eager: MakeStore = (connected) => {
      const store = createFeedStore(connected);
      store.subscribe(() => { if (store.error() !== null) store.ask(); });
      return store;
    };
    const { problems } = await run([lands, { t: "retry" }], eager,
                                   { healthy: false });
    expect(problems.some((p) => p.startsWith("cause: "))).toBe(true);
  });
});
