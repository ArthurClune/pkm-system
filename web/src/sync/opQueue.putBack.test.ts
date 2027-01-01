// @vitest-environment node
// Putting back what dead page loads kept: into the replica in its place, or
// into the lane where there is no replica, and what becomes of each entry.
import { describe, expect, test, vi } from "vitest";
import { ApiError } from "../api/client";
import type { BatchId } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { OpBatch, OpsAck } from "../api/payloads";
import { createReplica, type Replica, type ReplicaRpc } from "../replica/client";
import { ReplicaUnusableError, RpcLifecycleError } from "../replica/errors";
import { type PortLike, serveRpc } from "../replica/rpc";
import { batchIdOf, canonicalTitleOf, clientIdOf, defer, fakeUnstoredEnv,
         type FakeUnstoredEnv, pendingRowIdOf, seqOf, uidOf } from "../test-helpers";
import { memReplica } from "./memReplica";
import { createOpQueue, type OpQueueDeps, type PutBackOutcome } from "./opQueue";
import { entryKey, parseEntry } from "./unstoredCore";
import { createUnstoredStore, type Claim, type UnstoredStore }
  from "./unstoredStore";

const ACK: OpsAck = { ok: true, ts: 1, applied: 1, seq: seqOf(7) };
const HERE = clientIdOf("here");
const bid = (id: string): BatchId => batchIdOf(id);
const op = (name: string): BlockOp =>
  ({ op: "delete", uid: uidOf(`tuid-${name}`) });
const turn = () => new Promise((done) => { setTimeout(done, 0); });
const row = (n: number, id: string) =>
  ({ id: pendingRowIdOf(n), batch_id: bid(id), ops: [op(id)], poisoned: false });

const unusable = async (): Promise<never> => {
  throw new ReplicaUnusableError("no opfs");
};
const noReplica = () => memReplica({ putBack: unusable, enqueue: unusable,
  nextBatch: unusable, pendingBatches: unusable, pendingCount: unusable });

type Write = (store: UnstoredStore) => void;
const keep = (...ids: string[]): Write => (store) => {
  for (const id of ids) store.putBatch(bid(id), [op(id)], null);
};
const draft = (id: string, text: string): Write => (store) => {
  store.putDraft(bid(id), { uid: uidOf("tuid-line"), text, base: "old",
                            pageTitle: canonicalTitleOf("P") });
};
const without: Write = (store) => { store.noReplica(); };

/** A page load over `replica`, offline, after each of `dead` has written
 * what it does and died, one after another. */
async function after(dead: Write[][], replica: Replica,
                     deps: Pick<OpQueueDeps, "poisonStore"> & {
                       answer?: (body: OpBatch) => OpsAck | Promise<OpsAck> } = {}) {
  const env = fakeUnstoredEnv();
  for (const [n, writes] of dead.entries()) {
    const owner = clientIdOf(`dead-${n + 1}`);
    const store = createUnstoredStore(env.tab(owner));
    await turn();
    for (const write of writes) write(store);
    env.kill(owner);
  }
  const unstored = createUnstoredStore(env.tab(HERE));
  await turn();
  const posts: BatchId[] = [];
  let minted = 0;
  const { answer, ...rest } = deps;
  const q = createOpQueue(replica, {
    unstored, clientId: HERE, newBatchId: () => bid(`own-${minted += 1}`),
    poisonStore: { read: () => [], write: () => undefined }, ...rest,
    post: async (body) => {
      posts.push(body.batch_id);
      return answer?.(body) ?? ACK;
    },
  });
  q.setOnline(false);
  /** The ids that still have an entry, in the order of their keys. */
  const kept = (): string[] => Array.from({ length: env.storage.length },
    (_, i) => env.storage.key(i)?.split(".").at(-1) ?? "").sort();
  const locks = (): string[] => Object.keys(env.held())
    .filter((name) => !name.endsWith(`.${HERE}`)).sort();
  return { env, q, posts, kept, locks,
           claims: () => unstored.claimEarlier() };
}

const deliveredNow = async (t: { delivered: Promise<unknown> }) =>
  Promise.race([t.delivered, turn().then(() => "not yet")]);

describe("into the replica", () => {
  test("each batch is stored in its place, its entry and the lock go, and its "
    + "ticket hears of its delivery", async () => {
    const replica = memReplica();
    replica.rows.push(row(1, "b2"));
    const { q, claims, posts, kept, locks } =
      await after([[keep("b1", "b2", "b3")]], replica);
    const counts: number[] = [];
    q.onPending((n) => counts.push(n));

    const done = await q.putBack(claims());

    expect(done).toMatchObject({ status: "stored", refused: [], left: [] });
    expect(replica.rows.map((r) => r.batch_id)).toEqual(["b1", "b2", "b3"]);
    expect(counts.at(-1)).toBe(3);
    expect(kept()).toEqual([]);
    await turn();
    expect(locks()).toEqual([]);
    if (done.status === "left") throw new Error("not stored");
    expect(await Promise.all(done.tickets.map(deliveredNow)))
      .toEqual(["not yet", "not yet", "not yet"]);
    q.setOnline(true);
    expect(await Promise.all(done.tickets.map((t) => t.delivered)))
      .toEqual(Array(3).fill({ status: "delivered" }));
    expect(posts).toEqual(["b1", "b2", "b3"]);
  });

  test("the entries of several page loads go as one list, drafts last",
  async () => {
    const replica = memReplica();
    const { q, claims, kept, locks } = await after([
      [keep("a1"), draft("a2", "typed"), draft("a3", "old")],
      [keep("b1"), draft("b2", "a [[bad#title]]")],
    ], replica);

    const done = await q.putBack(claims());

    expect(replica.rows.map((r) => r.batch_id)).toEqual(["a1", "b1", "a2"]);
    expect(done).toMatchObject({ refused: [{ id: "b2" }] });
    // The refused draft's stays, and with it the lock, for whoever shows it.
    expect(kept()).toEqual(["b2"]);
    await turn();
    expect(locks()).toEqual(["pkm.unstored.dead-2"]);
  });

  test("an edit made while the claims are still to come is stored behind",
  async () => {
    const replica = memReplica();
    const { q, claims } = await after([[keep("b1")]], replica);
    const gate = defer<void>();
    const back = q.putBack(gate.promise.then(claims));
    const own = q.enqueue([op("own")]);
    await turn();
    expect(replica.rows).toEqual([]);
    gate.resolve();
    await back;
    await own.settled;
    expect(replica.rows.map((r) => r.batch_id)).toEqual(["b1", "own-1"]);
  });

  test("a batch the server already has settles though nothing is sent",
  async () => {
    const replica = memReplica();
    await replica.enqueue([op("b1")], bid("b1"));
    await replica.deleteBatch(replica.rows[0].id, bid("b1"));
    const { q, claims, kept } = await after([[keep("b1", "b2")]], replica);
    const done = await q.putBack(claims());
    if (done.status === "left") throw new Error("not stored");
    expect(await Promise.all(done.tickets.map(deliveredNow)))
      .toEqual([{ status: "delivered" }, "not yet"]);
    expect(kept()).toEqual([]);
  });

  test("when what was stored cannot be read back, the tickets wait for the "
    + "drain", async () => {
    const replica = memReplica({
      pendingBatches: async () => { throw new Error("SQLITE_IOERR"); },
    });
    const { q, claims, kept } = await after([[keep("b1")]], replica);
    const done = await q.putBack(claims());
    expect(done.status).toBe("stored");
    expect(kept()).toEqual([]);
    if (done.status === "left") throw new Error("not stored");
    q.setOnline(true);
    await expect(done.tickets[0].delivered)
      .resolves.toEqual({ status: "delivered" });
  });

  test("what was put back at startup is told as a leftover too", async () => {
    const replica = memReplica();
    replica.rows.push(row(1, "b2"));
    const { q, claims } = await after([[keep("b1")]], replica);
    const done = await q.putBack(claims());
    const told = await q.adoptLeftovers();
    expect(told.map((w) => w.ops)).toEqual([[op("b2")], [op("b1")]]);
    if (done.status === "left") throw new Error("not stored");
    q.setOnline(true);
    for (const t of [...done.tickets, ...told.map((w) => w.ticket)]) {
      await expect(t.delivered).resolves.toEqual({ status: "delivered" });
    }
  });

  test("one already told as a leftover keeps the leftover's ticket",
  async () => {
    const replica = memReplica();
    replica.rows.push(row(1, "b1"));
    const { q, claims } = await after([[keep("b1")]], replica);
    const [{ ticket }] = await q.adoptLeftovers();
    const [claim] = await claims();
    const done = await q.putBackLate(claim);
    if (done.status === "left") throw new Error("not stored");
    q.setOnline(true);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
    await expect(done.tickets[0].delivered)
      .resolves.toEqual({ status: "delivered" });
  });

  test("with no claims the replica is not called", async () => {
    const putBack = vi.fn<Replica["putBack"]>();
    const { q, claims } = await after([], memReplica({ putBack }));
    await expect(q.putBack(claims())).resolves
      .toEqual({ status: "stored", tickets: [], refused: [], left: [] });
    expect(putBack).not.toHaveBeenCalled();
  });
});

describe("left as it was", () => {
  test.each([
    ["times out", new RpcLifecycleError("timeout", "timed out")],
    ["cannot be reached", new RpcLifecycleError("worker-error", "died")],
    ["fails", new Error("SQLITE_IOERR")],
  ])("when the replica %s", async (_how, error) => {
    const replica = memReplica({ putBack: async () => { throw error; } });
    const { q, claims, posts, kept } =
      await after([[without, keep("b1")]], replica);
    await expect(q.putBack(claims())).resolves
      .toEqual({ status: "left", error });
    q.setOnline(true);
    await q.drain();
    expect(posts).toEqual([]);
    expect(kept()).toEqual(["b1"]);
  });

  test("when the queue is disposed before the claims come", async () => {
    const putBack = vi.fn<Replica["putBack"]>();
    const { q, claims, kept } =
      await after([[keep("b1")]], memReplica({ putBack }));
    const back = q.putBack(claims());
    q.dispose();
    await expect(back).resolves.toEqual({ status: "left" });
    expect(putBack).not.toHaveBeenCalled();
    expect(kept()).toEqual(["b1"]);
  });

  test("when the queue is disposed as the replica finds it is unusable",
  async () => {
    const reply = defer<{ pending: number }>();
    const { q, claims } = await after([[without, keep("b1")]],
      memReplica({ putBack: () => reply.promise }));
    const back = q.putBack(claims());
    await turn();
    q.dispose();
    reply.reject(new ReplicaUnusableError("gone"));
    await expect(back).resolves.toEqual({ status: "left" });
  });

  test("and the edits behind a put-back that fails are stored", async () => {
    const replica = memReplica();
    const { q } = await after([], replica);
    const back = q.putBack(Promise.reject(new Error("no claims")));
    const own = q.enqueue([op("own")]);
    await expect(back).rejects.toThrow("no claims");
    await expect(own.settled).resolves.toMatchObject({ status: "persisted" });
  });
});

describe("into the lane, with no usable replica", () => {
  test("a claim made without a replica goes under its own ids, ahead of this "
    + "page load's edits; one made with a replica is left whole", async () => {
    const { env, q, claims, posts, kept } = await after([
      [without, keep("b1"), draft("b2", "typed"), draft("b3", "old")],
      [keep("c1"), draft("c2", "typed")],
    ], noReplica());
    const banner: number[][] = [];
    q.onUnsentInMemory((lost, copied) => banner.push([lost, copied]));

    const taken = await claims();
    const back = q.putBack(Promise.resolve(taken));
    q.enqueue([op("own")]);
    const done = await back;

    if (done.status !== "lane") throw new Error(done.status);
    expect(done.left).toEqual([taken[1]]);
    expect(done.tickets).toHaveLength(2);
    await q.settled();
    // Each has a copy still: a reload loses none.
    expect(banner.at(-1)).toEqual([0, 3]);
    expect(q.atRisk()).toBe(false);
    expect(kept()).toEqual(["b1", "b2", "c1", "c2", "own-1"]);
    // Only this page load's own is marked as made without a replica.
    const madeWithReplica = (owner: string, id: string) =>
      parseEntry(env.storage.getItem(entryKey(clientIdOf(owner), bid(id))))
        ?.replica;
    expect(madeWithReplica("here", "own-1")).toBe(false);
    expect(madeWithReplica("dead-2", "c1")).toBe(true);

    q.setOnline(true);
    for (const t of done.tickets) {
      await expect(t.delivered).resolves.toEqual({ status: "delivered" });
    }
    await q.drain();
    expect(posts).toEqual(["b1", "b2", "own-1"]);
    expect(kept()).toEqual(["c1", "c2"]);
  });

  test("it is sent at once when the server can be reached", async () => {
    const { q, claims, posts } =
      await after([[without, keep("b1")]], noReplica());
    q.setOnline(true);
    await q.drain();
    await q.putBack(claims());
    await turn();
    expect(posts).toEqual(["b1"]);
  });

  test("one the server refuses goes, and its ticket says so", async () => {
    const { q, claims, kept } = await after(
      [[without, keep("b1")]], noReplica(),
      { answer: () => { throw new ApiError(400, "/api/ops", "bad"); } });
    const done = await q.putBack(claims());
    if (done.status !== "lane") throw new Error(done.status);
    q.setOnline(true);
    await expect(done.tickets[0].delivered)
      .resolves.toMatchObject({ status: "failed" });
    expect(kept()).toEqual([]);
  });

  test("what is in the lane already is not added again", async () => {
    const { q, claims, posts } =
      await after([[without, keep("b1")]], noReplica());
    const taken: Claim[] = await claims();
    await q.putBack(Promise.resolve(taken));
    const again = await q.putBack(Promise.resolve(taken));
    expect(again).toMatchObject({ status: "lane", tickets: [] });
    q.setOnline(true);
    await q.drain();
    expect(posts).toEqual(["b1"]);
  });
});

describe("a claim that comes later", () => {
  test.each(["poison", "startup", "recovery"] as const)(
    "waits while %s holds the barrier, and holds up no edit", async (owner) => {
    const replica = memReplica();
    const { q, claims } = await after([[keep("b1")]], replica);
    const [claim] = await claims();
    q.pause(owner);
    const back = q.putBackLate(claim);
    await q.enqueue([op("own")]).settled;
    await turn();
    expect(replica.rows.map((r) => r.batch_id)).toEqual(["own-1"]);
    q.resume(owner);
    await expect(back).resolves.toMatchObject({ status: "stored" });
    expect(replica.rows.map((r) => r.batch_id)).toEqual(["own-1", "b1"]);
  });

  describe("held up, with the replica found to be unusable", () => {
    /** A late claim waiting for poison, in a page load that then learns. */
    async function learns(...writes: Write[]) {
      const page = await after([writes], noReplica());
      page.q.pause("poison");
      const [claim] = await page.claims();
      let outcome: PutBackOutcome | undefined;
      void page.q.putBackLate(claim).then((o) => { outcome = o; });
      await turn();
      expect(outcome).toBeUndefined();
      await page.q.enqueue([op("own")]).settled;
      await turn();
      return { ...page, claim, outcome: () => outcome };
    }

    test("gives up at once what only a page load with one may take",
    async () => {
      const { q, claim, outcome, kept } = await learns(keep("b1"));
      expect(q.holds("poison")).toBe(true);
      expect(outcome()).toEqual(
        { status: "lane", tickets: [], refused: [], left: [claim] });
      expect(kept()).toEqual(["b1", "own-1"]);
    });

    test("goes on waiting with what was made without one", async () => {
      const { q, posts, outcome } = await learns(without, keep("b1"));
      expect(outcome()).toBeUndefined();
      q.setOnline(true);
      await turn();
      expect(posts).toEqual([]);
      q.resume("poison");
      await turn();
      expect(outcome()).toMatchObject({ status: "lane", left: [] });
      expect(posts).toEqual(["own-1", "b1"]);
    });
  });

  test("waits for a claim made while it was in line for the replica",
  async () => {
    const replica = memReplica();
    const store = replica.enqueue;
    const gate = defer<void>();
    replica.enqueue = async (ops, id) => { await gate.promise; return store(ops, id); };
    const { q, claims } = await after([[keep("b1")]], replica);
    const [claim] = await claims();
    q.enqueue([op("own")]);
    const back = q.putBackLate(claim);
    await turn();
    q.pause("poison");
    gate.resolve();
    await turn();
    expect(replica.rows.map((r) => r.batch_id)).toEqual(["own-1"]);
    q.resume("poison");
    await back;
    expect(replica.rows.map((r) => r.batch_id)).toEqual(["own-1", "b1"]);
  });

  test("its ticket says so when the server refuses the stored batch before "
    + "the replica has answered", async () => {
    const answered = defer<void>();
    const refused = defer<OpsAck>();
    const replica = memReplica();
    const { putBack } = replica;
    replica.putBack = async (batches) => {
      const result = await putBack(batches);
      await answered.promise;
      return result;
    };
    replica.rows.push(row(1, "b1"));
    const { q, claims } = await after([[keep("b1")]], replica,
                                      { answer: () => refused.promise });
    q.setOnline(true);
    await turn();
    const [claim] = await claims();
    const putting = q.putBackLate(claim);
    await turn();

    refused.reject(new ApiError(400, "/api/ops", "bad batch"));
    await turn();
    answered.resolve();
    const done = await putting;
    if (done.status === "left") throw new Error("not stored");
    replica.rows.length = 0;
    q.resume("poison");

    expect(await done.tickets[0].delivered).toMatchObject({ status: "failed" });
  });

  test("its ticket says nothing of a refusal from before it was put back",
  async () => {
    const replica = memReplica();
    replica.rows.push(row(1, "b1"));
    let accept = false;
    const { q, claims, posts } = await after([[keep("b1")]], replica, {
      answer: () => {
        if (!accept) throw new ApiError(400, "/api/ops", "bad batch");
        return ACK;
      } });
    q.setOnline(true);
    await turn();
    expect(q.holds("poison")).toBe(true);
    replica.rows.length = 0;
    q.resume("poison");

    accept = true;
    const [claim] = await claims();
    const done = await q.putBackLate(claim);
    if (done.status === "left") throw new Error("not stored");

    expect(await done.tickets[0].delivered).toEqual({ status: "delivered" });
    expect(posts).toEqual(["b1", "b1"]);
  });

  test("does not wait for an outline repair", async () => {
    const replica = memReplica();
    const { q, claims } = await after([[keep("b1")]], replica);
    q.pause("lane");
    const [claim] = await claims();
    await expect(q.putBackLate(claim)).resolves
      .toMatchObject({ status: "stored" });
  });

  test("is left when the queue is disposed as it waits", async () => {
    const { q, claims, kept } = await after([[keep("b1")]], memReplica());
    q.pause("poison");
    const [claim] = await claims();
    const back = q.putBackLate(claim);
    q.dispose();
    await expect(back).resolves.toEqual({ status: "left" });
    expect(kept()).toEqual(["b1"]);
  });
});

describe("what an earlier page load stored behind its lane", () => {
  /** A page load over `replica` that makes `edits` in turn, offline, and dies:
   * "lane" is not stored, "bare" is stored or not with no room for a copy. */
  async function died(replica: ReturnType<typeof memReplica>,
                      edits: [id: string, how: "lane" | "bare" | "bare lane"][]) {
    const env = fakeUnstoredEnv();
    const owner = clientIdOf("before");
    const unstored = createUnstoredStore(env.tab(owner));
    await turn();
    const ids = edits.map(([id]) => bid(id));
    const store = replica.enqueue.bind(replica);
    let how: string = "";
    const q = createOpQueue({ ...replica, enqueue: (...args) =>
      how.endsWith("lane") ? Promise.reject(new Error("disk I/O error")) : store(...args) }, {
      unstored, clientId: owner, newBatchId: () => ids.shift()!,
      poisonStore: { read: () => [], write: () => undefined },
      post: () => new Promise(() => undefined),
    });
    q.setOnline(false);
    for (const [id, next] of edits) {
      how = next;
      env.full = next.startsWith("bare");
      await q.enqueue([op(id)]).settled;
    }
    env.full = false;
    q.dispose();
    env.kill(owner);
    return env;
  }
  async function sent(replica: Replica, env: FakeUnstoredEnv): Promise<BatchId[]> {
    const unstored = createUnstoredStore(env.tab(HERE));
    await turn();
    const posts: BatchId[] = [];
    const q = createOpQueue(replica, { unstored, clientId: HERE,
      poisonStore: { read: () => [], write: () => undefined },
      post: async (body) => { posts.push(body.batch_id); return ACK; } });
    q.setOnline(false);
    await q.putBack(unstored.claimEarlier());
    q.setOnline(true);
    await q.drain();
    return posts;
  }

  test("goes out behind it, though there was no room to keep it", async () => {
    const replica = memReplica();
    const env = await died(replica, [["older", "lane"], ["newer", "bare"]]);
    expect(await sent(replica, env)).toEqual(["older", "newer"]);
  });

  test("goes out behind each of two that were kept", async () => {
    const replica = memReplica();
    const env = await died(replica, [["oldest", "lane"], ["older", "lane"],
                                     ["newer", "bare"]]);
    expect(await sent(replica, env)).toEqual(["oldest", "older", "newer"]);
  });

  test("goes out behind it when a later one in the lane had no copy either",
  async () => {
    const replica = memReplica();
    const env = await died(replica, [["older", "lane"], ["lost", "bare lane"],
                                     ["newer", "bare"]]);
    expect(await sent(replica, env)).toEqual(["older", "newer"]);
  });

  test("goes out behind one put back in the lane before the page's own lock came",
  async () => {
    const env = fakeUnstoredEnv();
    const [first, second] = [clientIdOf("first"), clientIdOf("second")];
    const maker = createUnstoredStore(env.tab(first));
    await turn();
    maker.noReplica();
    maker.putBatch(bid("older"), [op("older")], null);
    env.kill(first);

    const replica = memReplica();
    const { locks, ...tab } = env.tab(second);
    const unstored = createUnstoredStore({ ...tab, locks: {
      request: (name, options, granted) => name.endsWith(second)
        ? new Promise(() => undefined) : locks!.request(name, options, granted),
    } });
    const q = createOpQueue({ ...replica, putBack: () =>
      Promise.reject(new ReplicaUnusableError("no replica yet")) }, {
      unstored, clientId: second, newBatchId: () => bid("newer"),
      poisonStore: { read: () => [], write: () => undefined },
      post: () => new Promise(() => undefined),
    });
    q.setOnline(false);
    expect((await q.putBack(unstored.claimEarlier())).status).toBe("lane");
    await q.enqueue([op("newer")]).settled;
    expect(env.storage.length).toBe(1);
    q.dispose();
    env.kill(second);

    expect(await sent(replica, env)).toEqual(["older", "newer"]);
  });
});

test("a batch stored with the lane empty goes to the replica as it always did",
async () => {
  const enqueue = vi.fn(memReplica().enqueue);
  const { q } = await after([], memReplica({ enqueue }));
  await q.enqueue([op("x")]).settled;
  expect(enqueue.mock.calls).toEqual([[[op("x")], bid("own-1")]]);
});

describe("a worker that answers nothing for a while", () => {
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) {
      await new Promise<void>((done) => { setImmediate(done); });
    }
  };

  /** `mem` behind the real RPC client, whose worker runs no call while stuck
   * and then runs them all in turn. */
  function slowWorker(mem: Replica) {
    const page: PortLike = { postMessage: () => undefined, onmessage: null };
    const worker: PortLike = {
      postMessage: (data) => { page.onmessage?.({ data: structuredClone(data) }); },
      onmessage: null,
    };
    const waiting: unknown[] = [];
    const calls: string[] = [];
    let stuck = false;
    page.postMessage = (data) => {
      calls.push((data as { method: string }).method);
      if (stuck) waiting.push(data);
      else worker.onmessage?.({ data });
    };
    serveRpc<Pick<ReplicaRpc, "nextBatch" | "pendingCount" | "pendingBatches"
      | "putBack" | "enqueue" | "deleteBatch">>(worker, {
      nextBatch: () => mem.nextBatch(),
      pendingCount: () => mem.pendingCount(),
      pendingBatches: () => mem.pendingBatches(),
      putBack: ({ batches }) => mem.putBack(batches),
      enqueue: ({ ops, batchId, ahead }) => mem.enqueue(ops, batchId, ahead),
      deleteBatch: ({ id, batchId, ackedSeq }) => mem.deleteBatch(id, batchId, ackedSeq),
    });
    return {
      replica: createReplica(page), calls,
      stick: () => { stuck = true; },
      free: () => {
        stuck = false;
        for (const data of waiting.splice(0)) worker.onmessage?.({ data });
      },
    };
  }

  // The drain's read goes out at 0 s, the put-back at 1 s and the edit's own
  // call once the put-back's time is up. The read must not outlast the other
  // two: "none left" from before the put-back would send the lane first.
  test.each([2, 30.5, 32, 62, 120])(
    "sends a batch put back before an edit made after it, freed at %d s",
    async (freedAt) => {
    const worker = slowWorker(memReplica());
    const { q, claims, posts } = await after([[keep("b1")]], worker.replica);
    const [claim] = await claims();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      worker.stick();
      q.setOnline(true);
      await flush();
      expect(worker.calls).toEqual(["nextBatch"]);
      let now = 0;
      const until = async (s: number): Promise<void> => {
        for (; now < s; now += 0.5) {
          vi.advanceTimersByTime(500);
          await flush();
        }
      };
      await until(1);
      void q.putBackLate(claim);
      await flush();
      q.enqueue([op("own")]);
      await until(freedAt);
      worker.free();
      await flush();
      await until(freedAt + 120);
      expect([...new Set(posts)]).toEqual(["b1", "own-1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
