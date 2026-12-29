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
