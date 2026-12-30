import { describe, expect, it, vi } from "vitest";
import type { BlockOp } from "../api/ops";
import {
  batchIdOf, canonicalTitleOf, clientIdOf, fakeUnstoredEnv, offType, seqOf,
  uidOf, type FakeUnstoredEnv,
} from "../test-helpers";
import { entryKey, parseEntry, type Entry } from "./unstoredCore";
import {
  createUnstoredStore, type Claim, type EntryLocks, type UnstoredStore,
} from "./unstoredStore";

const [A, B, C] = ["tab-a", "tab-b", "tab-c"].map(clientIdOf);
const [B1, B2, D1] = ["b1", "b2", "d1"].map(batchIdOf);
const OPS: BlockOp[] = [{ op: "delete", uid: uidOf("tuid-u1") }];
const POSITION_KEY = "pkm.sync-position.v1";
const lockOf = (owner: string): string => `pkm.unstored.${owner}`;

/** Every microtask the fakes have queued has run by the next task. */
const settle = (): Promise<void> =>
  new Promise((resolve) => { setTimeout(resolve, 0); });

const typed = (text: string) => ({
  uid: uidOf("tuid-u1"), text, base: "old", pageTitle: canonicalTitleOf("Page"),
});

/** A page load whose own lock is granted. */
async function open(
  env: FakeUnstoredEnv, owner = A, now = () => 0,
): Promise<UnstoredStore> {
  const store = createUnstoredStore({ ...env.tab(owner), now });
  await settle();
  return store;
}
const entry = (env: FakeUnstoredEnv, owner: typeof A, id: typeof B1): Entry | null =>
  parseEntry(env.storage.getItem(entryKey(owner, id)));
const keys = (env: FakeUnstoredEnv): string[] =>
  Array.from({ length: env.storage.length }, (_, i) => env.storage.key(i) ?? "");
const idsOf = (claims: readonly Claim[]): string[][] =>
  claims.map((c) => c.entries.map((e) => e.id));

describe("keeping an entry", () => {
  it("is refused until the page load's own lock is granted", async () => {
    const env = fakeUnstoredEnv();
    const store = createUnstoredStore({ ...env.tab(A), now: () => 0 });
    expect(store.putBatch(B1, OPS, null)).toBe(false);
    expect(store.putDraft(D1, typed("x"))).toBe(false);
    expect(keys(env)).toEqual([]);
    await settle();
    expect(env.held()).toEqual({ [lockOf(A)]: A });
    expect(store.putBatch(B1, OPS, D1)).toBe(true);
    expect(entry(env, A, B1)).toEqual({
      kind: "batch", id: B1, order: 1, replica: true, seen: null,
      ops: OPS, takesIn: D1,
    });
  });

  it("a second text of one draft replaces the first in its place", async () => {
    const env = fakeUnstoredEnv();
    const store = await open(env);
    store.putDraft(D1, typed("x"));
    store.putBatch(B1, OPS, null);
    expect(store.putDraft(D1, typed("xy"))).toBe(true);
    expect(entry(env, A, D1)).toMatchObject({ text: "xy", order: 1 });
    expect(entry(env, A, B1)).toMatchObject({ order: 2 });
  });

  it("orders an entry after what another open tab made before it, though that "
     + "one has made more", async () => {
    const env = fakeUnstoredEnv();
    let time = 1_000;
    const clock = () => time;
    const [quiet, busy] = [await open(env, A, clock), await open(env, B, clock)];
    busy.putDraft(D1, typed("x"));
    busy.putBatch(B1, OPS, null);
    time += 1_000;
    quiet.putBatch(B2, OPS, null);
    const [before, after] = [entry(env, B, B1), entry(env, A, B2)];
    expect(after!.order).toBeGreaterThan(before!.order);
  });

  it("a keystroke writes once and scans nothing", async () => {
    const env = fakeUnstoredEnv();
    const deps = env.tab(A);
    const store = createUnstoredStore(deps);
    await settle();
    const setItem = vi.spyOn(deps.storage, "setItem");
    const key = vi.spyOn(deps.storage, "key");
    store.putDraft(D1, typed("x"));
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(key).not.toHaveBeenCalled();
  });

  it("orders its entries after every one already in storage", async () => {
    const env = fakeUnstoredEnv();
    const first = await open(env);
    first.putBatch(B1, OPS, null);
    first.putBatch(B2, OPS, null);
    const second = await open(env, B);
    second.putBatch(B1, OPS, null);
    expect(entry(env, B, B1)).toMatchObject({ order: 3 });
  });

  it("a failed write is reported and leaves nothing", async () => {
    const env = fakeUnstoredEnv();
    const store = await open(env);
    env.full = true;
    expect(store.putBatch(B1, OPS, null)).toBe(false);
    expect(keys(env)).toEqual([]);
  });

  it("a failed write is reported and keeps what the id held before, for a "
     + "later claim", async () => {
    const env = fakeUnstoredEnv();
    const store = await open(env);
    store.putDraft(D1, typed("x"));
    store.putBatch(B1, OPS, null);
    env.full = true;
    expect(store.putDraft(D1, typed("xy"))).toBe(false);
    expect(store.putBatch(B1, [...OPS, ...OPS], null)).toBe(false);
    env.kill(A);
    const [claim] = await (await open(env, B)).claimEarlier();
    expect(claim.entries).toMatchObject([{ id: D1, text: "x" },
                                         { id: B1, ops: OPS }]);
  });

  it("a draft kept again after a failed write takes its old place", async () => {
    const env = fakeUnstoredEnv();
    const store = await open(env);
    store.putDraft(D1, typed("x"));
    store.putBatch(B1, OPS, null);
    env.full = true;
    store.putDraft(D1, typed("xy"));
    env.full = false;
    expect(store.putDraft(D1, typed("xyz"))).toBe(true);
    expect(entry(env, A, D1)).toMatchObject({ text: "xyz", order: 1 });
  });

  it("notes the position last known in any tab", async () => {
    const env = fakeUnstoredEnv();
    const withReplica = await open(env);
    const without = await open(env, B);
    const seen = { cursor: seqOf(7), generation: "g" };
    withReplica.notePosition(seen);
    without.putBatch(B1, OPS, null);
    expect(entry(env, B, B1)).toMatchObject({ seen });
  });

  it("forgets a position it could not move", async () => {
    const env = fakeUnstoredEnv();
    const store = await open(env);
    store.notePosition({ cursor: seqOf(7), generation: "g" });
    env.full = true;
    store.notePosition({ cursor: seqOf(8), generation: "g" });
    expect(env.storage.getItem(POSITION_KEY)).toBeNull();
  });

  it("noReplica marks the entries it has and those to come, and no other "
     + "page load's", async () => {
    const env = fakeUnstoredEnv();
    const other = await open(env, B);
    other.putBatch(B1, OPS, null);
    const store = await open(env);
    store.putDraft(D1, typed("x"));
    store.noReplica();
    store.putBatch(B2, OPS, null);
    expect(entry(env, A, D1)).toMatchObject({ replica: false, text: "x" });
    expect(entry(env, A, B2)).toMatchObject({ replica: false });
    expect(entry(env, B, B1)).toMatchObject({ replica: true });
  });

  it("noReplica keeps an entry it could not mark", async () => {
    const env = fakeUnstoredEnv();
    const store = await open(env);
    store.putBatch(B1, OPS, null);
    env.full = true;
    store.noReplica();
    expect(entry(env, A, B1)).toMatchObject({ replica: true });
  });

  it("remove takes away its own entry, and not another live page load's",
     async () => {
    const env = fakeUnstoredEnv();
    const other = await open(env, B);
    other.putBatch(B1, OPS, null);
    const store = await open(env);
    store.putBatch(B2, OPS, null);
    store.remove(B1);
    store.remove(B2);
    expect(keys(env)).toEqual([entryKey(B, B1)]);
  });
});

describe("a page load that loses its own lock", () => {
  /** Tab A, how often it has asked for its own lock, and what makes its next
   * request fail. */
  async function losing() {
    const env = fakeUnstoredEnv();
    const tab = env.tab(A);
    const { request } = tab.locks;
    let refusals = 0;
    const asked = vi.spyOn(tab.locks, "request")
      .mockImplementation((name, options, callback) => {
        if (refusals === 0) return request(name, options, callback);
        refusals -= 1;
        return Promise.reject(new DOMException("no", "InvalidStateError"));
      });
    const make = async () => {
      const store = createUnstoredStore({ ...tab, now: () => 0 });
      await settle();
      return store;
    };
    return { env, make, asks: () => asked.mock.calls.length,
             refuse: (times: number) => { refusals = times; } };
  }
  const show = async (env: FakeUnstoredEnv) => { env.show(A); await settle(); };

  it("asks again when shown, once each time, after a request that failed",
     async () => {
    const { env, make, asks, refuse } = await losing();
    refuse(2);
    const store = await make();
    await settle();
    expect(asks()).toBe(1);
    expect(store.putBatch(B1, OPS, null)).toBe(false);
    await show(env);
    expect(asks()).toBe(2);
    expect(store.putBatch(B1, OPS, null)).toBe(false);
    await show(env);
    expect(asks()).toBe(3);
    expect(store.putBatch(B2, OPS, null)).toBe(true);
    expect(keys(env)).toEqual([entryKey(A, B2)]);
  });

  it("asks again when shown, after the browser has taken the lock back",
     async () => {
    const { env, make } = await losing();
    const store = await make();
    env.takeBack(lockOf(A));
    await settle();
    expect(store.putBatch(B1, OPS, null)).toBe(false);
    await show(env);
    expect(env.held()).toEqual({ [lockOf(A)]: A });
    expect(store.putBatch(B1, OPS, null)).toBe(true);
  });

  it("asks for nothing when shown with its lock", async () => {
    const { env, make, asks } = await losing();
    await make();
    await show(env);
    expect(asks()).toBe(1);
  });

  it("asks once though shown again before the answer", async () => {
    const { env, make, asks } = await losing();
    env.slow = true;
    const store = await make();
    await show(env);
    expect(asks()).toBe(1);
    env.answer();
    await settle();
    env.takeBack(lockOf(A));
    await settle();
    env.show(A);
    env.show(A);
    await settle();
    expect(asks()).toBe(2);
    expect(store.putBatch(B1, OPS, null)).toBe(false);
    env.answer();
    await settle();
    expect(store.putBatch(B1, OPS, null)).toBe(true);
  });

  it("waits behind the page load that has claimed its entries, and keeps "
     + "nothing until then", async () => {
    const { env, make } = await losing();
    const store = await make();
    store.putBatch(B1, OPS, null);
    const other = await open(env, B);
    other.onLaterClaim(() => undefined);
    await settle();
    env.takeBack(lockOf(A));
    await settle();
    expect(env.held()).toHaveProperty([lockOf(A)], B);
    await show(env);
    expect(store.putBatch(B2, OPS, null)).toBe(false);
    other.remove(B1);
    await settle();
    expect(env.held()).toHaveProperty([lockOf(A)], A);
    expect(store.putBatch(B2, OPS, null)).toBe(true);
  });

  // Another page load may have sent the draft under this id, and the server
  // answers an id once: a longer text under it would be dropped.
  it("never keeps more of a draft that it had an entry for before",
     async () => {
    const { env, make } = await losing();
    const store = await make();
    store.putDraft(D1, typed("x"));
    env.takeBack(lockOf(A));
    await settle();
    await show(env);
    expect(store.putDraft(D1, typed("xy"))).toBe(false);
    expect(entry(env, A, D1)).toMatchObject({ text: "x" });
    const D2 = batchIdOf("d2");
    expect(store.putDraft(D2, typed("xyz"))).toBe(true);
    store.remove(D1);
    expect(store.putDraft(D1, typed("xy"))).toBe(false);
    expect(keys(env)).toEqual([entryKey(A, D2)]);
  });

  // Nothing of it was there for another page load to send.
  it("keeps a draft whose every write had failed, once there is room and the "
     + "lock is back", async () => {
    const { env, make } = await losing();
    const store = await make();
    env.full = true;
    expect(store.putDraft(D1, typed("x"))).toBe(false);
    env.full = false;
    env.takeBack(lockOf(A));
    await settle();
    expect(store.putDraft(D1, typed("xy"))).toBe(false);
    await show(env);
    expect(store.putDraft(D1, typed("xyz"))).toBe(true);
    expect(entry(env, A, D1)).toMatchObject({ text: "xyz" });
  });

  it("keeps one again that had been removed before the lock went", async () => {
    const { env, make } = await losing();
    const store = await make();
    store.putDraft(D1, typed("x"));
    store.remove(D1);
    env.takeBack(lockOf(A));
    await settle();
    await show(env);
    expect(store.putDraft(D1, typed("xy"))).toBe(true);
  });

  it("keeps no more of one whose last write alone had failed", async () => {
    const { env, make } = await losing();
    const store = await make();
    store.putDraft(D1, typed("x"));
    env.full = true;
    expect(store.putDraft(D1, typed("xy"))).toBe(false);
    env.full = false;
    env.takeBack(lockOf(A));
    await settle();
    await show(env);
    expect(store.putDraft(D1, typed("xyz"))).toBe(false);
    expect(entry(env, A, D1)).toMatchObject({ text: "x" });
  });

  it("with no Web Locks asks for nothing when shown", async () => {
    const env = fakeUnstoredEnv();
    const store = createUnstoredStore({ ...env.tab(A), locks: null });
    await show(env);
    expect(store.putBatch(B1, OPS, null)).toBe(false);
  });
});

describe("claiming a dead page load's entries", () => {
  /** An env in which tab A wrote B1 and D1 and died. */
  async function leftBehind(): Promise<FakeUnstoredEnv> {
    const env = fakeUnstoredEnv();
    const dead = await open(env);
    dead.putBatch(B1, OPS, null);
    dead.putDraft(D1, typed("x"));
    env.kill(A);
    return env;
  }

  it("finds nothing in an empty storage", async () => {
    const store = await open(fakeUnstoredEnv());
    expect(store.hasEarlier()).toBe(false);
    expect(await store.claimEarlier()).toEqual([]);
  });

  it("does not take its own entries for an earlier page load's", async () => {
    const store = await open(fakeUnstoredEnv());
    store.putBatch(B1, OPS, null);
    expect(store.hasEarlier()).toBe(false);
    expect(await store.claimEarlier()).toEqual([]);
  });

  it("tells of each claim as its lock is granted, before the last answer",
     async () => {
    const env = await leftBehind();
    const other = await open(env, C);
    other.putBatch(B2, OPS, null);
    env.kill(C);
    const tab = env.tab(B);
    const store = createUnstoredStore({ ...tab, locks: {
      request: (name, options, callback) => name === lockOf(A)
        ? new Promise(() => undefined)
        : tab.locks.request(name, options, callback) } });
    const told: Claim[] = [];
    void store.claimEarlier((claim) => { told.push(claim); });
    await settle();
    expect(idsOf(told)).toEqual([[B2]]);
  });

  it("can leave one entry where it is, and gives the lock back with the rest",
     async () => {
    const env = await leftBehind();
    const store = await open(env, B);
    const [claim] = await store.claimEarlier();
    claim.leave(D1);
    await settle();
    expect(env.held()).toHaveProperty([lockOf(A)], B);
    store.remove(D1);
    store.remove(B1);
    await settle();
    expect(env.held()).toEqual({ [lockOf(B)]: B });
    expect(keys(env)).toHaveLength(1);
  });

  it("gives them out under their lock, and gives it back with the last one",
     async () => {
    const env = await leftBehind();
    const store = await open(env, B);
    expect(store.hasEarlier()).toBe(true);
    const claims = await store.claimEarlier();
    expect(idsOf(claims)).toEqual([[B1, D1]]);
    expect(store.hasEarlier()).toBe(false);
    store.remove(B1);
    await settle();
    expect(env.held()).toHaveProperty([lockOf(A)], B);
    store.remove(D1);
    await settle();
    expect(env.held()).toEqual({ [lockOf(B)]: B });
    expect(keys(env)).toEqual([]);
  });

  it("can start before the page load's own lock is granted", async () => {
    const env = await leftBehind();
    const store = createUnstoredStore(env.tab(B));
    expect(idsOf(await store.claimEarlier())).toEqual([[B1, D1]]);
  });

  it("gives one claim for each dead page load", async () => {
    const env = await leftBehind();
    const second = await open(env, B);
    second.putBatch(B2, OPS, null);
    env.kill(B);
    const store = await open(env, C);
    expect(idsOf(await store.claimEarlier())).toEqual([[B1, D1], [B2]]);
  });

  it("leaves a live page load's entries until it goes", async () => {
    const env = fakeUnstoredEnv();
    const live = await open(env);
    live.putBatch(B1, OPS, null);
    const store = await open(env, B);
    const later: Claim[] = [];
    expect(await store.claimEarlier()).toEqual([]);
    store.onLaterClaim((claim) => { later.push(claim); });
    await settle();
    expect(later).toEqual([]);
    live.putBatch(B2, OPS, null);
    env.kill(A);
    await settle();
    expect(idsOf(later)).toEqual([[B1, B2]]);
  });

  it("waits for a lock found held while a listener is already there",
     async () => {
    const env = fakeUnstoredEnv();
    const live = await open(env);
    live.putBatch(B1, OPS, null);
    const store = await open(env, B);
    const later: Claim[] = [];
    const asked = store.claimEarlier();
    store.onLaterClaim((claim) => { later.push(claim); });
    expect(await asked).toEqual([]);
    env.kill(A);
    await settle();
    expect(idsOf(later)).toEqual([[B1]]);
  });

  it("hears of a page load that starts later", async () => {
    const env = fakeUnstoredEnv();
    const store = await open(env, B);
    const later: Claim[] = [];
    store.onLaterClaim((claim) => { later.push(claim); });
    const newcomer = await open(env);
    newcomer.putBatch(B1, OPS, null);
    await settle();
    expect(later).toEqual([]);
    env.kill(A);
    await settle();
    expect(idsOf(later)).toEqual([[B1]]);
  });

  it("of two page loads waiting, one gets the entries and the other nothing",
     async () => {
    const env = fakeUnstoredEnv();
    const live = await open(env);
    live.putBatch(B1, OPS, null);
    const heard: { by: string; claim: Claim }[] = [];
    const stores = [await open(env, B), await open(env, C)];
    stores.forEach((store, i) => {
      store.onLaterClaim((claim) => { heard.push({ by: `${i}`, claim }); });
    });
    env.kill(A);
    await settle();
    expect(heard.map((h) => h.by)).toEqual(["0"]);
    stores[0].remove(B1);
    await settle();
    expect(heard).toHaveLength(1);
    expect(env.held()).toEqual({ [lockOf(B)]: B, [lockOf(C)]: C });
  });

  it("a claimant that dies passes on what it had not removed", async () => {
    const env = await leftBehind();
    const claimant = await open(env, B);
    await claimant.claimEarlier();
    claimant.remove(B1);
    const store = await open(env, C);
    const later: Claim[] = [];
    store.onLaterClaim((claim) => { later.push(claim); });
    env.kill(B);
    await settle();
    expect(idsOf(later)).toEqual([[D1]]);
  });

  it("a released claim keeps its entries, and is not asked for again",
     async () => {
    const env = await leftBehind();
    const store = await open(env, B);
    const [claim] = await store.claimEarlier();
    claim.release();
    await settle();
    expect(env.held()).toEqual({ [lockOf(B)]: B });
    store.remove(B1);
    expect(entry(env, A, B1)).not.toBeNull();
    expect(store.hasEarlier()).toBe(false);
    expect(await store.claimEarlier()).toEqual([]);
    const later: Claim[] = [];
    store.onLaterClaim((c) => { later.push(c); });
    const next = await open(env, C);
    expect(idsOf(await next.claimEarlier())).toEqual([[B1, D1]]);
    next.remove(B1);
    await settle();
    expect(later).toEqual([]);
  });

  it("a listener that has gone is given no claim, and holds no lock",
     async () => {
    const env = fakeUnstoredEnv();
    const live = await open(env);
    live.putBatch(B1, OPS, null);
    const store = await open(env, B);
    const later: Claim[] = [];
    const stop = store.onLaterClaim((claim) => { later.push(claim); });
    stop();
    env.kill(A);
    await settle();
    expect(later).toEqual([]);
    expect(env.held()).toEqual({ [lockOf(B)]: B });
    store.onLaterClaim((claim) => { later.push(claim); });
    await settle();
    expect(idsOf(later)).toEqual([[B1]]);
  });

  it("stopping one listener twice leaves the other listening", async () => {
    const env = fakeUnstoredEnv();
    const store = await open(env, B);
    const later: Claim[] = [];
    const stop = store.onLaterClaim(() => undefined);
    store.onLaterClaim((claim) => { later.push(claim); });
    stop();
    stop();
    (await open(env)).putBatch(B1, OPS, null);
    env.kill(A);
    await settle();
    expect(idsOf(later)).toEqual([[B1]]);
  });

  it.each([
    ["damaged", "{not json"],
    ["of a version it does not know", JSON.stringify({ v: 2 })],
  ])("skips an entry %s, leaves it, and claims its neighbours",
     async (_name, raw) => {
    const env = await leftBehind();
    const bad = entryKey(A, B2);
    env.storage.setItem(bad, raw);
    const store = await open(env, B);
    expect(idsOf(await store.claimEarlier())).toEqual([[B1, D1]]);
    store.remove(B1);
    store.remove(D1);
    await settle();
    expect(keys(env)).toEqual([bad]);
    expect(env.held()).toEqual({ [lockOf(B)]: B });
    const next = await open(env, C);
    expect(next.hasEarlier()).toBe(false);
  });

  it("skips an entry filed under another entry's key", async () => {
    const env = await leftBehind();
    env.storage.setItem(entryKey(A, B2),
                        env.storage.getItem(entryKey(A, B1)) ?? "");
    const store = await open(env, B);
    expect(idsOf(await store.claimEarlier())).toEqual([[B1, D1]]);
  });
});

describe("a page load that lives on after its entries were claimed", () => {
  /** Tab A kept B1 and D1 and lost its lock, and B, listening, has the claim.
   * `back` shows A again, which then waits for its lock or has it. */
  async function claimed({ atStartup = false, noReplica = false } = {}) {
    const env = fakeUnstoredEnv();
    const maker = await open(env);
    if (noReplica) maker.noReplica();
    maker.putBatch(B1, OPS, null);
    maker.putDraft(D1, typed("x"));
    const tab = env.tab(B);
    const request = vi.spyOn(tab.locks, "request");
    const store = createUnstoredStore({ ...tab, now: () => 0 });
    await settle();
    if (noReplica) store.noReplica();
    const claims: Claim[] = [];
    const listen = () => store.onLaterClaim((claim) => { claims.push(claim); });
    if (atStartup) {
      env.takeBack(lockOf(A));
      await store.claimEarlier((claim) => { claims.push(claim); });
      listen();
    } else {
      listen();
      await settle();
      env.takeBack(lockOf(A));
    }
    await settle();
    const back = async () => { env.show(A); await settle(); };
    const asks = () =>
      request.mock.calls.filter(([name]) => name === lockOf(A)).length;
    return { env, maker, store, claims, back, asks };
  }

  it.each([
    ["in mid-session", {}],
    ["at startup", { atStartup: true }],
    ["with no replica in either", { noReplica: true }],
  ])("has what it keeps later claimed too, first claimed %s",
     async (_name, how) => {
    const { env, maker, store, claims, back } = await claimed(how);
    expect(idsOf(claims)).toEqual([[B1, D1]]);
    await back();
    store.remove(B1);
    await settle();
    expect(maker.putBatch(B2, OPS, null)).toBe(false);
    store.remove(D1);
    await settle();
    expect(maker.putBatch(B2, OPS, null)).toBe(true);
    await settle();
    env.kill(A);
    await settle();
    expect(idsOf(claims)).toEqual([[B1, D1], [B2]]);
    store.remove(B2);
    await settle();
    expect(env.held()).toEqual({ [lockOf(B)]: B });
  });

  it("is asked for once more, not once for each entry it keeps", async () => {
    const { maker, store, back, asks } = await claimed();
    const before = asks();
    await back();
    store.remove(B1);
    store.remove(D1);
    await settle();
    maker.putBatch(B2, OPS, null);
    await settle();
    maker.putBatch(batchIdOf("b3"), OPS, null);
    await settle();
    expect(asks()).toBe(before + 1);
  });

  it("is not asked for again while it keeps nothing", async () => {
    const { env, store, back, asks } = await claimed();
    const before = asks();
    await back();
    store.remove(B1);
    store.remove(D1);
    await settle();
    expect(asks()).toBe(before);
    expect(env.asked(B)).toEqual([lockOf(B)]);
  });

  // The next page load tries a put-back that failed again, not this one.
  it.each([
    ["released", (claim: Claim) => { claim.release(); }],
    ["with one entry left", (claim: Claim) => { claim.leave(D1); }],
  ])("is not asked for again after a claim %s", async (_name, end) => {
    const { env, maker, store, claims, back, asks } = await claimed();
    const before = asks();
    await back();
    store.remove(B1);
    end(claims[0]);
    await settle();
    expect(maker.putBatch(B2, OPS, null)).toBe(true);
    env.kill(A);
    await settle();
    expect(asks()).toBe(before);
    expect(claims).toHaveLength(1);
    const next = await open(env, C);
    expect(idsOf(await next.claimEarlier())).toEqual([[D1, B2]]);
  });

  it("has what it wrote before it heard that its lock had gone claimed too",
     async () => {
    const env = fakeUnstoredEnv();
    const maker = await open(env);
    maker.putBatch(B1, OPS, null);
    const store = await open(env, B);
    const claims: Claim[] = [];
    let wrote = false;
    store.onLaterClaim((claim) => {
      claims.push(claim);
      if (claims.length === 1) wrote = maker.putBatch(B2, OPS, null);
    });
    await settle();
    env.takeBack(lockOf(A));
    await settle();
    expect(wrote).toBe(true);
    expect(idsOf(claims)).toEqual([[B1]]);
    store.remove(B1);
    await settle();
    expect(idsOf(claims)).toEqual([[B1], [B2]]);
  });

  it("has what it keeps later claimed, though its lock was first found with "
     + "nothing there", async () => {
    const env = fakeUnstoredEnv();
    const maker = await open(env);
    maker.putBatch(B1, OPS, null);
    const store = await open(env, B);
    const claims: Claim[] = [];
    store.onLaterClaim((claim) => { claims.push(claim); });
    await settle();
    maker.remove(B1);
    env.takeBack(lockOf(A));
    await settle();
    expect(claims).toEqual([]);
    env.show(A);
    await settle();
    expect(maker.putBatch(B2, OPS, null)).toBe(true);
    await settle();
    env.kill(A);
    await settle();
    expect(idsOf(claims)).toEqual([[B2]]);
  });
});

describe("a page load without a replica, of what one with a replica made", () => {
  /** B, which has no replica, listening beside tab A, which has one. */
  async function beside() {
    const env = fakeUnstoredEnv();
    const maker = await open(env);
    const next = await open(env, C);
    const tab = env.tab(B);
    const request = vi.spyOn(tab.locks, "request");
    const store = createUnstoredStore({ ...tab, now: () => 0 });
    await settle();
    const later: Claim[] = [];
    const listen = () => store.onLaterClaim((claim) => { later.push(claim); });
    /** How often B has asked for A's lock. */
    const asks = () =>
      request.mock.calls.filter(([name]) => name === lockOf(A)).length;
    /** What another page load gets by asking now, if the lock is free. */
    const claimedNext = async () => idsOf(await next.claimEarlier());
    return { env, maker, store, later, listen, asks, claimedNext };
  }

  it("asks for no lock, so the next page load has it at once", async () => {
    const { env, maker, store, later, listen, asks, claimedNext } =
      await beside();
    store.noReplica();
    maker.putBatch(B1, OPS, null);
    listen();
    maker.putBatch(B2, OPS, null);
    await settle();
    expect(asks()).toBe(0);
    env.kill(A);
    expect(store.hasEarlier()).toBe(false);
    expect(await store.claimEarlier()).toEqual([]);
    expect(asks()).toBe(0);
    expect(await claimedNext()).toEqual([[B1, B2]]);
    expect(later).toEqual([]);
  });

  it("leaves the line when it learns that it has none", async () => {
    const { env, maker, store, later, listen, asks, claimedNext } =
      await beside();
    maker.putBatch(B1, OPS, null);
    listen();
    await settle();
    expect(asks()).toBe(1);
    store.noReplica();
    env.kill(A);
    expect(await claimedNext()).toEqual([[B1]]);
    expect(later).toEqual([]);
  });

  it("leaves it too when the other has nothing there just then", async () => {
    const { env, maker, store, later, listen, claimedNext } =
      await beside();
    listen();
    maker.putBatch(B1, OPS, null);
    await settle();
    maker.remove(B1);
    store.noReplica();
    maker.putBatch(B2, OPS, null);
    env.kill(A);
    expect(await claimedNext()).toEqual([[B2]]);
    expect(later).toEqual([]);
  });

  it("gives back a lock that is granted as it learns", async () => {
    const { env, maker, store, later, listen, claimedNext } =
      await beside();
    maker.putBatch(B1, OPS, null);
    listen();
    await settle();
    env.kill(A);
    expect(env.held()).toHaveProperty([lockOf(A)], B);
    store.noReplica();
    await settle();
    expect(later).toEqual([]);
    expect(await claimedNext()).toEqual([[B1]]);
  });

  it("gives back one that it asked for at startup, and learns meanwhile",
     async () => {
    const { env, maker, store, claimedNext } =
      await beside();
    maker.putBatch(B1, OPS, null);
    env.kill(A);
    const claims = store.claimEarlier();
    store.noReplica();
    expect(await claims).toEqual([]);
    await settle();
    expect(await claimedNext()).toEqual([[B1]]);
  });

  it("takes the entries once the other turns out to have none either",
     async () => {
    const { env, maker, store, later, listen, asks } = await beside();
    store.noReplica();
    listen();
    maker.putBatch(B1, OPS, null);
    maker.putBatch(B2, OPS, null);
    await settle();
    expect(asks()).toBe(0);
    maker.noReplica();
    await settle();
    expect(asks()).toBe(1);
    maker.putDraft(D1, typed("x"));
    env.kill(A);
    await settle();
    expect(idsOf(later)).toEqual([[B1, B2, D1]]);
  });

  it("the same when it had left the line before", async () => {
    const { env, maker, store, later, listen, asks } = await beside();
    listen();
    maker.putBatch(B1, OPS, null);
    await settle();
    store.noReplica();
    maker.noReplica();
    await settle();
    expect(asks()).toBe(2);
    env.kill(A);
    await settle();
    expect(idsOf(later)).toEqual([[B1]]);
  });

  it("stays in line for one that has none, though its entries come and go",
     async () => {
    const { env, maker, store, later, listen, asks } = await beside();
    maker.noReplica();
    store.noReplica();
    listen();
    maker.putBatch(B1, OPS, null);
    await settle();
    maker.remove(B1);
    await settle();
    maker.putBatch(B2, OPS, null);
    await settle();
    expect(asks()).toBe(1);
    env.kill(A);
    await settle();
    expect(idsOf(later)).toEqual([[B2]]);
  });

  it("keeps a claim it has: whoever puts it back gives it up", async () => {
    const { env, maker, store } = await beside();
    maker.putDraft(D1, typed("[[a#b]]"));
    env.kill(A);
    const [claim] = await store.claimEarlier();
    store.noReplica();
    await settle();
    expect(env.held()).toHaveProperty([lockOf(A)], B);
    store.remove(claim.entries[0].id);
    expect(keys(env)).toEqual([]);
  });
});

describe("where the browser gives no storage or no locks", () => {
  /** An env holding a dead page load's entry. */
  async function withEntry(): Promise<FakeUnstoredEnv> {
    const env = fakeUnstoredEnv();
    (await open(env)).putBatch(B1, OPS, null);
    env.kill(A);
    return env;
  }

  it.each<[string, EntryLocks | null]>([
    ["no Web Locks", null],
    ["locks that reject", {
      request: () => Promise.reject(new DOMException("no", "SecurityError")),
    }],
    ["locks that throw", {
      request: () => { throw new DOMException("no", "SecurityError"); },
    }],
  ])("with %s it keeps nothing and claims nothing", async (_name, locks) => {
    const env = await withEntry();
    const store = createUnstoredStore({ ...env.tab(B), locks });
    expect(await store.claimEarlier()).toEqual([]);
    // Its own store: a page load asks for another's lock once.
    const listener = createUnstoredStore({ ...env.tab(C), locks });
    const later: Claim[] = [];
    listener.onLaterClaim((claim) => { later.push(claim); });
    await settle();
    expect(store.putBatch(B2, OPS, null)).toBe(false);
    expect(store.putDraft(D1, typed("x"))).toBe(false);
    expect(later).toEqual([]);
    expect(keys(env)).toEqual([entryKey(A, B1)]);
  });

  it("with no Web Locks there is nothing earlier to wait for", async () => {
    const env = await withEntry();
    const store = createUnstoredStore({ ...env.tab(B), locks: null });
    expect(store.hasEarlier()).toBe(false);
  });

  const broken = (): never => { throw new DOMException("no", "SecurityError"); };
  it.each([
    ["no storage", null],
    ["a storage that throws", offType<Storage>({
      get length() { return broken(); },
      key: broken, getItem: broken, setItem: broken, removeItem: broken,
    })],
  ])("with %s every call answers", async (_name, storage) => {
    const env = fakeUnstoredEnv();
    const store = createUnstoredStore({ ...env.tab(A), storage });
    await settle();
    expect(store.putBatch(B1, OPS, null)).toBe(false);
    store.notePosition({ cursor: seqOf(1), generation: "g" });
    store.noReplica();
    store.remove(B1);
    expect(store.hasEarlier()).toBe(false);
    expect(await store.claimEarlier()).toEqual([]);
  });
});
