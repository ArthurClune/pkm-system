// The queue: durable batches with batch_id, poison handling, retention of
// failed local persistence, and the connectivity/backoff/recovery policy every
// drain obeys. The fake Replica it drives lives in ./memReplica.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError, defaultUnauthorizedHandler, setUnauthorizedHandler } from "../api/client";
import type { BatchId } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { OpBatch, OpsAck, SkippedOp } from "../api/payloads";
import { MAX_BLOCK_TEXT_CHARS, MAX_LINK_NESTING } from "../grammar/textLimits";
import type { Replica } from "../replica/client";
import { ReplicaError, ReplicaUnusableError,
         RpcLifecycleError } from "../replica/errors";
import {
  jsonResponse, canonicalTitleOf, uidOf, batchIdOf, pendingRowIdOf, seqOf, bodyBatchId, jsonRecord,
  objectContaining, sentBody, clientIdOf, fakeUnstoredEnv,
} from "../test-helpers";
import { sha256Hex } from "../replica/sha256";
import { memReplica } from "./memReplica";
import { parseStoredIntents } from "./poisonIntents";
import { clientId, createOpQueue, QueueDisposedError, type Desync,
         type PoisonEvent } from "./opQueue";
import { entryKey, parseEntry } from "./unstoredCore";
import { createUnstoredStore } from "./unstoredStore";

const op = (rawUid: string): BlockOp => ({ op: "delete", uid: uidOf(rawUid) });
// Every test here picks an arbitrary batch-id string, same shape as the
// production mint; this mints the brand once rather than at every call.
const bid = (s: string): BatchId => batchIdOf(s);

beforeEach(() => { localStorage.clear(); });
// jsdom's window.location is unforgeable: apiFetch's real 401 handler sets
// window.location.href, which jsdom only logs as "Not implemented:
// navigation" rather than executing — a warning src/test-setup.ts turns into
// a failure for whichever test happens to be running when it lands. A test
// that pushes a 401 through the queue stubs the handler instead.
afterEach(() => { setUnauthorizedHandler(defaultUnauthorizedHandler); });

function fetchSeq(responses: Array<() => Response | Promise<Response>>) {
  const bodies: { url: string; body: unknown }[] = [];
  let call = 0;
  const mock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    const make = responses[Math.min(call, responses.length - 1)];
    call += 1;
    return make();
  });
  vi.stubGlobal("fetch", mock);
  return { bodies, mock };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** The exhausted-SAH-pool shape: local storage is unavailable, and that is
 * never a server rejection. */
const CANTOPEN =
  "SQLITE_CANTOPEN: sqlite3 result code 14: unable to open database file";

/** A queue whose local persistence always fails, so every enqueue lands in the
 * in-memory lane. */
const laneOnlyReplica = (over: Partial<Replica> = {}) => memReplica({
  enqueue: async () => { throw new Error(CANTOPEN); },
  ...over,
});

describe("batches an earlier page load left", () => {
  const left = (n: number, poisoned = false) => ({
    id: pendingRowIdOf(n), batch_id: bid(`left-${n}`),
    ops: [op(`tuid-left${n}`)], poisoned,
  });

  test("each gets a ticket that its delivery resolves", async () => {
    fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    replica.rows.push(left(1), left(2));
    const q = createOpQueue(replica);

    const adopted = await q.adoptLeftovers();
    expect(adopted.map((w) => w.ops)).toEqual([left(1).ops, left(2).ops]);
    await q.drain();
    for (const { ticket } of adopted) {
      await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
    }
  });

  test("one the server rejects fails its ticket", async () => {
    fetchSeq([() => jsonResponse({ detail: "no" }, 400)]);
    const replica = memReplica();
    replica.rows.push(left(1));
    const q = createOpQueue(replica);

    const [{ ticket }] = await q.adoptLeftovers();
    await q.drain();
    await expect(ticket.delivered).resolves.toMatchObject({ status: "failed" });
  });

  test("rejected ones, marked or still to be marked, are left out", async () => {
    const replica = memReplica();
    replica.rows.push(left(1, true), left(2), left(3));
    const q = createOpQueue(replica, { poisonStore: {
      read: () => [{ ...left(2), status: 400, message: "no" }],
      write: () => undefined,
    } });
    const adopted = await q.adoptLeftovers();
    expect(adopted.map((w) => w.ops)).toEqual([left(3).ops]);
  });

  test("a write of this session keeps its own ticket", async () => {
    fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    replica.rows.push(left(1));
    const q = createOpQueue(replica);
    q.pause("startup");
    const own = q.enqueue([op("tuid-own")]);
    await q.settled();

    const adopted = await q.adoptLeftovers();
    expect(adopted.map((w) => w.ops)).toEqual([left(1).ops]);
    q.resume("startup");
    await q.drain();
    await expect(own.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("a replica that cannot answer gives none", async () => {
    const q = createOpQueue(memReplica({
      pendingBatches: async () => { throw new Error(CANTOPEN); },
    }));
    await expect(q.adoptLeftovers()).resolves.toEqual([]);
  });

  test("a queue disposed during the read gives none", async () => {
    const replica = memReplica();
    replica.rows.push(left(1));
    const q = createOpQueue(replica);
    const read = q.adoptLeftovers();
    q.dispose();
    await expect(read).resolves.toEqual([]);
  });
});

describe("durable batch delivery", () => {
  test("clientId is stable and uid-shaped", () => {
    expect(clientId).toMatch(/^[a-zA-Z0-9_-]{6,32}$/);
  });

  test("drains each persisted batch as one POST carrying its batch_id", async () => {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const q = createOpQueue(replica);
    const counts: number[] = [];
    q.onPending((n) => counts.push(n));
    q.enqueue([op("tuid-u1")]);
    q.enqueue([op("tuid-u2")]);
    await q.settled();
    await q.drain();
    expect(bodies.map((b) => b.body)).toEqual([
      { client_id: clientId, batch_id: replica.enqueued[0], ops: [op("tuid-u1")] },
      { client_id: clientId, batch_id: replica.enqueued[1], ops: [op("tuid-u2")] },
    ]);
    expect(replica.rows).toEqual([]);
    expect(counts.at(-1)).toBe(0);
  });

  test("an acknowledged batch is deleted with the journal seq its ack named", async () => {
    // The seq lets a pull that snapshotted this batch as pending
    // apply a window that already carries it instead of refetching.
    fetchSeq([
      () => jsonResponse({ ok: true, ts: 1, applied: 1, seq: 42 }),
      // an ack stored before the field existed replays without it
      () => jsonResponse({ ok: true, ts: 1, applied: 1 }),
    ]);
    const replica = memReplica();
    const base = replica.deleteBatch;
    const deletes: Array<[number, string, number | undefined]> = [];
    replica.deleteBatch = async (id, batchId, ackedSeq) => {
      deletes.push([id, batchId, ackedSeq]);
      return base(id, batchId);
    };
    const q = createOpQueue(replica);
    q.enqueue([op("tuid-u1")]);
    q.enqueue([op("tuid-u2")]);
    await q.settled();
    await q.drain();
    // the batch id too, so a delete can never hit a row that reuses the id
    expect(deletes).toEqual([
      [1, replica.enqueued[0], 42], [2, replica.enqueued[1], undefined],
    ]);
  });

  test("offline: batches persist without posting; reconnect drains in order", async () => {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const q = createOpQueue(replica);
    q.setOnline(false);
    q.enqueue([op("tuid-u1")]);
    q.enqueue([op("tuid-u2")]);
    await q.settled();
    await q.drain();
    expect(bodies).toEqual([]);
    expect(replica.rows.length).toBe(2); // durable, not dropped
    q.setOnline(true);
    await q.settled();
    await q.drain();
    expect(bodies.map((b) => bodyBatchId(b.body)))
      .toEqual(replica.enqueued);
  });

  test("a 4xx emits batch details and pauses later delivery before notifying", async () => {
    const { bodies } = fetchSeq([
      () => jsonResponse({ detail: "bad op" }, 400),
      () => jsonResponse({ ok: true }),
    ]);
    const replica = memReplica();
    const q = createOpQueue(replica);
    const poisons: PoisonEvent[] = [];
    q.onPoison((event) => poisons.push(event));
    q.enqueue([op("tuid-bad")]);
    q.enqueue([op("tuid-good")]);
    await q.settled();
    const outcome = await q.drain();
    expect(poisons).toEqual([{
      id: 1,
      batch_id: replica.enqueued[0],
      ops: [op("tuid-bad")],
      status: 400,
      message: "request failed: 400 /api/ops: bad op",
    }]);
    expect(outcome).toMatchObject({ status: "blocked", reason: "recovering" });
    expect(replica.rows).toEqual([
      expect.objectContaining({ batch_id: replica.enqueued[0], poisoned: true }),
      expect.objectContaining({ batch_id: replica.enqueued[1], poisoned: false }),
    ]);
    expect(bodies).toHaveLength(1); // the good batch waits for repair

    q.resume("poison");
    await q.drain();
    expect(bodies).toHaveLength(2);
  });

  test.each([409, 422])(
    "a %d on a durable batch still poisons it (stays terminal)", async (status) => {
      const { bodies } = fetchSeq([
        () => jsonResponse({ detail: "still bad" }, status),
        () => jsonResponse({ ok: true }),
      ]);
      const replica = memReplica();
      const q = createOpQueue(replica);
      const poisons: unknown[] = [];
      q.onPoison((event) => poisons.push(event));
      q.enqueue([op("tuid-bad")]);
      q.enqueue([op("tuid-good")]);
      await q.settled();
      const outcome = await q.drain();
      expect(poisons).toHaveLength(1);
      expect(outcome).toMatchObject({ status: "blocked", reason: "recovering" });
      expect(bodies).toHaveLength(1); // the good batch waits for repair
    },
  );

  test("a 4xx raises the internal poison barrier before durable mark resolves", async () => {
    const { bodies } = fetchSeq([
      () => jsonResponse({ detail: "bad op" }, 400),
      () => jsonResponse({ ok: true }),
    ]);
    let releaseMark!: () => void;
    const markGate = new Promise<void>((resolve) => { releaseMark = resolve; });
    let markStarted!: () => void;
    const marking = new Promise<void>((resolve) => { markStarted = resolve; });
    const replica = memReplica({
      markPoisoned: async (id) => {
        markStarted();
        await markGate;
        replica.rows.find((row) => row.id === id)!.poisoned = true;
        return {
          pending: replica.rows.filter((row) => !row.poisoned).length,
          matched: true,
        };
      },
    });
    const q = createOpQueue(replica);
    const publicEvents: PoisonEvent[] = [];
    q.onPoison((event) => publicEvents.push(event));

    q.enqueue([op("tuid-bad")]);
    q.enqueue([op("tuid-good")]);
    await marking;
    const observedWhileMarkBlocked = {
      claimed: q.holds("poison"),
      publicEvents: [...publicEvents],
      postedBatchIds: bodies.map((body) =>
        bodyBatchId(body.body)),
    };
    releaseMark();
    await q.drain();

    expect(observedWhileMarkBlocked).toEqual({
      claimed: true,
      publicEvents: [], // public details follow durable mark
      postedBatchIds: [replica.enqueued[0]],
    });
    expect(publicEvents).toHaveLength(1);
    expect(bodies.map((body) => bodyBatchId(body.body)))
      .toEqual([replica.enqueued[0]]); // rejected exactly once; later batch still held
  });

  test("a durable batch from a previous page load drains on the first connect", async () => {
    // a reload can kill an in-flight POST: the batch survives in the replica,
    // and the first socket connect of the next session must drain it even
    // though the queue never saw a setOnline(false)
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    replica.rows.push({ id: pendingRowIdOf(99), batch_id: bid("leftover"), ops: [op("tuid-u1")],
                        poisoned: false });
    const q = createOpQueue(replica);
    q.setOnline(true); // the socket's first connect after the reload
    await q.settled();
    await q.drain();
    expect(bodies.map((b) => bodyBatchId(b.body)))
      .toEqual(["leftover"]);
    expect(replica.rows).toEqual([]);
  });

  test("a network error keeps the batch; the next online kick retries it", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("network down");
      return jsonResponse({ ok: true });
    }));
    const replica = memReplica();
    const q = createOpQueue(replica);
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(replica.rows.length).toBe(1); // retained
    q.setOnline(false);
    q.setOnline(true); // reconnect kick
    await q.settled();
    await q.drain();
    expect(replica.rows).toEqual([]);
  });

  test("a slow drain POST does not delay persisting later edits", async () => {
    // durability must never wait on the network: if it did, a reload during
    // one slow POST would lose every edit made behind it
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("fetch", vi.fn(async () => {
      await gate;
      return jsonResponse({ ok: true });
    }));
    const replica = memReplica();
    const q = createOpQueue(replica);
    q.enqueue([op("tuid-u1")]);
    await vi.waitFor(() => { expect(replica.rows.length).toBe(1); });
    q.enqueue([op("tuid-u2")]); // first POST still in flight
    await vi.waitFor(() => { expect(replica.rows.length).toBe(2); });
    release();
    await q.settled();
    await q.drain();
    expect(replica.rows).toEqual([]); // both drained once the network freed up
  });
});

describe("an enqueue the replica cannot persist", () => {
  test("a disk-full enqueue is retained for ordered delivery", async () => {
    // An exhausted disk reaches the queue as a bare SQLITE_IOERR — the
    // opfs-sahpool VFS swallows the QuotaExceededError DOMException — so there
    // is no storage-specific handling to test, only retention.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica({
      enqueue: async () => {
        throw new ReplicaError("SQLITE_IOERR: disk I/O error");
      },
    });
    const q = createOpQueue(replica);
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    // retained in memory, then delivered by the drain under queue policy
    const body = jsonRecord(bodies[0].body);
    expect(body.client_id).toBe(clientId);
    expect(body.batch_id).toBeDefined();
    expect(body.ops).toEqual([op("tuid-u1")]);
  });

  test("an OPFS access-handle contention enqueue failure is retained, not desynced", async () => {
    // A page reload (or the e2e's per-navigation worker churn) can leave the
    // prior worker's OPFS SAH pool briefly locked, so replica.enqueue rejects
    // with the sqlite-wasm "createSyncAccessHandle" contention error. That is a
    // local-storage problem, never a server rejection: the edit must still be
    // delivered online — through the drain, so it cannot overtake older batches
    // or ignore backoff — and onDesync (which would wipe the active outline)
    // must NOT fire.
    //
    // Retention turns on whether the replica reported the failure as a
    // rejection of the op, not on matching this message against an allowlist.
    // The message is incidental.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica({
      enqueue: async () => {
        throw new Error(
          "Failed to execute 'createSyncAccessHandle' on 'FileSystemFileHandle':"
          + " Access Handles cannot be created if there is another open Access"
          + " Handle or Writable stream associated with the same file.");
      },
    });
    const desyncs: unknown[] = [];
    const q = createOpQueue(replica);
    q.onDesync((e) => desyncs.push(e.error));
    const ticket = q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(desyncs).toEqual([]); // no spurious desync repair / outline wipe
    const body = jsonRecord(bodies[0].body);
    expect(body.client_id).toBe(clientId);
    expect(body.batch_id).toBeDefined();
    expect(body.ops).toEqual([op("tuid-u1")]);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("an exhausted SAH pool enqueue failure is retained, not desynced", async () => {
    // A pool that raced its way to a single slot holds the database file and
    // nothing else, so SQLite cannot create the rollback journal a write
    // transaction needs and every enqueue fails with SQLITE_CANTOPEN.
    // Like access-handle contention this is purely local: it must deliver
    // online — through the drain, so it cannot overtake older batches or
    // ignore backoff — and must NOT fire onDesync, whose repair wipes the
    // active outline and detaches the editor mid-keystroke.
    //
    // Retention turns on whether the replica reported a rejection of the op,
    // not on matching this message against an allowlist. This failure happens
    // on a SUCCESSFULLY OPEN database, so it is not an availability failure at
    // all — which is why the rule cannot be a check on the availability type.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = laneOnlyReplica();
    const desyncs: unknown[] = [];
    const q = createOpQueue(replica);
    q.onDesync((e) => desyncs.push(e.error));
    const ticket = q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(desyncs).toEqual([]);
    const body = jsonRecord(bodies[0].body);
    expect(body.ops).toEqual([op("tuid-u1")]);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("a replica that REJECTS the op desyncs and is not retained", async () => {
    // An unsupported title syntax is the replica refusing the op on its merits
    // (replica/queue.ts throws LocalOpError), and the server would refuse it
    // too — so retaining and retrying it can never help. The retain rule is a
    // blocklist ("retain everything except this"), not a message allowlist:
    // opQueue.ts reads `replicaError?.rejected === true` as the sole
    // discriminator for the only onDesync path a replica failure can reach, so
    // this is a test of the flag itself, not just of the message.
    const replica = memReplica({
      enqueue: async () => { throw new ReplicaError(
        'unsupported reference title syntax: "a[[b]]"', { rejected: true }); },
    });
    const desyncs: unknown[] = [];
    const q = createOpQueue(replica);
    q.onDesync((e) => desyncs.push(e.error));
    const ticket = q.enqueue([
      { op: "update_text", uid: uidOf("tuid-u1"), text: "a[[b]]" },
    ]);

    await expect(ticket.settled).resolves.toMatchObject({ status: "failed" });
    await expect(ticket.delivered).resolves.toMatchObject({ status: "failed" });
    expect(desyncs).toHaveLength(1);
    // Not retained: nothing is left pending to deliver.
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
  });

  test.each([
    ["longer than the length cap", "x".repeat(MAX_BLOCK_TEXT_CHARS + 1)],
    ["nested past the cap",
     "[[a//".repeat(MAX_LINK_NESTING + 1) + "x" + "]]".repeat(MAX_LINK_NESTING + 1)],
  ])("a text %s is refused before the replica: terminal, never posted",
  async (_case, text) => {
    // A session without a usable replica retains whatever its enqueue
    // throws and posts it, and the server's 400 would then discard the
    // batch's other ops too. The queue judges first, as the replica does,
    // and takes the same terminal path as an op the replica rejects.
    const { mock } = fetchSeq([() => jsonResponse({ ok: true })]);
    const persisted: BlockOp[][] = [];
    const replica = laneOnlyReplica({
      enqueue: async (ops) => { persisted.push(ops); throw new Error(CANTOPEN); },
    });
    const desyncs: unknown[] = [];
    const q = createOpQueue(replica);
    q.onDesync((e) => desyncs.push(e.error));
    const ticket = q.enqueue([
      op("tuid-u0"),
      { op: "update_text", uid: uidOf("tuid-u1"), text },
    ]);

    await expect(ticket.settled).resolves.toMatchObject({ status: "failed" });
    await expect(ticket.delivered).resolves.toMatchObject({ status: "failed" });
    expect(desyncs).toHaveLength(1);
    expect(String(desyncs[0])).toContain("block tuid-u1:");
    expect(persisted).toEqual([]);
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(mock).not.toHaveBeenCalled();
  });

  test("a text at both caps is retained and posted", async () => {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const q = createOpQueue(laneOnlyReplica());
    const desyncs: unknown[] = [];
    q.onDesync((e) => desyncs.push(e.error));
    const atCap = "[[a//".repeat(MAX_LINK_NESTING) + "]]".repeat(MAX_LINK_NESTING);
    const text = atCap + "x".repeat(MAX_BLOCK_TEXT_CHARS - atCap.length);
    const ticket = q.enqueue([{ op: "update_text", uid: uidOf("tuid-u1"), text }]);
    await q.settled();
    await q.drain();
    expect(desyncs).toEqual([]);
    expect(bodies).toHaveLength(1);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("an unclassified replica enqueue failure is retained, not desynced", async () => {
    // Retention is a one-item blocklist, not an allowlist of error shapes: an
    // error carrying no flags at all is retained, because a plain error is not
    // the replica reporting that it refused the op. Only that one report means
    // the server would refuse it too — everything else means "could not
    // persist locally", which is never grounds for wiping the active outline
    // to server state.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica({
      enqueue: async () => { throw new Error("worker crashed"); },
    });
    const desyncs: unknown[] = [];
    const q = createOpQueue(replica);
    q.onDesync((e) => desyncs.push(e.error));
    const ticket = q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(desyncs).toEqual([]);
    expect((bodies[0].body as { ops: unknown[] }).ops).toEqual([op("tuid-u1")]);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("a terminal RPC failure retains the op instead of desyncing", async () => {
    // A dead worker or a module chunk 404 after a deploy makes every call
    // reject with RpcLifecycleError, which no availability *mode* would ever
    // see because SyncProvider only reports "no-replica" for
    // availabilityOf(error) === "unusable", never reached here.
    fetchSeq([() => jsonResponse({ ok: true })]);
    const desyncs: unknown[] = [];
    const replica = memReplica();
    replica.enqueue = () => Promise.reject(
      new RpcLifecycleError("worker-error", "replica worker failed"));
    replica.nextBatch = () => Promise.reject(
      new RpcLifecycleError("worker-error", "replica worker failed"));
    const queue = createOpQueue(replica);
    queue.onDesync((e) => desyncs.push(e.error));
    const ticket = queue.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]);
    await ticket.settled;
    expect(desyncs).toEqual([]);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("an RPC timeout retains the op but does not latch the replica off", async () => {
    // A timeout rejects one request and leaves the RPC client usable, so it
    // must not be mistaken for a dead replica: the next drain still asks.
    fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    let enqueues = 0;
    replica.enqueue = () => {
      enqueues += 1;
      return Promise.reject(new RpcLifecycleError("timeout", "replica RPC enqueue timed out"));
    };
    let nextBatchCalls = 0;
    replica.nextBatch = () => { nextBatchCalls += 1; return Promise.resolve(null); };
    const queue = createOpQueue(replica);
    await queue.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]).delivered;
    await queue.drain();
    expect(enqueues).toBe(1);
    expect(nextBatchCalls).toBeGreaterThan(0);
  });

  test("a lost-reply enqueue retains the lane copy under the durable row's batch id", async () => {
    // The worker persisted the row but the reply never arrived (e.g. iOS
    // suspending the PWA mid-RPC). Both copies may deliver; they must carry
    // ONE batch id so the second POST hits the server's applied_batches
    // replay (stored ack) instead of a create-collision 400.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const persist = replica.enqueue.bind(replica);
    replica.enqueue = async (ops, batchId) => {
      void await persist(ops, batchId);
      throw new RpcLifecycleError("timeout", "replica RPC enqueue timed out");
    };
    const q = createOpQueue(replica);
    await q.enqueue([op("tuid-u1")]).delivered;
    await q.drain();
    const ids = bodies.map((b) => bodyBatchId(b.body));
    expect(ids).toHaveLength(2); // durable row first, then the retained copy
    expect(ids[1]).toBe(ids[0]);
  });

  test("a dead replica is asked once, then never again", async () => {
    const replica = memReplica();
    let nextBatchCalls = 0;
    replica.nextBatch = () => {
      nextBatchCalls += 1;
      return Promise.reject(new ReplicaUnusableError("no openable database"));
    };
    const queue = createOpQueue(replica);
    await expect(queue.drain()).resolves.toEqual({ status: "drained" });
    await expect(queue.drain()).resolves.toEqual({ status: "drained" });
    expect(nextBatchCalls).toBe(1);
  });
});

describe("write tickets", () => {
  test("offline enqueue settles as persisted while drain reports blocked", async () => {
    const { mock } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const q = createOpQueue(replica);
    q.setOnline(false);

    const ticket = q.enqueue([op("tuid-u1")], ["page", "Page"]);

    await expect(ticket.settled).resolves.toEqual({ status: "persisted", pending: 1 });
    expect(ticket.scope).toEqual(["page", "Page"]);
    await q.settled();
    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "offline", pending: 1,
    });
    expect(mock).not.toHaveBeenCalled();
  });

  test("a write ticket reports delivery only after its durable batch is acknowledged", async () => {
    let release!: () => void;
    const posted = new Promise<void>((done) => { release = done; });
    fetchSeq([async () => {
      await posted;
      return jsonResponse({ ok: true });
    }]);
    const q = createOpQueue(memReplica());

    const ticket = q.enqueue([op("tuid-u1")], ["page", "Page"]);
    await ticket.settled;
    let delivered = false;
    void ticket.delivered.then(() => { delivered = true; });
    await Promise.resolve();
    expect(delivered).toBe(false);

    release();
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("dispose during replica persistence settles delivery exactly once", async () => {
    const persisted = deferred<{ pending: number; batchId: BatchId }>();
    const replica = memReplica({ enqueue: () => persisted.promise });
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const q = createOpQueue(replica);
    const write = q.enqueue([op("tuid-slow")]);
    await Promise.resolve();

    q.dispose();
    persisted.resolve({ pending: 1, batchId: bid("batch-slow") });

    await expect(write.settled).resolves.toEqual({ status: "persisted", pending: 1 });
    let delivery: unknown;
    let deliveries = 0;
    void write.delivered.then((outcome) => {
      delivery = outcome;
      deliveries += 1;
    });
    await Promise.resolve();
    expect(delivery).toMatchObject({ status: "failed" });
    expect(deliveries).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("retryable responses and RPC failures", () => {
  test("a transient 503 returns retryable then the 250ms retry drains", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      vi.stubGlobal("fetch", vi.fn(async () => {
        calls += 1;
        return calls === 1
          ? jsonResponse({ detail: "busy" }, 503)
          : jsonResponse({ ok: true });
      }));
      const replica = memReplica();
      const q = createOpQueue(replica);
      await q.enqueue([op("tuid-u1")]).settled;

      await expect(q.drain()).resolves.toMatchObject({
        status: "blocked", reason: "retryable", pending: 1,
      });
      await vi.advanceTimersByTimeAsync(249);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(q.drain()).resolves.toEqual({ status: "drained" });
      await expect(replica.pendingCount()).resolves.toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([401, 429])(
    "a %d on a durable batch retries under backoff instead of poisoning it",
    async (status) => {
      setUnauthorizedHandler(() => {}); // jsdom cannot navigate; see the afterEach above
      vi.useFakeTimers();
      try {
        let calls = 0;
        vi.stubGlobal("fetch", vi.fn(async () => {
          calls += 1;
          return calls === 1 ? jsonResponse({ detail: "nope" }, status)
                              : jsonResponse({ ok: true });
        }));
        const replica = memReplica();
        const q = createOpQueue(replica);
        const poisons: unknown[] = [];
        q.onPoison((event) => poisons.push(event));
        await q.enqueue([op("tuid-u1")]).settled;

        await expect(q.drain()).resolves.toMatchObject({
          status: "blocked", reason: "retryable", pending: 1,
        });
        expect(poisons).toEqual([]);
        expect(localStorage.getItem("pkm.poison-mark-intents.v1")).toBeNull();
        await vi.advanceTimersByTimeAsync(250);
        await expect(q.drain()).resolves.toEqual({ status: "drained" });
        await expect(replica.pendingCount()).resolves.toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("dispose cancels retry and reports the retained durable batch", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async () => jsonResponse({ detail: "busy" }, 503));
      vi.stubGlobal("fetch", fetchMock);
      const replica = memReplica();
      const q = createOpQueue(replica);
      await q.enqueue([op("tuid-u1")]).settled;
      await expect(q.drain()).resolves.toMatchObject({ reason: "retryable" });

      q.dispose();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      await expect(q.drain()).resolves.toEqual({
        status: "blocked", reason: "disposed", pending: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    ["nextBatch", 200,
      { nextBatch: async () => { throw new Error("next RPC failed"); } }],
    ["deleteBatch", 200,
      { deleteBatch: async () => { throw new Error("delete RPC failed"); } }],
  ] as const)("%s RPC failure fulfills drain with a retryable outcome",
  async (_method, status, over) => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, status)));
    const replica = memReplica(over);
    const q = createOpQueue(replica);

    const write = q.enqueue([op("tuid-u1")]);
    const outcome = q.drain();
    await write.settled;

    await expect(outcome).resolves.toMatchObject({
      status: "blocked", reason: "retryable", pending: 1,
    });
    q.dispose();
  });
});

describe("poison marks and retained mark intents", () => {
  test("markPoisoned RPC failure preserves the barrier without re-POSTing",
  async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}, 400));
    vi.stubGlobal("fetch", fetchMock);
    const error = new Error("poison RPC failed");
    const replica = memReplica({
      markPoisoned: async () => { throw error; },
    });
    const desync = vi.fn();
    const q = createOpQueue(replica);
    q.onDesync(desync);
    const published = vi.fn();
    const markFailed = vi.fn();
    q.onPoisonMarkFailed(markFailed);
    q.onPoison(published);

    const write = q.enqueue([op("tuid-u1")]);
    const outcome = q.drain();
    await write.settled;

    await expect(outcome).resolves.toMatchObject({
      status: "blocked", reason: "recovering", pending: 1, error,
    });
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "recovering", pending: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(q.holds("poison")).toBe(true);
    expect(published).not.toHaveBeenCalled();
    expect(markFailed).toHaveBeenCalledWith({
      event: objectContaining({ id: 1, batch_id: replica.enqueued[0] }),
      error,
    });
    expect(desync).not.toHaveBeenCalled();
    q.dispose();
  });

  test("mark failure Retry durably marks without re-POSTing then publishes poison",
  async () => {
    const { bodies } = fetchSeq([() => jsonResponse({}, 400)]);
    const error = new Error("poison RPC failed");
    let markAttempts = 0;
    const replica = memReplica({
      markPoisoned: async (id) => {
        markAttempts += 1;
        if (markAttempts === 1) throw error;
        replica.rows.find((row) => row.id === id)!.poisoned = true;
        return {
          pending: replica.rows.filter((row) => !row.poisoned).length,
          matched: true,
        };
      },
    });
    const q = createOpQueue(replica);
    const markFailures: unknown[] = [];
    const poisons: PoisonEvent[] = [];
    q.onPoisonMarkFailed((failure) => markFailures.push(failure));
    q.onPoison((event) => poisons.push(event));

    q.enqueue([op("tuid-bad")]);
    q.enqueue([op("tuid-good")]);
    await q.settled();
    await q.drain();

    expect(markFailures).toEqual([{
      event: objectContaining({ id: 1, batch_id: replica.enqueued[0] }),
      error,
    }]);
    expect(poisons).toEqual([]);
    expect(markAttempts).toBe(1);
    expect(bodies).toHaveLength(1);

    await q.retryPoisonMarks();

    expect(markAttempts).toBe(2);
    expect(poisons).toEqual([
      expect.objectContaining({ id: 1, batch_id: replica.enqueued[0] }),
    ]);
    expect(bodies).toHaveLength(1); // Retry only marks; it never calls /api/ops
    expect(replica.rows).toEqual([
      expect.objectContaining({ id: 1, poisoned: true }),
      expect.objectContaining({ id: 2, poisoned: false }),
    ]);
  });

  test("a reload restores mark intent and blocks delivery until marking succeeds",
  async () => {
    const { bodies } = fetchSeq([() => jsonResponse({}, 400)]);
    let markAttempts = 0;
    const replica = memReplica({
      markPoisoned: async (id) => {
        markAttempts += 1;
        if (markAttempts === 1) throw new Error("worker disappeared");
        replica.rows.find((row) => row.id === id)!.poisoned = true;
        return {
          pending: replica.rows.filter((row) => !row.poisoned).length,
          matched: true,
        };
      },
    });
    const firstPage = createOpQueue(replica);
    firstPage.enqueue([op("tuid-bad")]);
    firstPage.enqueue([op("tuid-good")]);
    await firstPage.settled();
    await firstPage.drain();
    firstPage.dispose();

    const reloaded = createOpQueue(replica);
    const poisons: PoisonEvent[] = [];
    reloaded.onPoison((event) => poisons.push(event));

    await expect(reloaded.drain()).resolves.toMatchObject({
      status: "blocked", reason: "recovering", pending: 2,
    });
    expect(bodies).toHaveLength(1); // reload did not resend rejected or later work
    expect(markAttempts).toBe(1);
    expect(reloaded.poisonMarkIntents()).toEqual([
      expect.objectContaining({ id: 1, batch_id: replica.enqueued[0] }),
    ]);

    await reloaded.retryPoisonMarks();

    expect(markAttempts).toBe(2);
    expect(bodies).toHaveLength(1);
    expect(poisons).toEqual([
      expect.objectContaining({ id: 1, batch_id: replica.enqueued[0] }),
    ]);
  });

  test("retained mark intents are deduplicated and retried oldest-first", async () => {
    const first: PoisonEvent = {
      id: pendingRowIdOf(1), batch_id: bid("batch-1"), ops: [op("tuid-first")], status: 400,
      message: "first rejected",
    };
    const second: PoisonEvent = {
      id: pendingRowIdOf(2), batch_id: bid("batch-2"), ops: [op("tuid-second")], status: 422,
      message: "second rejected",
    };
    localStorage.setItem("pkm.poison-mark-intents.v1", JSON.stringify({
      version: 1, intents: [second, first, second],
    }));
    const replica = memReplica();
    replica.rows.push(
      { id: pendingRowIdOf(1), batch_id: bid("batch-1"), ops: [op("tuid-first")], poisoned: false },
      { id: pendingRowIdOf(2), batch_id: bid("batch-2"), ops: [op("tuid-second")], poisoned: false },
    );
    const marked: number[] = [];
    replica.markPoisoned = async (id) => {
      marked.push(id);
      replica.rows.find((row) => row.id === id)!.poisoned = true;
      return {
        pending: replica.rows.filter((row) => !row.poisoned).length,
        matched: true,
      };
    };
    const q = createOpQueue(replica);
    const published: PoisonEvent[] = [];
    q.onPoison((event) => published.push(event));

    expect(q.poisonMarkIntents()).toEqual([first, second]);
    await q.retryPoisonMarks();

    expect(marked).toEqual([1, 2]);
    expect(published).toEqual([first, second]);
    expect(localStorage.getItem("pkm.poison-mark-intents.v1")).toBeNull();
  });

  test("a stale post-mark intent is retried idempotently without delivery", async () => {
    const event: PoisonEvent = {
      id: pendingRowIdOf(1), batch_id: bid("batch-1"), ops: [op("tuid-bad")], status: 400,
      message: "request failed: 400 /api/ops",
    };
    localStorage.setItem("pkm.poison-mark-intents.v1", JSON.stringify({
      version: 1, intents: [event],
    }));
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    replica.rows.push({
      id: pendingRowIdOf(1), batch_id: bid("batch-1"), ops: [op("tuid-bad")], poisoned: true,
    });
    const mark = vi.fn(async () => ({ pending: 0, matched: true }));
    replica.markPoisoned = mark;
    const q = createOpQueue(replica);

    await expect(q.drain()).resolves.toMatchObject({ reason: "recovering" });
    await q.retryPoisonMarks();

    expect(mark).toHaveBeenCalledWith(1, expect.any(String), "batch-1");
    expect(bodies).toEqual([]);
  });

  test("a retained intent cannot poison a reused row id from another batch",
  async () => {
    const stale: PoisonEvent = {
      id: pendingRowIdOf(1), batch_id: bid("deleted-batch"), ops: [op("tuid-old")], status: 400,
      message: "old rejection",
    };
    localStorage.setItem("pkm.poison-mark-intents.v1", JSON.stringify({
      version: 1, intents: [stale],
    }));
    const replica = memReplica();
    replica.rows.push({
      id: pendingRowIdOf(1), batch_id: bid("replacement-batch"), ops: [op("tuid-new")], poisoned: false,
    });
    const mark = vi.fn(async (id: number, _error: string, batchId: BatchId) => {
      const row = replica.rows.find((candidate) =>
        candidate.id === id && candidate.batch_id === batchId);
      if (row) row.poisoned = true;
      return {
        pending: replica.rows.filter((candidate) => !candidate.poisoned).length,
        matched: row !== undefined,
      };
    });
    (replica as unknown as { markPoisoned: typeof mark }).markPoisoned = mark;
    const q = createOpQueue(replica);
    const published: PoisonEvent[] = [];
    q.onPoison((event) => published.push(event));

    await expect(q.retryPoisonMarks()).resolves.toEqual([]);

    expect(mark).toHaveBeenCalledWith(1, expect.any(String), "deleted-batch");
    expect(replica.rows[0]).toMatchObject({
      batch_id: bid("replacement-batch"), poisoned: false,
    });
    expect(q.poisonMarkIntents()).toEqual([]);
    expect(published).toEqual([]);
  });

  test("an unmatched marking round reports itself once, not per intent", async () => {
    const staleOne: PoisonEvent = {
      id: pendingRowIdOf(1), batch_id: bid("deleted-batch-1"), ops: [op("tuid-old1")], status: 400,
      message: "old rejection 1",
    };
    const staleTwo: PoisonEvent = {
      id: pendingRowIdOf(2), batch_id: bid("deleted-batch-2"), ops: [op("tuid-old2")], status: 400,
      message: "old rejection 2",
    };
    localStorage.setItem("pkm.poison-mark-intents.v1", JSON.stringify({
      version: 1, intents: [staleOne, staleTwo],
    }));
    // No rows in the replica at all: both intents' id/batch_id pairs match
    // nothing, so both mark calls report matched: false.
    const replica = memReplica();
    const q = createOpQueue(replica);
    const unmatchedRounds: number[] = [];
    q.onPoisonMarkUnmatched(() => { unmatchedRounds.push(1); });

    await expect(q.retryPoisonMarks()).resolves.toEqual([]);

    expect(unmatchedRounds).toHaveLength(1);
  });

  test("a round with no retained intents never reports an unmatched round", async () => {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const q = createOpQueue(replica);
    const unmatchedRounds: number[] = [];
    q.onPoisonMarkUnmatched(() => { unmatchedRounds.push(1); });

    await expect(q.retryPoisonMarks()).resolves.toEqual([]);

    expect(unmatchedRounds).toEqual([]);
    expect(bodies).toEqual([]);
  });

  test("discarding retained mark intents clears them without touching the replica",
  async () => {
    // The escape from a permanently-wedged profile. Discard must not
    // require an openable replica — that impossibility is the whole scenario.
    const wedged: PoisonEvent = {
      id: pendingRowIdOf(1), batch_id: bid("bad-batch"), ops: [op("tuid-bad")], status: 400,
      message: "request failed: 400 /api/ops",
    };
    localStorage.setItem("pkm.poison-mark-intents.v1", JSON.stringify({
      version: 1, intents: [wedged],
    }));
    const replica = memReplica();
    const mark = vi.fn(async () => { throw new Error("unopenable"); });
    (replica as unknown as { markPoisoned: typeof mark }).markPoisoned = mark;
    const q = createOpQueue(replica);

    q.discardPoisonIntents();

    expect(q.poisonMarkIntents()).toEqual([]);
    expect(localStorage.getItem("pkm.poison-mark-intents.v1")).toBeNull();
    await expect(q.retryPoisonMarks()).resolves.toEqual([]);
    expect(mark).not.toHaveBeenCalled();
  });

  test("corrupt retained mark metadata is ignored safely", async () => {
    localStorage.setItem("pkm.poison-mark-intents.v1", "{not-json");
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const q = createOpQueue(replica);
    q.enqueue([op("tuid-good")]);
    await q.settled();
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies).toHaveLength(1);
  });
});

describe("barrier claims", () => {
  test("holds reports each owner's claim from its pause until its own resume",
  () => {
    const q = createOpQueue(memReplica());
    expect(q.holds("recovery")).toBe(false);
    q.pause("recovery");
    q.pause("lane");
    expect(q.holds("recovery")).toBe(true);
    expect(q.holds("lane")).toBe(true);
    expect(q.holds("poison")).toBe(false);
    q.resume("lane");
    expect(q.holds("lane")).toBe(false);
    expect(q.holds("recovery")).toBe(true);
    q.resume("recovery");
    expect(q.holds("recovery")).toBe(false);
    q.dispose();
  });

  test("holds(\"poison\") is true from construction while a reload's mark " +
       "intents are retained", () => {
    const retained: PoisonEvent = {
      id: pendingRowIdOf(1), batch_id: bid("batch-1"), ops: [op("tuid-bad")],
      status: 400, message: "rejected",
    };
    localStorage.setItem("pkm.poison-mark-intents.v1", JSON.stringify({
      version: 1, intents: [retained],
    }));
    const q = createOpQueue(memReplica());
    expect(q.holds("poison")).toBe(true);
    expect(q.holds("startup")).toBe(false);
    q.dispose();
  });

  test("a durable rejection claims poison before its mark is written",
  async () => {
    fetchSeq([() => jsonResponse({ detail: "bad op" }, 400)]);
    const markGate = deferred<void>();
    const markStarted = deferred<void>();
    const replica = memReplica({
      markPoisoned: async (id) => {
        markStarted.resolve();
        await markGate.promise;
        replica.rows.find((row) => row.id === id)!.poisoned = true;
        return { pending: 0, matched: true };
      },
    });
    const q = createOpQueue(replica);
    q.enqueue([op("tuid-bad")]);
    await markStarted.promise;
    expect(q.holds("poison")).toBe(true);
    markGate.resolve();
    await q.drain();
    expect(q.holds("poison")).toBe(true);
    q.dispose();
  });

  test("onRelease fires once when resume releases a held claim, and not for " +
       "an owner that was not held", () => {
    const q = createOpQueue(memReplica());
    const released: string[] = [];
    q.onRelease((owner) => released.push(owner));
    q.resume("poison");
    q.pause("poison");
    q.pause("poison");
    q.resume("poison");
    q.resume("poison");
    q.pause("lane");
    q.resume("lane");
    expect(released).toEqual(["poison", "lane"]);
    q.dispose();
  });

  test("onBarrier fires when a pause or resume changes the holders, with " +
       "holds() already updated", () => {
    const q = createOpQueue(memReplica());
    const seen: string[] = [];
    q.onBarrier(() => seen.push(`${q.holds("poison")}/${q.holds("lane")}`));
    q.resume("poison");
    q.pause("poison");
    q.pause("poison");
    q.pause("lane");
    q.resume("poison");
    q.resume("poison");
    q.resume("lane");
    expect(seen).toEqual(["true/false", "true/true", "false/true", "false/false"]);
    q.dispose();
  });

  describe("onBarrier fires for a claim the queue makes itself:", () => {
    const heardBy = (q: ReturnType<typeof createOpQueue>): string[] => {
      const heard: string[] = [];
      q.onBarrier(() => heard.push(`${q.holds("poison")}/${q.holds("lane")}`));
      return heard;
    };
    const refused = () => jsonResponse({ detail: "bad op" }, 400);

    test("poison, as the server rejects a stored batch", async () => {
      fetchSeq([refused]);
      const q = createOpQueue(memReplica());
      const heard = heardBy(q);
      q.enqueue([op("tuid-bad")]);
      await vi.waitFor(() => expect(q.holds("poison")).toBe(true));
      expect(heard).toEqual(["true/false"]);
      q.dispose();
    });

    test("lane, as the server rejects a lane entry", async () => {
      fetchSeq([refused]);
      const q = createOpQueue(laneOnlyReplica());
      const heard = heardBy(q);
      q.enqueue([op("tuid-bad")]);
      await vi.waitFor(() => expect(q.holds("lane")).toBe(true));
      expect(heard).toEqual(["false/true"]);
      q.dispose();
    });

    test("poison, as a retained mark is tried again after a release",
    async () => {
      fetchSeq([refused]);
      const q = createOpQueue(memReplica({
        markPoisoned: async () => { throw new Error("mark failed"); },
      }));
      q.enqueue([op("tuid-bad")]);
      await vi.waitFor(() => expect(q.poisonMarkIntents()).toHaveLength(1));
      q.resume("poison");
      const heard = heardBy(q);
      await expect(q.retryPoisonMarks()).rejects.toThrow("mark failed");
      expect(heard).toEqual(["true/false"]);
      q.dispose();
    });
  });

  test("onRelease runs after the release, so holds() is already false inside it",
  () => {
    const q = createOpQueue(memReplica());
    const seen: boolean[] = [];
    q.onRelease((owner) => seen.push(q.holds(owner)));
    q.pause("recovery");
    q.resume("recovery");
    expect(seen).toEqual([false]);
    q.dispose();
  });
});

describe("a write the queue's disposal leaves undelivered", () => {
  const diskFull = async (): Promise<never> => { throw new Error("disk full"); };
  const failsAsDisposed = async (
    write: { delivered: Promise<unknown> },
  ): Promise<void> => {
    const outcome = await write.delivered;
    expect(outcome).toMatchObject({ status: "failed" });
    expect(jsonRecord(outcome).error).toBeInstanceOf(QueueDisposedError);
  };

  test.each([
    ["a stored row", {}],
    ["an entry kept in memory", { enqueue: diskFull }],
  ])("%s fails with QueueDisposedError", async (_name, over) => {
    const q = createOpQueue(memReplica(over));
    q.setOnline(false);
    const write = q.enqueue([op("tuid-u1")]);
    await write.settled;
    q.dispose();
    await failsAsDisposed(write);
  });

  test("so does one enqueued after the disposal", async () => {
    const q = createOpQueue(memReplica());
    q.dispose();
    await failsAsDisposed(q.enqueue([op("tuid-u1")]));
  });

  test.each([
    ["takes it", false], ["fails", true],
  ])("so does one whose store %s after the disposal", async (_name, fails) => {
    const gate = deferred<void>();
    const started = deferred<void>();
    const q = createOpQueue(memReplica({
      enqueue: async (_ops, batchId) => {
        started.resolve();
        await gate.promise;
        if (fails) throw new Error("disk full");
        return { pending: 1, batchId };
      },
    }));
    const write = q.enqueue([op("tuid-u1")]);
    await started.promise;
    q.dispose();
    gate.resolve();
    await failsAsDisposed(write);
  });
});

describe("replica RPC failures and retry delays", () => {
  test("an automatic drain RPC failure is observed without an unhandled rejection", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true })));
    const error = new Error("delete RPC failed");
    const observed = vi.fn();
    const replica = memReplica({
      deleteBatch: async () => { throw error; },
    });
    const q = createOpQueue(replica);
    q.onDrain(observed);

    await q.enqueue([op("tuid-u1")]).settled;

    await vi.waitFor(() => {
      expect(observed).toHaveBeenCalledWith(expect.objectContaining({
        status: "blocked", reason: "retryable", error,
      }));
    }, { timeout: 100 });
    q.dispose();
  });

  test("replica retry delays are 250ms, 1s, then 5s capped and success resets", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      vi.stubGlobal("fetch", vi.fn(async () => {
        calls += 1;
        return calls <= 4 || calls === 6
          ? jsonResponse({ detail: "busy" }, 503)
          : jsonResponse({ ok: true });
      }));
      const replica = memReplica();
      const q = createOpQueue(replica);
      await q.enqueue([op("tuid-u1")]).settled;
      await q.drain();

      await vi.advanceTimersByTimeAsync(249);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(4);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(calls).toBe(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(5);
      await expect(q.drain()).resolves.toEqual({ status: "drained" });

      await q.enqueue([op("tuid-u2")]).settled;
      await q.drain();
      expect(calls).toBe(6);
      await vi.advanceTimersByTimeAsync(249);
      expect(calls).toBe(6);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(7);
      await expect(q.drain()).resolves.toEqual({ status: "drained" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("fallback lane ordering against durable batches", () => {
  // --- An enqueue that cannot persist locally joins an ordered
  // in-memory lane instead of being POSTed directly from enqueue(). ---

  test("an unpersistable enqueue is retained offline and delivered on reconnect",
  async () => {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = laneOnlyReplica();
    const desyncs: unknown[] = [];
    const q = createOpQueue(replica);
    q.onDesync((e) => desyncs.push(e.error));
    q.setOnline(false);

    const ticket = q.enqueue([op("tuid-u1")]);
    await expect(ticket.settled).resolves.toMatchObject({ status: "failed" });
    await q.settled();
    // offline: no direct post, and the op is retained rather than dropped
    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "offline", pending: 1,
    });
    expect(bodies).toEqual([]);
    expect(desyncs).toEqual([]);

    q.setOnline(true);
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect((bodies[0].body as { ops: unknown[] }).ops).toEqual([op("tuid-u1")]);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("a retained op stays behind the durable batches that preceded it",
  async () => {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const q = createOpQueue(replica);
    q.setOnline(false);

    q.enqueue([op("tuid-first")]);          // durable row batch-1
    await q.settled();
    replica.enqueue = async () => { throw new Error(CANTOPEN); };
    const second = q.enqueue([op("tuid-second")]); // retained in memory
    await q.settled();
    // settle the offline drain before reconnecting: drain() hands a caller any
    // run already in flight, so a shared blocked run would mask the reconnect
    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "offline", pending: 2,
    });

    q.setOnline(true);
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies.map((b) => (b.body as { ops: unknown[] }).ops))
      .toEqual([[op("tuid-first")], [op("tuid-second")]]);
    await expect(second.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("a durable batch persisted after a retained op cannot overtake it",
  async () => {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    replica.enqueue = async () => { throw new Error(CANTOPEN); };
    const q = createOpQueue(replica);
    q.setOnline(false);

    const retained = q.enqueue([op("tuid-older")]);
    await q.settled();
    replica.enqueue = durableEnqueue;      // local storage recovers
    q.enqueue([op("tuid-newer")]);
    await q.settled();
    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "offline", pending: 2,
    });

    q.setOnline(true);
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies.map((b) => (b.body as { ops: unknown[] }).ops))
      .toEqual([[op("tuid-older")], [op("tuid-newer")]]);
    await expect(retained.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("a retained op queued behind one durable batch keeps its place between them",
  async () => {
    // The three-way interleave: the durable row's `follows` mark records the
    // lane boundary at its enqueue, so it waits behind retained-1 only, and
    // retained-2, appended after that boundary, waits behind it.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    const failEnqueue = async (): Promise<never> => {
      throw new Error(CANTOPEN);
    };
    const q = createOpQueue(replica);
    q.setOnline(false);

    replica.enqueue = failEnqueue;
    const first = q.enqueue([op("tuid-retained-1")]);
    await q.settled();
    replica.enqueue = durableEnqueue;
    q.enqueue([op("tuid-durable")]);
    await q.settled();
    replica.enqueue = failEnqueue;
    const second = q.enqueue([op("tuid-retained-2")]);
    await q.settled();
    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "offline", pending: 3,
    });

    q.setOnline(true);
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies.map((b) => (b.body as { ops: unknown[] }).ops))
      .toEqual([[op("tuid-retained-1")], [op("tuid-durable")], [op("tuid-retained-2")]]);
    await expect(first.delivered).resolves.toEqual({ status: "delivered" });
    await expect(second.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("a poisoned durable batch stops standing ahead of a retained op",
  async () => {
    // A 4xx poisons the durable row and the recovery coordinator deletes it
    // outside the queue, so no deleteBatch ever arrives for it. The retained
    // op must still go out before a batch enqueued *after* it once the repair
    // resumes: that batch's `follows` mark keeps it behind the lane entry.
    const { bodies } = fetchSeq([
      () => jsonResponse({ detail: "bad op" }, 400),
      () => jsonResponse({ ok: true }),
    ]);
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    const q = createOpQueue(replica);
    q.setOnline(false);

    q.enqueue([op("tuid-rejected")]);              // durable row, drains first
    await q.settled();
    replica.enqueue = async () => { throw new Error(CANTOPEN); };
    const retained = q.enqueue([op("tuid-retained")]);
    await q.settled();
    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "offline", pending: 2,
    });

    q.setOnline(true);
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "recovering",
    });

    // the repair deletes the poisoned row, and newer work is enqueued before
    // delivery resumes
    replica.rows.length = 0;
    replica.enqueue = durableEnqueue;
    q.enqueue([op("tuid-newer")]);
    await q.settled();
    q.resume("poison");

    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies.map((b) => (b.body as { ops: unknown[] }).ops)).toEqual([
      [op("tuid-rejected")], [op("tuid-retained")], [op("tuid-newer")],
    ]);
    await expect(retained.delivered).resolves.toEqual({ status: "delivered" });
  });

  // --- Ordering is decided by batch identity (`follows`), never by
  // a count of durable batches ahead of a lane entry. A count can be wrong —
  // stale, over-counted, or simply orphaned when the row it was counting
  // vanishes outside the normal successful-delete path — and once wrong it let
  // a durable batch persisted after a lane entry overtake it. ---

  test("a durable batch delivered but never deleted, then dropped out "
    + "of band, cannot overtake the lane entry it stood ahead of",
  async () => {
    // Traced cause: X's POST succeeds but its deleteBatch throws
    // (a worker hiccup), so X's row survives in pending_ops — until something
    // OUTSIDE this drain drops it anyway (a reset re-snapshotting past it,
    // exactly as "a rebase-flushed durable queue..." above simulates for a
    // durable batch with no lane entry behind it at all). The lane entry X
    // stood ahead of must still go out before any durable batch persisted
    // after it, even though X's own row never gets the ordinary
    // successful-delete a count-based rule needed to release it.
    const { bodies } = fetchSeq([
      () => jsonResponse({ ok: true }),
      () => jsonResponse({ ok: true }),
      () => jsonResponse({ ok: true }),
    ]);
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    const realDelete = replica.deleteBatch.bind(replica);
    let deleteCalls = 0;
    replica.deleteBatch = async (id, ackedSeq) => {
      deleteCalls += 1;
      if (deleteCalls === 1) throw new Error("worker vanished mid-delete");
      return realDelete(id, ackedSeq);
    };
    const q = createOpQueue(replica);
    q.setOnline(false);

    q.enqueue([op("tuid-x-durable")]);                 // row X, durable
    await q.settled();
    replica.enqueue = async () => { throw new Error(CANTOPEN); };
    const create = q.enqueue([op("tuid-create")]);     // lane-held, X ahead of it
    await q.settled();
    replica.enqueue = durableEnqueue;
    const move = q.enqueue([op("tuid-move")]);         // durable, persisted after `create`
    await q.settled();

    q.setOnline(true);
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "retryable",
    });
    expect(deleteCalls).toBe(1);

    // X's row is dropped out of band (e.g. a reset), never going through a
    // successful deleteBatch that would have released the lane the old way.
    const xId = replica.rows.find((r) => r.batch_id === replica.enqueued[0])!.id;
    replica.rows.splice(replica.rows.findIndex((r) => r.id === xId), 1);

    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies.map((b) => (b.body as { ops: unknown[] }).ops)).toEqual([
      [op("tuid-x-durable")], [op("tuid-create")], [op("tuid-move")],
    ]);
    await expect(create.delivered).resolves.toEqual({ status: "delivered" });
    await expect(move.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("an unmarked durable row (a previous session's) still posts before a lane entry appended after it",
  async () => {
    // Rule 1's default: only a durable batch THIS queue persisted while the
    // lane was non-empty gets a `follows` mark. A row that was already durable
    // before this queue existed — a previous session's, or the offline shim's
    // create_page — carries no mark at all, and laneHeadPrecedes treats that
    // as "ahead of the lane" unconditionally, regardless of when the lane
    // entry itself was appended.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    replica.rows.push({
      id: pendingRowIdOf(1), batch_id: bid("prev-session"), ops: [op("tuid-prev")], poisoned: false,
    });
    replica.enqueued.push(bid("prev-session"));
    const q = createOpQueue(replica);
    q.setOnline(false);
    replica.enqueue = async () => { throw new Error(CANTOPEN); };
    const held = q.enqueue([op("tuid-held")]);
    await q.settled();
    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "offline", pending: 2,
    });

    q.setOnline(true);
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies.map((b) => (b.body as { ops: unknown[] }).ops))
      .toEqual([[op("tuid-prev")], [op("tuid-held")]]);
    await expect(held.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("a transient nextBatch failure does not lose a lane entry; the retry delivers it",
  async () => {
    // The lane now needs a nextBatch() read before it can go out (accepted by
    // the design: batch identity can only be compared once the durable queue
    // has been asked), so a transient RPC failure there must delay delivery
    // through the normal backoff rather than lose the entry.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = laneOnlyReplica();
    const realNextBatch = replica.nextBatch.bind(replica);
    let nextBatchCalls = 0;
    replica.nextBatch = async () => {
      nextBatchCalls += 1;
      if (nextBatchCalls === 1) throw new Error("worker RPC timeout");
      return realNextBatch();
    };
    const q = createOpQueue(replica);
    const ticket = q.enqueue([op("tuid-u1")]);
    await q.settled();

    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "retryable",
    });
    expect(bodies).toEqual([]);

    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies).toHaveLength(1);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });

  /** A lane entry whose drain waits in nextBatch() until `die` ends the
   * worker. */
  async function drainWaitingOnTheWorker() {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const asked = deferred<void>();
    let die!: () => void;
    const q = createOpQueue(laneOnlyReplica({
      nextBatch: () => new Promise((_, reject) => {
        die = () => reject(
          new RpcLifecycleError("worker-error", "replica worker failed"));
        asked.resolve();
      }),
    }));
    const ticket = q.enqueue([op("tuid-held")]);
    await q.settled();
    const draining = q.drain();
    await asked.promise;
    return { q, bodies, ticket, draining, die };
  }

  test.each(["recovery", "poison"] as const)(
    "a worker that dies under a drain's read posts no lane entry past %s",
    async (owner) => {
      const { q, bodies, ticket, draining, die } =
        await drainWaitingOnTheWorker();
      q.pause(owner);
      die();

      await expect(draining).resolves.toMatchObject({
        status: "blocked", reason: "recovering", pending: 1,
      });
      expect(bodies).toEqual([]);

      q.resume(owner);
      await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
      expect(bodies).toHaveLength(1);
    });

  test("a worker that dies under a drain's read posts no lane entry offline",
  async () => {
    const { q, bodies, ticket, draining, die } =
      await drainWaitingOnTheWorker();
    q.setOnline(false);
    die();

    await expect(draining).resolves.toMatchObject({
      status: "blocked", reason: "offline", pending: 1,
    });
    expect(bodies).toEqual([]);

    q.setOnline(true);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });
});

const LEASED_CID = clientIdOf("c-leased");

/** A queue posting through a recording `post`, with one lane entry and a
 * durable row behind it: the row is what a recovery lease hands out. */
async function laneThenDurable(answer: (body: OpBatch) => OpsAck =
  () => ({ ok: true, ts: 1, applied: 1, seq: seqOf(7) })) {
  const bodies: OpBatch[] = [];
  const post = vi.fn(async (body: OpBatch) => {
    bodies.push(body);
    return answer(body);
  });
  const replica = memReplica();
  const durableEnqueue = replica.enqueue.bind(replica);
  const q = createOpQueue(replica, { post, clientId: LEASED_CID });
  q.setOnline(false);
  replica.enqueue = async () => { throw new Error(CANTOPEN); };
  const lane = q.enqueue([op("tuid-lane")]);
  await q.settled();
  replica.enqueue = durableEnqueue;
  const durable = q.enqueue([op("tuid-leased")]);
  await q.settled();
  return { q, replica, bodies, post, lane, durable, leased: replica.rows[0] };
}

describe("deliverLeased", () => {
  const CID = LEASED_CID;
  const SKIP = {
    index: 0, op: "update_text", uid: uidOf("tuid-u1"),
    reason: "block_not_found", note_page: null,
  } satisfies SkippedOp;

  test("deliverLeased delivers the lane entries the batch follows, then posts " +
       "the batch, and returns its reading", async () => {
    const { q, bodies, lane, leased } = await laneThenDurable();
    const first = await q.deliverLeased({ ...leased, seen_seq: seqOf(4) },
                                        () => undefined);
    const second = await q.deliverLeased(leased, () => undefined);
    expect(bodies).toEqual([
      { client_id: CID, batch_id: bodies[0].batch_id, ops: [op("tuid-lane")] },
      { client_id: CID, batch_id: leased.batch_id, ops: [op("tuid-leased")],
        seen_seq: 4 },
      { client_id: CID, batch_id: leased.batch_id, ops: [op("tuid-leased")] },
    ]);
    expect("seen_seq" in bodies[2]).toBe(false);
    expect(first).toEqual({ seq: 7, skipped: [] });
    expect(second).toEqual({ seq: 7, skipped: [] });
    await expect(lane.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("deliverLeased's ack naming a skipped op reaches onSkipped once", async () => {
    const { q, leased } = await laneThenDurable((body) => ({
      ok: true, ts: 1, applied: 1,
      skipped: JSON.stringify(body.ops) === JSON.stringify([op("tuid-leased")])
        ? [SKIP] : [],
    }));
    const skips: void[] = [];
    q.onSkipped(() => skips.push(undefined));
    const reading = await q.deliverLeased(leased, () => undefined);
    expect(reading.skipped).toEqual([SKIP]);
    expect(skips).toHaveLength(1);
  });

  test("deliverLeased throws once disposed and posts nothing", async () => {
    const { q, bodies, leased } = await laneThenDurable();
    q.dispose();
    await expect(q.deliverLeased(leased, () => undefined))
      .rejects.toThrow("disposed");
    expect(bodies).toEqual([]);
  });

  test("a queue disposed while deliverLeased delivers the lane ahead posts no " +
       "leased batch", async () => {
    const { q, bodies, leased } = await laneThenDurable();
    // The lane entry's POST is in flight when the queue goes.
    const delivering = q.deliverLeased(leased, () => undefined);
    q.dispose();
    await expect(delivering).rejects.toThrow("disposed");
    expect(bodies.map((b) => b.ops)).toEqual([[op("tuid-lane")]]);
  });

  test("deliverLeased leaves the batch's ticket and lane mark to the commit",
  async () => {
    const { q, replica, durable, leased } = await laneThenDurable();
    await q.deliverLeased(leased, () => undefined);
    const outcome = await Promise.race([
      durable.delivered.then(() => "settled"), Promise.resolve("pending"),
    ]);
    expect(outcome).toBe("pending");
    expect(replica.rows.map((r) => r.batch_id)).toEqual([leased.batch_id]);
  });

  test("deliverLeased posts while the lane claim holds, and the claim and " +
       "the row's ticket stay as they were", async () => {
    const { q, replica, bodies, durable, leased } = await laneThenDurable(
      (body) => {
        if (JSON.stringify(body.ops) === JSON.stringify([op("tuid-lane")])) {
          throw new ApiError(400, "/api/ops", "bad op");
        }
        return { ok: true, ts: 1, applied: 1, seq: seqOf(7) };
      });
    q.setOnline(true);
    await q.drain();
    expect(q.holds("lane")).toBe(true);
    expect(bodies.map((b) => b.ops)).toEqual([[op("tuid-lane")]]);

    const reading = await q.deliverLeased(leased, () => undefined);

    expect(reading).toEqual({ seq: 7, skipped: [] });
    expect(bodies.map((b) => b.ops))
      .toEqual([[op("tuid-lane")], [op("tuid-leased")]]);
    expect(q.holds("lane")).toBe(true);
    const outcome = await Promise.race([
      durable.delivered.then(() => "settled"), Promise.resolve("pending"),
    ]);
    expect(outcome).toBe("pending");

    // the recovery's commit deletes the row; the drain then finds it gone
    replica.rows.length = 0;
    q.resume("lane");
    await q.drain();
    await expect(durable.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("settleCommitted with a batch whose stored ack skipped an op emits " +
       "onSkipped once", () => {
    const q = createOpQueue(memReplica(), { post: vi.fn() });
    const skips: void[] = [];
    q.onSkipped(() => skips.push(undefined));
    q.settleCommitted([
      { batch_id: bid("b-1"), skipped: [SKIP] },
      { batch_id: bid("b-2"), skipped: [SKIP] },
    ]);
    q.settleCommitted([{ batch_id: bid("b-3"), skipped: [] }]);
    expect(skips).toHaveLength(1);
    q.dispose();
  });
});

/** An offline queue holding a durable row, two lane entries, and the durable
 * row behind them that a recovery leases. The first row's POST waits for
 * `refuseFirst`, the first lane entry's for `answerLane`; `posts` has each
 * POST's batch as it goes out. */
async function twoLanesAhead() {
  const posts: string[] = [];
  const refusal = deferred<void>();
  const laneAnswer = deferred<void>();
  let name = "";
  const replica = memReplica();
  const durableEnqueue = replica.enqueue.bind(replica);
  const q = createOpQueue(replica, {
    clientId: LEASED_CID,
    newBatchId: () => bid(name),
    poisonStore: { read: () => [], write: () => undefined },
    post: async (body) => {
      posts.push(body.batch_id);
      if (body.batch_id === bid("first")) {
        await refusal.promise;
        throw new ApiError(400, "/api/ops", "bad op");
      }
      if (body.batch_id === bid("lane1")) await laneAnswer.promise;
      return { ok: true, ts: 1, applied: 1, seq: seqOf(7) };
    },
  });
  q.setOnline(false);
  const send = async (batch: string, stores: boolean) => {
    name = batch;
    replica.enqueue = stores ? durableEnqueue
      : async () => { throw new Error(CANTOPEN); };
    const ticket = q.enqueue([op(`tuid-${batch}`)]);
    await q.settled();
    return ticket;
  };
  await send("first", true);
  const lane1 = await send("lane1", false);
  const lane2 = await send("lane2", false);
  const batch = await send("leased", true);
  return {
    q, replica, posts, lane1, lane2, batch, leased: replica.rows[1],
    refuseFirst: () => { refusal.resolve(); },
    answerLane: () => { laneAnswer.resolve(); },
  };
}

describe("deliverLeased's lane ahead", () => {
  test("deliverLeased checks beforePost before each POST: every lane entry's, " +
       "then the batch's own", async () => {
    const { q, posts, leased, answerLane } = await twoLanesAhead();
    answerLane();
    const claimed = new Error("poison claimed recovery");
    const checks: string[][] = [];
    const beforePost = (): void => {
      checks.push([...posts]);
      if (posts.length === 2) throw claimed;
    };

    await expect(q.deliverLeased(leased, beforePost)).rejects.toBe(claimed);

    expect(checks).toEqual([[], ["lane1"], ["lane1", "lane2"]]);
    // the last check threw, so the batch itself is not posted
    expect(posts).toEqual(["lane1", "lane2"]);
  });

  test("an earlier batch refused while the first lane entry is out holds back " +
       "the second, which goes out later and before the batch", async () => {
    const t = await twoLanesAhead();
    const { q, posts } = t;
    q.setOnline(true);
    await vi.waitFor(() => expect(posts).toEqual(["first"]));
    // A reset drops the row while its POST is out, so no lease holds it.
    t.replica.rows.shift();
    q.settleDiscarded([{ batch_id: bid("first") }]);
    q.pause("recovery");
    const preempted = new Error("poison preempted the flush");
    const flushing = q.deliverLeased(t.leased, () => {
      if (q.holds("poison")) throw preempted;
    });
    expect(posts).toEqual(["first", "lane1"]);

    t.refuseFirst();
    await vi.waitFor(() => expect(q.holds("poison")).toBe(true));
    t.answerLane();

    await expect(flushing).rejects.toBe(preempted);
    expect(posts).toEqual(["first", "lane1"]);
    await expect(t.lane1.delivered).resolves.toEqual({ status: "delivered" });

    q.resume("recovery");
    q.resume("poison");
    await expect(t.batch.delivered).resolves.toEqual({ status: "delivered" });
    await expect(t.lane2.delivered).resolves.toEqual({ status: "delivered" });
    expect(posts).toEqual(["first", "lane1", "lane2", "leased"]);
    q.dispose();
  });

  test("a flush whose beforePost does not ask goes on through a poison claim",
  async () => {
    const { q, posts, leased, answerLane } = await twoLanesAhead();
    const flushing = q.deliverLeased(leased, () => undefined);
    q.pause("poison");
    answerLane();
    await expect(flushing).resolves.toEqual({ seq: 7, skipped: [] });
    expect(posts).toEqual(["lane1", "lane2", "leased"]);
    q.dispose();
  });

  test("deliverLeased posts exactly the lane entries a batch follows, in order, " +
       "then the batch", async () => {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    const failEnqueue = async (): Promise<never> => { throw new Error(CANTOPEN); };
    const q = createOpQueue(replica);
    q.setOnline(false);

    replica.enqueue = failEnqueue;
    const first = q.enqueue([op("tuid-first")]);   // lane entry, seq 0
    await q.settled();
    const second = q.enqueue([op("tuid-second")]); // lane entry, seq 1
    await q.settled();
    replica.enqueue = durableEnqueue;
    q.enqueue([op("tuid-leased")]);                // durable, follows both lane entries
    await q.settled();
    const leasedId = replica.enqueued[0];

    await q.deliverLeased(replica.rows[0], () => undefined);

    expect(bodies.map((b) => (b.body as { ops: unknown[] }).ops))
      .toEqual([[op("tuid-first")], [op("tuid-second")], [op("tuid-leased")]]);
    await expect(first.delivered).resolves.toEqual({ status: "delivered" });
    await expect(second.delivered).resolves.toEqual({ status: "delivered" });
    // The leased row itself stays: the recovery commit deletes it.
    expect(replica.rows.map((r) => r.batch_id)).toEqual([leasedId]);
  });

  test("deliverLeased throws and keeps the lane entry when its POST fails",
  async () => {
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    const q = createOpQueue(replica);
    const unsent: number[] = [];
    q.onUnsentInMemory((n) => unsent.push(n));
    q.setOnline(false);

    replica.enqueue = async () => { throw new Error(CANTOPEN); };
    const entry = q.enqueue([op("tuid-held")]);
    await q.settled();
    replica.enqueue = durableEnqueue;
    q.enqueue([op("tuid-leased")]);
    await q.settled();
    expect(unsent.at(-1)).toBe(1);

    const { bodies } = fetchSeq([() => { throw new Error("network down"); }]);
    await expect(q.deliverLeased(replica.rows[0], () => undefined))
      .rejects.toThrow("network down");
    expect(bodies.map((b) => (b.body as { ops: unknown[] }).ops))
      .toEqual([[op("tuid-held")]]);
    expect(unsent.at(-1)).toBe(1); // still retained, not dropped
    await expect(Promise.race([entry.delivered.then(() => "settled"),
                               Promise.resolve("pending")]))
      .resolves.toBe("pending");
  });

  test("a lane entry ahead that the server rejects is discarded, pauses " +
       "lane and desyncs, and the leased batch still posts", async () => {
    const { q, bodies, lane, leased } = await laneThenDurable((body) => {
      if (JSON.stringify(body.ops) === JSON.stringify([op("tuid-lane")])) {
        throw new ApiError(400, "/api/ops", "bad op");
      }
      return { ok: true, ts: 1, applied: 1, seq: seqOf(7) };
    });
    const desyncs: Desync[] = [];
    q.onDesync((d) => desyncs.push(d));
    const unsent: number[] = [];
    q.onUnsentInMemory((n) => unsent.push(n));

    await expect(q.deliverLeased(leased, () => undefined))
      .resolves.toEqual({ seq: 7, skipped: [] });

    expect(bodies.map((b) => b.ops))
      .toEqual([[op("tuid-lane")], [op("tuid-leased")]]);
    await expect(lane.delivered).resolves.toMatchObject({ status: "failed" });
    expect(q.holds("lane")).toBe(true);
    expect(desyncs).toHaveLength(1);
    expect(desyncs[0].lane).toBe(true);
    expect((desyncs[0].error as ApiError).status).toBe(400);
    expect(unsent.at(-1)).toBe(0);
  });

  test("two leased deliveries racing a lane head the server rejects both " +
       "finish, and the next lane entry still goes out", async () => {
    const post = vi.fn(async (body: OpBatch): Promise<OpsAck> => {
      if (JSON.stringify(body.ops) === JSON.stringify([op("tuid-a")])) {
        throw new ApiError(400, "/api/ops", "bad op");
      }
      return { ok: true, ts: 1, applied: 1, seq: seqOf(7) };
    });
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    const q = createOpQueue(replica, { post, clientId: LEASED_CID });
    q.setOnline(false);
    replica.enqueue = async () => { throw new Error(CANTOPEN); };
    const a = q.enqueue([op("tuid-a")]);
    await q.settled();
    const b = q.enqueue([op("tuid-b")]);
    await q.settled();
    replica.enqueue = durableEnqueue;
    q.enqueue([op("tuid-durable")]); // follows both a and b
    await q.settled();
    const leased = replica.rows[0];

    await Promise.all([q.deliverLeased(leased, () => undefined),
                       q.deliverLeased(leased, () => undefined)]);

    await expect(a.delivered).resolves.toMatchObject({ status: "failed" });
    await expect(b.delivered).resolves.toEqual({ status: "delivered" });
    expect(q.holds("lane")).toBe(true);
  });

  test("deliverLeased throws once the queue is disposed", async () => {
    const q = createOpQueue(memReplica());
    q.dispose();
    await expect(q.deliverLeased({
      id: pendingRowIdOf(1), batch_id: bid("whatever"), ops: [], poisoned: false,
    }, () => undefined)).rejects.toThrow("disposed");
  });

  test("two concurrent deliverLeased calls racing the same head shift it once and do not lose the next entry",
  async () => {
    // What a drain and a concurrent recovery flush (replicaSync.flushBatches)
    // each attempting to deliver the same lane head looks like: a duplicate
    // POST for that head is a harmless server replay, but a double shift must
    // not drop the entry behind it.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    const failEnqueue = async (): Promise<never> => { throw new Error(CANTOPEN); };
    const q = createOpQueue(replica);
    q.setOnline(false);

    replica.enqueue = failEnqueue;
    const a = q.enqueue([op("tuid-a")]);
    await q.settled();
    const b = q.enqueue([op("tuid-b")]);
    await q.settled();
    replica.enqueue = durableEnqueue;
    q.enqueue([op("tuid-durable")]); // follows both a and b
    await q.settled();
    const durableId = replica.enqueued[0];

    const leased = replica.rows.find((r) => r.batch_id === durableId)!;
    const first = q.deliverLeased(leased, () => undefined);
    const second = q.deliverLeased(leased, () => undefined);
    await Promise.all([first, second]);

    expect(bodies.filter((body) =>
      JSON.stringify((body.body as { ops: unknown[] }).ops) ===
        JSON.stringify([op("tuid-a")])).length).toBe(2); // the racing duplicate
    expect(bodies.some((body) =>
      JSON.stringify((body.body as { ops: unknown[] }).ops) ===
        JSON.stringify([op("tuid-b")]))).toBe(true);
    // each call posts the leased batch once, a replay the server dedupes
    expect(bodies.filter((body) =>
      JSON.stringify((body.body as { ops: unknown[] }).ops) ===
        JSON.stringify([op("tuid-durable")])).length).toBe(2);
    await expect(a.delivered).resolves.toEqual({ status: "delivered" });
    await expect(b.delivered).resolves.toEqual({ status: "delivered" });
    // the lane is fully empty: only the untouched durable row remains pending.
    await expect(q.refreshPending()).resolves.toBe(1);
  });

  test("deliverLeased calls onSkipped once when the lane entry's ack names a skipped op",
  async () => {
    fetchSeq([() => jsonResponse({
      ok: true, ts: 1, applied: 1,
      skipped: [{ index: 0, op: "update_text", uid: uidOf("tuid-u1"),
                  reason: "block_not_found", note_page: canonicalTitleOf("2026-09-29") }],
    } satisfies OpsAck), () => jsonResponse(
      { ok: true, ts: 1, applied: 1, skipped: [] } satisfies OpsAck)]);
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    const failEnqueue = async (): Promise<never> => { throw new Error(CANTOPEN); };
    const skips: void[] = [];
    const q = createOpQueue(replica);
    q.onSkipped(() => skips.push(undefined));
    q.setOnline(false);

    replica.enqueue = failEnqueue;
    const lane = q.enqueue([op("tuid-lane")]);
    await q.settled();
    replica.enqueue = durableEnqueue;
    q.enqueue([op("tuid-durable")]); // follows the lane entry
    await q.settled();
    await q.deliverLeased(replica.rows[0], () => undefined);

    expect(skips).toHaveLength(1);
    await expect(lane.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("deliverLeased does not call onSkipped for a clean ack", async () => {
    fetchSeq([() => jsonResponse(
      { ok: true, ts: 1, applied: 1, skipped: [] } satisfies OpsAck)]);
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    const failEnqueue = async (): Promise<never> => { throw new Error(CANTOPEN); };
    const skips: void[] = [];
    const q = createOpQueue(replica);
    q.onSkipped(() => skips.push(undefined));
    q.setOnline(false);

    replica.enqueue = failEnqueue;
    q.enqueue([op("tuid-lane")]);
    await q.settled();
    replica.enqueue = durableEnqueue;
    q.enqueue([op("tuid-durable")]);
    await q.settled();

    await q.deliverLeased(replica.rows[0], () => undefined);

    expect(skips).toEqual([]);
  });
});

describe("deliverLeased's rejection", () => {
  /** An offline queue holding one durable row, whose POST fails with
   * `postError` and whose marks go through `markPoisoned`. */
  async function leasedRow(postError: () => Error,
                           markPoisoned: Replica["markPoisoned"]) {
    const post = vi.fn(async (): Promise<OpsAck> => { throw postError(); });
    const replica = memReplica({ markPoisoned });
    const q = createOpQueue(replica, { post, clientId: clientIdOf("c-rej") });
    q.setOnline(false);
    const durable = q.enqueue([op("tuid-bad")]);
    await q.settled();
    return { q, replica, durable, row: replica.rows[0] };
  }

  const pendingOrSettled = (delivered: Promise<unknown>) => Promise.race([
    delivered.then(() => "settled"), Promise.resolve("pending"),
  ]);

  test("a leased batch the server rejects claims poison, keeps its mark " +
       "intent, fails its ticket and throws, without awaiting the mark",
  async () => {
    const markGate = deferred<void>();
    const markStarted = deferred<void>();
    const { q, replica, durable, row } = await leasedRow(
      () => new ApiError(400, "/api/ops", "bad op"),
      async (id) => {
        markStarted.resolve();
        await markGate.promise;
        replica.rows.find((r) => r.id === id)!.poisoned = true;
        return { pending: 0, matched: true };
      });
    const poisoned: PoisonEvent[] = [];
    q.onPoison((event) => poisoned.push(event));

    await expect(q.deliverLeased(row, () => undefined))
      .rejects.toMatchObject({ status: 400 });

    expect(q.holds("poison")).toBe(true);
    expect(q.poisonMarkIntents().map((e) => e.batch_id))
      .toEqual([row.batch_id]);
    await expect(durable.delivered).resolves
      .toMatchObject({ status: "failed" });
    await markStarted.promise;
    expect(poisoned).toEqual([]);

    markGate.resolve();
    await vi.waitFor(() => expect(poisoned).toHaveLength(1));
    expect(poisoned[0].batch_id).toBe(row.batch_id);
    expect(q.holds("poison")).toBe(true);
    q.dispose();
  });

  test("a leased batch's mark that fails is reported through " +
       "onPoisonMarkFailed, not thrown", async () => {
    // The first mark fails at once; the second waits on `secondGate` and
    // fails after the queue is disposed, as a replica torn down with it does.
    const secondGate = deferred<void>();
    const secondStarted = deferred<void>();
    let marks = 0;
    const { q, row } = await leasedRow(
      () => new ApiError(400, "/api/ops", "bad op"),
      async () => {
        marks += 1;
        if (marks === 1) throw new Error("SQLITE_BUSY");
        secondStarted.resolve();
        await secondGate.promise;
        throw new Error("replica disposed");
      });
    const markFailed: string[] = [];
    q.onPoisonMarkFailed(({ error }) => markFailed.push(String(error)));

    await expect(q.deliverLeased(row, () => undefined))
      .rejects.toMatchObject({ status: 400 });
    await vi.waitFor(() =>
      expect(markFailed).toEqual(["Error: SQLITE_BUSY"]));
    expect(q.holds("poison")).toBe(true);

    await expect(q.deliverLeased(row, () => undefined))
      .rejects.toMatchObject({ status: 400 });
    await secondStarted.promise;
    q.dispose();
    secondGate.resolve();
    await vi.waitFor(() => expect(markFailed).toEqual(
      ["Error: SQLITE_BUSY", "Error: replica disposed"]));
    await new Promise((done) => setTimeout(done, 0));
    expect(q.holds("poison")).toBe(true);
  });

  test("a mark that finishes while a later rejection's mark fails keeps " +
       "the later intent for Retry", async () => {
    const earlier: PoisonEvent = {
      id: pendingRowIdOf(99), batch_id: bid("batch-earlier"),
      ops: [op("tuid-earlier")], status: 400, message: "earlier rejected",
    };
    localStorage.setItem("pkm.poison-mark-intents.v1", JSON.stringify({
      version: 1, intents: [earlier],
    }));
    const earlierGate = deferred<void>();
    const earlierStarted = deferred<void>();
    let laterMarks = 0;
    const { q, replica, row } = await leasedRow(
      () => new ApiError(400, "/api/ops", "bad op"),
      async (id) => {
        if (id === earlier.id) {
          earlierStarted.resolve();
          await earlierGate.promise;
          return { pending: 1, matched: true };
        }
        laterMarks += 1;
        if (laterMarks === 1) throw new Error("SQLITE_BUSY");
        replica.rows.find((r) => r.id === id)!.poisoned = true;
        return { pending: 0, matched: true };
      });
    const markFailed: PoisonEvent[] = [];
    q.onPoisonMarkFailed(({ event }) => markFailed.push(event));

    const earlierMark = q.retryPoisonMarks();
    await earlierStarted.promise;
    await expect(q.deliverLeased(row, () => undefined))
      .rejects.toMatchObject({ status: 400 });
    await vi.waitFor(() => expect(markFailed.map((e) => e.batch_id))
      .toEqual([row.batch_id]));

    earlierGate.resolve();
    await expect(earlierMark).resolves.toEqual([earlier]);

    expect(q.poisonMarkIntents().map((e) => e.batch_id))
      .toEqual([row.batch_id]);
    expect(parseStoredIntents(
      localStorage.getItem("pkm.poison-mark-intents.v1"),
    ).map((e) => e.batch_id)).toEqual([row.batch_id]);
    await expect(q.retryPoisonMarks()).resolves.toEqual([
      expect.objectContaining({ batch_id: row.batch_id }),
    ]);
    expect(q.poisonMarkIntents()).toEqual([]);
    q.dispose();
  });

  test("a leased batch's 503 claims nothing and keeps its ticket pending",
  async () => {
    const { q, durable, row } = await leasedRow(
      () => new ApiError(503, "/api/ops"),
      async () => ({ pending: 0, matched: true }));

    await expect(q.deliverLeased(row, () => undefined))
      .rejects.toMatchObject({ status: 503 });

    expect(q.holds("poison")).toBe(false);
    expect(q.poisonMarkIntents()).toEqual([]);
    await expect(pendingOrSettled(durable.delivered)).resolves.toBe("pending");
    q.dispose();
  });
});

describe("out-of-band flushes", () => {
  test("a successful out-of-band flush settles an orphaned durable ticket",
  async () => {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = memReplica();
    const q = createOpQueue(replica);
    q.setOnline(false);

    const flushed = q.enqueue([op("tuid-flushed")]);
    const remaining = q.enqueue([op("tuid-remaining")]);
    await q.settled();
    replica.rows.splice(0, 1); // a successfully POSTed recovery/reset flush

    let flushedOutcome: unknown;
    void flushed.delivered.then((outcome) => { flushedOutcome = outcome; });
    q.setOnline(true);
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    await expect(remaining.delivered).resolves.toEqual({ status: "delivered" });
    await Promise.resolve();

    expect(bodies.map((entry) => (entry.body as { ops: unknown[] }).ops))
      .toEqual([[op("tuid-remaining")]]);
    expect(flushedOutcome).toEqual({ status: "delivered" });
  });

  test("a rebase-flushed durable queue leaves no phantom ahead of a later retained op",
  async () => {
    // A rebase flushes the durable queue behind the queue's back, so the
    // batches counted ahead of a retained entry simply vanish. Observing an
    // empty durable queue clears those counts — including the running count of
    // batches persisted since the last entry, or the *next* entry appended
    // would inherit a phantom and let a newer durable batch overtake it.
    const { bodies } = fetchSeq([
      () => jsonResponse({ detail: "busy" }, 503),
      () => jsonResponse({ ok: true }),
    ]);
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    const failEnqueue = async (): Promise<never> => {
      throw new Error(CANTOPEN);
    };
    const q = createOpQueue(replica);
    q.setOnline(false);

    q.enqueue([op("tuid-durable-1")]);
    await q.settled();
    replica.enqueue = failEnqueue;
    const first = q.enqueue([op("tuid-retained-1")]);  // one durable batch ahead
    await q.settled();
    replica.enqueue = durableEnqueue;
    q.enqueue([op("tuid-durable-2")]);                 // counted behind retained-1
    await q.settled();
    replica.rows.length = 0;                      // the rebase flush

    // the drain observes the empty durable queue, then fails to deliver the
    // retained entry, so the lane is still occupied afterwards
    q.setOnline(true);
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "retryable", pending: 1,
    });
    q.setOnline(false);                           // no kicks while we set up

    replica.enqueue = failEnqueue;
    const second = q.enqueue([op("tuid-retained-2")]);
    await q.settled();
    replica.enqueue = durableEnqueue;
    q.enqueue([op("tuid-durable-3")]);                 // newer than retained-2
    await q.settled();
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "offline", pending: 3,
    });

    q.setOnline(true);
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies.map((b) => (b.body as { ops: unknown[] }).ops)).toEqual([
      [op("tuid-retained-1")],   // the 503
      [op("tuid-retained-1")],
      [op("tuid-retained-2")],
      [op("tuid-durable-3")],
    ]);
    await expect(first.delivered).resolves.toEqual({ status: "delivered" });
    await expect(second.delivered).resolves.toEqual({ status: "delivered" });
  });
});

describe("fallback lane delivery outcomes", () => {
  test("a 5xx keeps the retained op under the same batch id and the backoff retry delivers it",
  async () => {
    vi.useFakeTimers();
    try {
      const { bodies } = fetchSeq([
        () => jsonResponse({ detail: "busy" }, 503),
        () => jsonResponse({ ok: true }),
      ]);
      const replica = laneOnlyReplica();
      const q = createOpQueue(replica);
      const ticket = q.enqueue([op("tuid-u1")]);
      await q.settled();

      await expect(q.drain()).resolves.toMatchObject({
        status: "blocked", reason: "retryable", pending: 1,
      });
      await vi.advanceTimersByTimeAsync(250);
      await expect(q.drain()).resolves.toEqual({ status: "drained" });
      await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
      // one id for both attempts: the server binds batch_id to sha256(ops)
      const ids = bodies.map((b) => bodyBatchId(b.body));
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe(ids[1]);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([401, 429])(
    "a %d keeps the retained lane op under the same batch id and the backoff retry delivers it",
    async (status) => {
      setUnauthorizedHandler(() => {}); // jsdom cannot navigate; see the afterEach above
      vi.useFakeTimers();
      try {
        const { bodies } = fetchSeq([
          () => jsonResponse({ detail: "nope" }, status),
          () => jsonResponse({ ok: true }),
        ]);
        const replica = laneOnlyReplica();
        const desyncs: unknown[] = [];
        const q = createOpQueue(replica);
        q.onDesync((e) => desyncs.push(e.error));
        const ticket = q.enqueue([op("tuid-u1")]);
        await q.settled();

        await expect(q.drain()).resolves.toMatchObject({
          status: "blocked", reason: "retryable", pending: 1,
        });
        expect(desyncs).toEqual([]);
        await vi.advanceTimersByTimeAsync(250);
        await expect(q.drain()).resolves.toEqual({ status: "drained" });
        await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
        const ids = bodies.map((b) => bodyBatchId(b.body));
        expect(ids).toHaveLength(2);
        expect(ids[0]).toBe(ids[1]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("a transport failure on a retained op keeps it for the next drain", async () => {
    // Not an ApiError at all (fetch itself rejects): retryable like a 5xx, and
    // the op must survive to be posted again rather than being discarded.
    let calls = 0;
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL,
                                        init?: RequestInit) => {
      calls += 1;
      bodies.push(sentBody(init));
      if (calls === 1) throw new TypeError("network down");
      return jsonResponse({ ok: true });
    }));
    const replica = laneOnlyReplica();
    const desyncs: unknown[] = [];
    const q = createOpQueue(replica);
    q.onDesync((e) => desyncs.push(e.error));
    const ticket = q.enqueue([op("tuid-u1")]);
    await q.settled();

    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "retryable", pending: 1,
    });
    expect(desyncs).toEqual([]);
    q.setOnline(false);
    q.setOnline(true); // reconnect kick, as after a real network drop
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
    expect(bodies).toHaveLength(2);
  });

  test("a 4xx discards only the rejected retained op and holds the rest behind repair",
  async () => {
    const { bodies } = fetchSeq([
      () => jsonResponse({ detail: "bad op" }, 400),
      () => jsonResponse({ ok: true }),
    ]);
    const replica = laneOnlyReplica();
    const desyncs: unknown[] = [];
    const q = createOpQueue(replica);
    q.onDesync((e) => desyncs.push(e.error));
    const bad = q.enqueue([op("tuid-bad")]);
    const good = q.enqueue([op("tuid-good")]);
    await q.settled();

    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "recovering", pending: 1,
    });
    await expect(bad.delivered).resolves.toMatchObject({ status: "failed" });
    expect(desyncs).toHaveLength(1);
    expect(bodies).toHaveLength(1); // the good op waits for the repair

    q.resume("lane");
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    await expect(good.delivered).resolves.toEqual({ status: "delivered" });
  });

  test.each([409, 422])(
    "a %d still discards only the rejected retained op (stays terminal)", async (status) => {
      const { bodies } = fetchSeq([
        () => jsonResponse({ detail: "still bad" }, status),
        () => jsonResponse({ ok: true }),
      ]);
      const replica = laneOnlyReplica();
      const desyncs: unknown[] = [];
      const q = createOpQueue(replica);
      q.onDesync((e) => desyncs.push(e.error));
      const bad = q.enqueue([op("tuid-bad")]);
      const good = q.enqueue([op("tuid-good")]);
      await q.settled();

      await expect(q.drain()).resolves.toMatchObject({
        status: "blocked", reason: "recovering", pending: 1,
      });
      await expect(bad.delivered).resolves.toMatchObject({ status: "failed" });
      expect(desyncs).toHaveLength(1);
      expect(bodies).toHaveLength(1);

      q.resume("lane");
      await expect(q.drain()).resolves.toEqual({ status: "drained" });
      await expect(good.delivered).resolves.toEqual({ status: "delivered" });
    },
  );

  test("a retained op still delivers immediately when pendingCount() misreports a backlog",
  async () => {
    // Ordering is decided by batch identity (`follows`), never by a count of
    // durable batches ahead of a lane entry, so a lying pendingCount() cannot
    // affect it: with no durable row to actually precede this entry, it still
    // goes out immediately. A count read at append time (a concurrent drain
    // already clearing the real backlog) could otherwise delay delivery and
    // sometimes never correct itself.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = laneOnlyReplica({
      pendingCount: async () => 3,   // no rows exist, but the count claims three
    });
    const q = createOpQueue(replica);
    const ticket = q.enqueue([op("tuid-u1")]);
    await q.settled();
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies).toHaveLength(1);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("going offline mid-drain holds the rest of the lane at the barrier",
  async () => {
    // Between retained entries the lane re-checks connectivity exactly like the
    // durable pump: one delivered entry must not license posting the next.
    const replica = laneOnlyReplica();
    const q = createOpQueue(replica);
    const { bodies } = fetchSeq([() => {
      q.setOnline(false); // the socket drops while the first POST is in flight
      return jsonResponse({ ok: true });
    }, () => jsonResponse({ ok: true })]);
    const first = q.enqueue([op("tuid-first")]);
    const second = q.enqueue([op("tuid-second")]);
    await q.settled();

    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "offline", pending: 1,
    });
    await expect(first.delivered).resolves.toEqual({ status: "delivered" });
    expect(bodies).toHaveLength(1);

    q.setOnline(true);
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    await expect(second.delivered).resolves.toEqual({ status: "delivered" });
  });
});

describe("dispose", () => {
  test("an enqueue that has not started when dispose lands never reaches the replica",
  async () => {
    fetchSeq([() => jsonResponse({ ok: true })]);
    const enqueue = vi.fn(async () => { throw new Error(CANTOPEN); });
    const q = createOpQueue(laneOnlyReplica({ enqueue }));
    const ticket = q.enqueue([op("tuid-u1")]);
    q.dispose();          // before the persist chain's microtask even runs

    await expect(ticket.settled).resolves.toMatchObject({ status: "failed" });
    await expect(ticket.delivered).resolves.toMatchObject({ status: "failed" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  test("an enqueue that fails after dispose settles instead of hanging", async () => {
    fetchSeq([() => jsonResponse({ ok: true })]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    const replica = laneOnlyReplica({
      enqueue: async () => { entered(); await gate; throw new Error(CANTOPEN); },
    });
    const q = createOpQueue(replica);
    const ticket = q.enqueue([op("tuid-u1")]);
    await started;        // the write is genuinely in flight inside the replica
    q.dispose();          // teardown races a write that is already in flight
    release();
    await expect(ticket.settled).resolves.toMatchObject({ status: "failed" });
    // retaining it would leave `delivered` pending forever: dispose has already
    // run, so nothing else would ever settle this entry
    await expect(ticket.delivered).resolves.toMatchObject({ status: "failed" });
  });

  test("retained ops count as pending and are failed exactly once by dispose",
  async () => {
    fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = laneOnlyReplica();
    const q = createOpQueue(replica);
    const counts: number[] = [];
    q.onPending((n) => counts.push(n));
    q.setOnline(false);
    const ticket = q.enqueue([op("tuid-u1")]);
    await q.settled();
    expect(counts.at(-1)).toBe(1); // the header must not report 0 pending

    let outcomes = 0;
    void ticket.delivered.then(() => { outcomes += 1; });
    q.dispose();
    await expect(ticket.delivered).resolves.toMatchObject({ status: "failed" });
    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "disposed", pending: 1,
    });
    expect(outcomes).toBe(1);
  });
});

describe("blocked drains and terminal states", () => {
  test("a reconnect landing on a blocked drain redrains without a further kick",
  async () => {
    // setOnline(true) can arrive while a drain is already concluding
    // "offline". Its kick is only recorded on the in-flight run, so dropping it
    // would leave the batch waiting for whatever kicks the queue next — the
    // user's next edit, or another reconnect.
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const held = deferred<void>();
    let counts = 0;
    const replica = memReplica();
    replica.pendingCount = async () => {
      counts += 1;
      // hold the offline drain inside the report it is already committed to
      if (counts === 1) await held.promise;
      return replica.rows.filter((row) => !row.poisoned).length;
    };
    const drains: string[] = [];
    const q = createOpQueue(replica);
    q.onDrain((outcome) => drains.push(outcome.status));
    q.setOnline(false);

    const ticket = q.enqueue([op("tuid-u1")]); // its own kick starts the offline drain
    await vi.waitFor(() => { expect(counts).toBe(1); });
    expect(bodies).toEqual([]);

    q.setOnline(true); // the reconnect races that drain's blocked conclusion
    held.resolve();

    await vi.waitFor(() => { expect(bodies).toHaveLength(1); });
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
    expect(drains).toEqual(["blocked", "drained"]);
  });

  test("a failed poison mark does not let the lane overtake a row it's still ahead of",
  async () => {
    // A mark RPC that throws leaves the row deliverable, so an outside resume
    // hands the same batch out again for a second rejection. Ordering is
    // decided by batch identity (`follows`), not a count a repeat could
    // double-decrement: row 1's repeated rejection, and row 2, must still
    // both post before the retained op that came after them.
    const { bodies } = fetchSeq([
      () => jsonResponse({ detail: "bad op" }, 400),
      () => jsonResponse({ detail: "bad op" }, 400),
      () => jsonResponse({ ok: true }),
    ]);
    let markAttempts = 0;
    const replica = memReplica();
    const durableEnqueue = replica.enqueue.bind(replica);
    replica.markPoisoned = async (id) => {
      markAttempts += 1;
      if (markAttempts === 1) throw new Error("worker disappeared");
      replica.rows.find((row) => row.id === id)!.poisoned = true;
      return {
        pending: replica.rows.filter((row) => !row.poisoned).length,
        matched: true,
      };
    };
    const q = createOpQueue(replica);
    q.setOnline(false);

    q.enqueue([op("tuid-rejected")]);  // row 1: rejected, and its mark fails
    q.enqueue([op("tuid-durable")]);   // row 2: still genuinely ahead of the lane
    await q.settled();
    replica.enqueue = async () => { throw new Error(CANTOPEN); };
    const retained = q.enqueue([op("tuid-retained")]);  // two durable batches ahead
    await q.settled();
    replica.enqueue = durableEnqueue;
    // settle the offline drain before reconnecting: drain() hands a caller any
    // run already in flight, so a shared blocked run would mask the reconnect
    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "offline", pending: 3,
    });

    q.setOnline(true);
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "recovering",
    });
    expect(markAttempts).toBe(1); // the mark threw: row 1 is still deliverable

    // an outside resume of "poison" (discarding the intents) lifts the
    // barrier, and nextBatch hands the unmarked row out for a second rejection
    q.resume("poison");
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "recovering",
    });

    q.resume("poison");
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect(bodies.map((b) => (b.body as { ops: unknown[] }).ops)).toEqual([
      [op("tuid-rejected")], [op("tuid-rejected")], [op("tuid-durable")], [op("tuid-retained")],
    ]);
    await expect(retained.delivered).resolves.toEqual({ status: "delivered" });
  });

  test.each([
    ["offline", (q: ReturnType<typeof createOpQueue>) => q.setOnline(false)],
    ["recovering", (q: ReturnType<typeof createOpQueue>) => q.pause("recovery")],
    ["disposed", (q: ReturnType<typeof createOpQueue>) => q.dispose()],
  ] as const)("replica failure returns the current %s terminal state",
  async (reason, transition) => {
    let rejectPost!: (error: unknown) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((_resolve, reject) => {
      rejectPost = reject;
    })));
    const replica = memReplica();
    const q = createOpQueue(replica);
    const write = q.enqueue([op("tuid-u1")]);
    await write.settled;
    await vi.waitFor(() => { expect(fetch).toHaveBeenCalledTimes(1); });
    const outcome = q.drain();

    transition(q);
    rejectPost(new TypeError("network failed"));

    await expect(outcome).resolves.toMatchObject({
      status: "blocked", reason, pending: 1,
    });
    q.dispose();
  });
});

describe("pending and unsent-in-memory counts", () => {
  // --- onUnsentInMemory reports only the fallback lane (ops that
  // exist ONLY in this tab's memory), never durable rows that survive a
  // reload, so a beforeunload guard gated on it never fires for ordinary
  // offline reloads. ---

  test("a persist failure retained in the lane emits 1 on onUnsentInMemory; delivering it returns to 0",
  async () => {
    const { bodies } = fetchSeq([() => jsonResponse({ ok: true })]);
    const replica = laneOnlyReplica();
    const q = createOpQueue(replica);
    const unsentCounts: number[] = [];
    q.onUnsentInMemory((n) => unsentCounts.push(n));
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    expect(unsentCounts.at(-1)).toBe(1);

    await q.drain();
    expect(unsentCounts.at(-1)).toBe(0);
    expect(bodies).toHaveLength(1);
  });

  test("a count that did not move is not re-emitted", async () => {
    fetchSeq([() => jsonResponse({ ok: true })]);
    const q = createOpQueue(memReplica());
    const pendingCounts: number[] = [];
    const unsentCounts: number[] = [];
    q.onPending((n) => pendingCounts.push(n));
    q.onUnsentInMemory((n) => unsentCounts.push(n));
    for (const uid of ["tuid-u1", "tuid-u2"]) {
      q.enqueue([op(uid)]);
      await q.settled();
      await q.drain();
    }
    // Both edits move the durable count, so both are published...
    expect(pendingCounts).toEqual([1, 0, 1, 0]);
    // ...but the empty in-memory lane is published once and then left alone:
    // every emit is a new context identity for each mounted outline.
    expect(unsentCounts).toEqual([0]);
  });

  test("a healthy durable enqueue reports non-zero onPending while onUnsentInMemory stays 0",
  async () => {
    const replica = memReplica();
    const q = createOpQueue(replica);
    const pendingCounts: number[] = [];
    const unsentCounts: number[] = [];
    q.onPending((n) => pendingCounts.push(n));
    q.onUnsentInMemory((n) => unsentCounts.push(n));
    q.setOnline(false); // durable row persists but is not yet delivered
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    expect(pendingCounts.at(-1)).toBe(1);
    expect(unsentCounts.at(-1)).toBe(0); // a durable row is not in-memory-only
  });

  // --- atRisk also covers a batch the replica has not stored yet: all of
  // them, while it is still opening. ---

  /** A memReplica whose enqueue waits until `open` is called. */
  function openingReplica() {
    let open = () => {};
    const opened = new Promise<void>((resolve) => { open = resolve; });
    const real = memReplica();
    const replica: Replica = {
      ...real,
      enqueue: async (...args) => { await opened; return real.enqueue(...args); },
    };
    return { replica, open: () => open() };
  }

  test("a batch the replica has not stored is at risk from the call until it is",
  async () => {
    const { replica, open } = openingReplica();
    const q = createOpQueue(replica);
    q.setOnline(false);
    const heard: boolean[] = [];
    const unsentCounts: number[] = [];
    q.onAtRisk(() => heard.push(q.atRisk()));
    q.onUnsentInMemory((n) => unsentCounts.push(n));
    expect(q.atRisk()).toBe(false);

    q.enqueue([op("tuid-u1")]);
    expect(heard).toEqual([true]); // before anything is awaited
    q.enqueue([op("tuid-u2")]);
    open();
    await q.settled();

    expect(q.atRisk()).toBe(false); // stored, though not delivered
    expect(heard).toEqual([true, false]); // once each, not per batch
    expect(unsentCounts).toEqual([0]); // the banner never named them
  });

  test("a queue keeps up until a batch waits longer than a write takes",
  async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      const { replica, open } = openingReplica();
      const q = createOpQueue(replica);
      q.setOnline(false);
      expect(q.keepsUp()).toBe(true);
      q.enqueue([op("tuid-u1")]);
      now.mockReturnValue(1_030);
      expect(q.keepsUp()).toBe(true);
      now.mockReturnValue(1_110);
      expect(q.keepsUp()).toBe(false);
      open();
      await q.settled();
      expect(q.keepsUp()).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  test("a queue does not keep up while a second batch waits to be sent",
  async () => {
    const { replica, open } = openingReplica();
    const q = createOpQueue(replica);
    q.setOnline(false);
    q.enqueue([op("tuid-u1")]);
    q.enqueue([op("tuid-u2")]);
    expect(q.keepsUp()).toBe(false);
    open();
    await q.settled();
    expect(q.keepsUp()).toBe(true);
  });

  test("a batch that could not be stored stays at risk until it is delivered",
  async () => {
    fetchSeq([() => jsonResponse({ ok: true })]);
    const q = createOpQueue(laneOnlyReplica());
    q.setOnline(false);
    const heard: boolean[] = [];
    q.onAtRisk(() => heard.push(q.atRisk()));
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    expect(q.atRisk()).toBe(true);
    expect(q.keepsUp()).toBe(false);

    q.setOnline(true);
    await q.drain();
    expect(heard).toEqual([true, false]);
  });
});

describe("onDesync", () => {
  // --- Connectivity, barrier and backoff policy: the queue's policy, pinned
  // against the one queue that ships. onDesync is reached from a lane 4xx:
  // a durable row's rejection takes the poison path instead. ---

  test("ops re-enqueued synchronously from onDesync are not stranded", async () => {
    const { bodies } = fetchSeq([
      () => jsonResponse({ detail: "bad op" }, 400),
      () => jsonResponse({ ok: true }),
    ]);
    const q = createOpQueue(laneOnlyReplica());
    q.onDesync(() => {
      q.enqueue([op("tuid-u9")]);
      q.resume("lane");
    });
    const rejected = q.enqueue([op("tuid-u1")]);
    await q.settled();
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "recovering",
    });
    await expect(rejected.delivered).resolves.toMatchObject({ status: "failed" });
    await vi.waitFor(() => { expect(bodies).toHaveLength(2); });
    expect((bodies[1].body as { ops: unknown[] }).ops).toEqual([op("tuid-u9")]);
    q.dispose();
  });

  test("an async recovery resume hands a missed kick to the next drain owner",
  async () => {
    const { bodies } = fetchSeq([
      () => jsonResponse({ detail: "bad op" }, 400),
      () => jsonResponse({ ok: true }),
    ]);
    const q = createOpQueue(laneOnlyReplica());
    q.onDesync(() => {
      void Promise.resolve().then(() => q.resume("lane"));
    });
    q.setOnline(false);
    const rejected = q.enqueue([op("tuid-rejected")]);
    const later = q.enqueue([op("tuid-later")]);
    await q.settled();

    try {
      q.setOnline(true);
      await expect(rejected.delivered).resolves.toMatchObject({ status: "failed" });
      // nobody drains again from the outside: the resume's own kick must
      // deliver
      await expect(later.delivered).resolves.toEqual({ status: "delivered" });
      expect((bodies[1].body as { ops: unknown[] }).ops).toEqual([op("tuid-later")]);
    } finally {
      q.dispose();
    }
  });

  test("a throwing onDesync does not poison the queue or drain()", async () => {
    const { bodies } = fetchSeq([
      () => jsonResponse({ detail: "bad op" }, 400),
      () => jsonResponse({ ok: true }),
    ]);
    const q = createOpQueue(laneOnlyReplica());
    q.onDesync(() => {
      throw new Error("desync handler exploded");
    });
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    // must resolve, not reject: the drain owner is not the repair owner
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "recovering",
    });

    q.resume("lane");
    const later = q.enqueue([op("tuid-u2")]);
    await q.settled();
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    await expect(later.delivered).resolves.toEqual({ status: "delivered" });
    expect(bodies).toHaveLength(2);
  });
});

describe("in-flight kicks", () => {
  /** A fetch whose first POST parks until released, so a test can act while one
   * batch is genuinely in flight. `started` resolves once that POST is
   * entered. */
  function gatedFetch(firstResponse: () => Response) {
    const started = deferred<void>();
    const release = deferred<void>();
    const sequence = fetchSeq([
      async () => {
        started.resolve();
        await release.promise;
        return firstResponse();
      },
      () => jsonResponse({ ok: true }),
    ]);
    return {
      ...sequence,
      started: started.promise,
      release: () => release.resolve(),
    };
  }

  test("an in-flight POST completes after going offline without starting a new pump",
  async () => {
    const { bodies, started, release } =
      gatedFetch(() => jsonResponse({ ok: true }));
    const replica = memReplica();
    const q = createOpQueue(replica);
    q.setOnline(false);
    const first = q.enqueue([op("tuid-u1")]);
    await q.settled();
    q.setOnline(true);       // connected: the pump starts, POST for u1 in flight
    await started;
    q.setOnline(false);      // socket drops while the POST is outstanding
    q.enqueue([op("tuid-u2")]);   // persisted while offline -> must stay pending
    await q.settled();
    release();               // the in-flight POST's response arrives

    await expect(q.drain()).resolves.toEqual({
      status: "blocked", reason: "offline", pending: 1,
    });
    await expect(first.delivered).resolves.toEqual({ status: "delivered" });
    expect(bodies).toHaveLength(1); // u2 did NOT start a new pump

    q.setOnline(true);       // reconnect flushes the preserved batch
    await expect(q.drain()).resolves.toEqual({ status: "drained" });
    expect((bodies[1].body as { ops: unknown[] }).ops).toEqual([op("tuid-u2")]);
  });

  test("a missed in-flight kick remains barred by recovery until explicit resume",
  async () => {
    const { bodies, started, release } =
      gatedFetch(() => jsonResponse({ ok: true }));
    const q = createOpQueue(memReplica());
    q.setOnline(false);
    const first = q.enqueue([op("tuid-u1")]);
    await q.settled();
    q.setOnline(true);
    await started;
    const later = q.enqueue([op("tuid-u2")]); // its kick is recorded on the live run
    await q.settled();
    q.pause("recovery");

    release();
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "recovering", pending: 1,
    });
    await expect(first.delivered).resolves.toEqual({ status: "delivered" });
    expect(bodies).toHaveLength(1);

    q.resume("recovery");
    await expect(later.delivered).resolves.toEqual({ status: "delivered" });
    expect(bodies).toHaveLength(2);
  });

  test("dispose drops a missed in-flight kick without another POST", async () => {
    const { bodies, started, release } =
      gatedFetch(() => jsonResponse({ ok: true }));
    const q = createOpQueue(memReplica());
    q.setOnline(false);
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    q.setOnline(true);
    await started;
    const later = q.enqueue([op("tuid-u2")]);
    await q.settled();
    q.dispose();

    release();
    await expect(later.delivered).resolves.toMatchObject({ status: "failed" });
    await expect(q.drain()).resolves.toMatchObject({
      status: "blocked", reason: "disposed",
    });
    expect(bodies).toHaveLength(1);
  });

  test("a missed in-flight kick does not bypass the scheduled 5xx backoff",
  async () => {
    vi.useFakeTimers();
    try {
      const { bodies, started, release } =
        gatedFetch(() => jsonResponse({ detail: "busy" }, 503));
      const q = createOpQueue(memReplica());
      q.setOnline(false);
      q.enqueue([op("tuid-u1")]);
      await q.settled();
      q.setOnline(true);
      await started;
      const later = q.enqueue([op("tuid-u2")]);
      await q.settled();     // kick recorded while the failing POST is in flight

      release();
      await expect(q.drain()).resolves.toMatchObject({
        status: "blocked", reason: "retryable", pending: 2,
      });
      expect(bodies).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(249);
      expect(bodies).toHaveLength(1); // the kick waited for the armed retry
      await vi.advanceTimersByTimeAsync(1);
      await expect(later.delivered).resolves.toEqual({ status: "delivered" });
      expect(bodies).toHaveLength(3); // the retry resends u1, then u2 follows
    } finally {
      vi.useRealTimers();
    }
  });

  test("reconnect resets the retry delay to 250ms", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      vi.stubGlobal("fetch", vi.fn(async () => {
        calls += 1;
        return jsonResponse({ detail: "busy" }, 503);
      }));
      const q = createOpQueue(memReplica());
      await q.enqueue([op("tuid-u1")]).settled;
      await expect(q.drain()).resolves.toMatchObject({ reason: "retryable" });
      await vi.advanceTimersByTimeAsync(250); // second failure schedules 1s
      expect(calls).toBe(2);

      q.setOnline(false);
      q.setOnline(true); // immediate failure; reconnect resets the backoff
      await expect(q.drain()).resolves.toMatchObject({ reason: "retryable" });
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(249);
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(4);
      q.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("skipped ops in an ack", () => {
  // --- Any ack naming a skipped op, on either delivery path, refetches the
  // active view -- otherwise the ghost block the skipped op targeted never
  // leaves the screen, and every debounced flush lands another child under
  // its daily-note conflict header. A replica-backed tab's own feed also
  // tombstones the ghost row, but nothing else bumps resync for it, so this
  // fires regardless of whether the queue has latched `availability`.

  /** Unlike laneOnlyReplica's CANTOPEN (a local persist failure that is never
   * session-fatal, see errors.ts::isSessionFatal), this latches `availability`
   * exactly as absentReplica() does for a real no-replica session -- the
   * condition deliverLaneHead's refetch is narrowed to. */
  const noReplicaAtAll = () => laneOnlyReplica({
    enqueue: async () => { throw new ReplicaUnusableError("no openable database"); },
  });

  test("a fallback-lane ack naming a skipped op triggers the no-replica refetch",
  async () => {
    fetchSeq([() => jsonResponse({
      ok: true, ts: 1, applied: 1,
      skipped: [{ index: 0, op: "update_text", uid: uidOf("tuid-u1"),
                  reason: "block_not_found", note_page: canonicalTitleOf("2026-09-29") }],
    } satisfies OpsAck)]);
    const replica = noReplicaAtAll();
    const skips: void[] = [];
    const q = createOpQueue(replica);
    q.onSkipped(() => skips.push(undefined));
    const ticket = q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(skips).toHaveLength(1);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
  });

  test("a fallback-lane ack with no skipped ops does not refetch", async () => {
    fetchSeq([() => jsonResponse({ ok: true, ts: 1, applied: 1 })]);
    const replica = noReplicaAtAll();
    const skips: void[] = [];
    const q = createOpQueue(replica);
    q.onSkipped(() => skips.push(undefined));
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(skips).toEqual([]);
  });

  test("a fallback-lane ack with an empty skipped list does not refetch", async () => {
    fetchSeq([() => jsonResponse({ ok: true, ts: 1, applied: 1, skipped: [] })]);
    const replica = noReplicaAtAll();
    const skips: void[] = [];
    const q = createOpQueue(replica);
    q.onSkipped(() => skips.push(undefined));
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(skips).toEqual([]);
  });

  test("a malformed skipped field (not an array) parses as no skip", async () => {
    fetchSeq([() => jsonResponse({ ok: true, ts: 1, applied: 1, skipped: "nope" })]);
    const replica = noReplicaAtAll();
    const skips: void[] = [];
    const q = createOpQueue(replica);
    q.onSkipped(() => skips.push(undefined));
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(skips).toEqual([]);
  });

  test("a skipped op delivered by the lane while the replica is otherwise " +
  "fine still refetches (both paths read the ack's skipped list, not only " +
  "the no-replica latch)", async () => {
    // The lane also delivers ordering-only entries ahead of a durable batch
    // while availability is still null -- a working replica, just a
    // transient local persist failure. Its own feed will also tombstone the
    // ghost, so this refetch is a harmless extra, not a correctness gap.
    const { bodies } = fetchSeq([() => jsonResponse({
      ok: true, ts: 1, applied: 1,
      skipped: [{ index: 0, op: "update_text", uid: uidOf("tuid-u1"),
                  reason: "block_not_found", note_page: canonicalTitleOf("2026-09-29") }],
    } satisfies OpsAck)]);
    const replica = memReplica({
      enqueue: async () => { throw new Error("worker crashed"); },
    });
    const skips: void[] = [];
    const q = createOpQueue(replica);
    q.onSkipped(() => skips.push(undefined));
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(bodies).toHaveLength(1);
    expect(skips).toHaveLength(1);
  });

  test("a durable batch's ack naming a skipped op also refetches (a replica-" +
  "backed tab's feed tombstones the row, but nothing else bumps resync for " +
  "it)", async () => {
    fetchSeq([() => jsonResponse({
      ok: true, ts: 1, applied: 1, seq: seqOf(7),
      skipped: [{ index: 0, op: "update_text", uid: uidOf("tuid-u1"),
                  reason: "block_not_found", note_page: canonicalTitleOf("2026-09-29") }],
    } satisfies OpsAck)]);
    const replica = memReplica();
    const skips: void[] = [];
    const q = createOpQueue(replica);
    q.onSkipped(() => skips.push(undefined));
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(skips).toHaveLength(1);
    expect(replica.rows).toEqual([]); // delivered and deleted, same as today
  });

  test("a durable ack with no skipped ops does not refetch", async () => {
    fetchSeq([() => jsonResponse({ ok: true, ts: 1, applied: 1 })]);
    const replica = memReplica();
    const skips: void[] = [];
    const q = createOpQueue(replica);
    q.onSkipped(() => skips.push(undefined));
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    await q.drain();
    expect(skips).toEqual([]);
  });

  test("a durable batch the server terminally rejects never calls onSkipped",
  async () => {
    fetchSeq([() => jsonResponse({ detail: "bad op" }, 400)]);
    const replica = memReplica();
    const skips: void[] = [];
    const q = createOpQueue(replica);
    q.onSkipped(() => skips.push(undefined));
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    const outcome = await q.drain();
    expect(outcome).toMatchObject({ reason: "recovering" });
    expect(skips).toEqual([]);
  });
});

describe("a listener subscribed in the same tick as the call still hears it", () => {
  // The session is built during render, so construction must report nothing;
  // and a listener added after construction (a harness's, a test's) must
  // still hear every emission. Both hold only while no call emits
  // synchronously: every emission follows at least one await (persist on
  // persistChain, delivery on a POST).

  test("enqueue's rejected-op desync reaches a listener added after the call",
  async () => {
    const replica = memReplica({
      enqueue: async () => { throw new ReplicaError(
        'unsupported reference title syntax: "a[[b]]"', { rejected: true }); },
    });
    const q = createOpQueue(replica);
    q.enqueue([{ op: "update_text", uid: uidOf("tuid-u1"), text: "a[[b]]" }]);
    const spy = vi.fn();
    q.onDesync(spy);
    await q.settled();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test("drain's outcome reaches a listener added after the call", async () => {
    const q = createOpQueue(memReplica());
    const run = q.drain();
    const spy = vi.fn();
    q.onDrain(spy);
    const outcome = await run;
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(outcome);
  });

  test("the drains setOnline, pause and resume kick reach a listener added " +
  "after the calls", async () => {
    const q = createOpQueue(memReplica());
    const early = vi.fn();
    q.onDrain(early);
    q.setOnline(false);
    q.pause("recovery");
    q.setOnline(true);
    q.resume("recovery");
    const late = vi.fn();
    q.onDrain(late);
    await q.drain();
    expect(early).toHaveBeenCalled();
    expect(late.mock.calls).toEqual(early.mock.calls);
  });

  test("an acked skip reaches a listener added after the enqueue", async () => {
    fetchSeq([() => jsonResponse({
      ok: true, ts: 1, applied: 1, seq: seqOf(7),
      skipped: [{ index: 0, op: "update_text", uid: uidOf("tuid-u1"),
                  reason: "block_not_found", note_page: canonicalTitleOf("2026-09-29") }],
    } satisfies OpsAck)]);
    const q = createOpQueue(memReplica());
    const ticket = q.enqueue([op("tuid-u1")]);
    const spy = vi.fn();
    q.onSkipped(spy);
    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("the copy a batch has on the device", () => {
  const ACK: OpsAck = { ok: true, ts: 1, applied: 1, seq: seqOf(7) };
  const [B1, B2, B3, B4] = ["b1", "b2", "b3", "b4"].map(bid);
  const turn = () => new Promise((done) => { setTimeout(done, 0); });

  /** An offline queue over `replica` that keeps its batches, named b1, b2 and
   * so on. `posts` has each POST's batch, and `keptAt` the batches that had
   * an entry as it went out. */
  async function keeping(
    replica: Replica = memReplica(),
    answer: (body: OpBatch) => OpsAck | Promise<OpsAck> = () => ACK,
    { granted = true } = {},
  ) {
    const env = fakeUnstoredEnv();
    const elsewhere = deferred<void>();
    if (!granted) {
      void env.tab(clientIdOf("other")).locks.request(
        `pkm.unstored.${clientId}`, {}, () => elsewhere.promise);
    }
    const unstored = createUnstoredStore(env.tab(clientId));
    await turn();
    const entryOf = (id: BatchId) =>
      parseEntry(env.storage.getItem(entryKey(clientId, id)));
    let minted = 0;
    const kept = (): BatchId[] => Array.from({ length: minted },
      (_, i) => bid(`b${i + 1}`)).filter((id) => entryOf(id) !== null);
    const posts: BatchId[] = [];
    const keptAt: BatchId[][] = [];
    const q = createOpQueue(replica, {
      unstored,
      newBatchId: () => bid(`b${minted += 1}`),
      post: async (body) => {
        posts.push(body.batch_id);
        keptAt.push(kept());
        return answer(body);
      },
    });
    q.setOnline(false);
    return { env, unstored, q, entryOf, kept, posts, keptAt,
             grant: () => elsewhere.resolve() };
  }

  /** A replica whose next enqueues go as `next` says, in turn: "lane" fails,
   * "lost" stores the row and loses the reply. The rest are stored. */
  function replicaThat(...next: ("ok" | "lane" | "lost")[]) {
    const replica = memReplica();
    const store = replica.enqueue.bind(replica);
    replica.enqueue = async (ops, id) => {
      const how = next.shift() ?? "ok";
      if (how === "lane") throw new Error(CANTOPEN);
      const stored = await store(ops, id);
      if (how === "lost") throw new RpcLifecycleError("timeout", "timed out");
      return stored;
    };
    return replica;
  }

  /** b1 in the lane, b2 and b3 stored behind it, and b4 in the lane. */
  async function laneAroundTwoStored(
    answer?: (body: OpBatch) => OpsAck | Promise<OpsAck>,
  ) {
    const replica = replicaThat("lane", "ok", "ok", "lane");
    const made = await keeping(replica, answer);
    for (const uid of ["tuid-a", "tuid-b", "tuid-c", "tuid-d"]) {
      made.q.enqueue([op(uid)]);
    }
    await made.q.settled();
    await turn(); // the drain that each write kicked has met "offline"
    expect(made.kept()).toEqual([B1, B2, B3, B4]);
    return { ...made, replica };
  }

  /** The server refuses `id` and takes the rest. */
  const refusing = (id: BatchId) => (body: OpBatch): OpsAck => {
    if (body.batch_id === id) throw new ApiError(400, "/api/ops", "bad op");
    return ACK;
  };

  test("is there when enqueue returns, under the id it is posted with",
  async () => {
    const { q, entryOf, kept, posts } = await keeping();
    q.enqueue([{ op: "update_text", uid: uidOf("tuid-u1"), text: "x\uD800" }],
              undefined, bid("draft-1"));
    expect(entryOf(B1)).toMatchObject({
      kind: "batch", takesIn: "draft-1", replica: true,
      ops: [{ op: "update_text", uid: "tuid-u1", text: "x\uFFFD" }],
    });
    q.enqueue([op("tuid-u2")]);
    expect(entryOf(B2)).toMatchObject({ takesIn: null });
    await q.settled();
    expect(kept()).toEqual([]); // stored, though not delivered
    q.setOnline(true);
    await q.drain();
    expect(posts).toEqual([B1, B2]);
  });

  test("each batch's goes once that batch is stored", async () => {
    const first = deferred<void>();
    const replica = memReplica();
    const store = replica.enqueue.bind(replica);
    const second = deferred<void>();
    const waits = [first.promise, second.promise];
    replica.enqueue = async (ops, id) => {
      await waits.shift();
      return store(ops, id);
    };
    const { q, kept } = await keeping(replica);
    const one = q.enqueue([op("tuid-u1")]);
    q.enqueue([op("tuid-u2")]);
    first.resolve();
    await one.settled;
    await vi.waitFor(() => { expect(kept()).toEqual([B2]); });
    second.resolve();
    await q.settled();
    expect(kept()).toEqual([]);
  });

  test("a lane entry's stays through a failed POST and goes at the ack",
  async () => {
    let down = true;
    const { q, kept } = await keeping(laneOnlyReplica(), () => {
      if (down) throw new ApiError(503, "/api/ops");
      return ACK;
    });
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    expect(kept()).toEqual([B1]);
    q.setOnline(true);
    await q.drain();
    expect(kept()).toEqual([B1]);
    down = false;
    await q.drain();
    expect(kept()).toEqual([]);
  });

  test("a lane entry's goes when the server refuses it", async () => {
    const { q, kept } = await keeping(laneOnlyReplica(), refusing(B1));
    q.enqueue([op("tuid-u1")]);
    q.enqueue([op("tuid-u2")]);
    await q.settled();
    q.setOnline(true);
    await q.drain();
    expect(q.holds("lane")).toBe(true);
    expect(kept()).toEqual([B2]);
  });

  test("a stored batch behind a lane entry keeps its own until the lane " +
       "empties", async () => {
    const { q, kept, keptAt } = await keeping(replicaThat("lane"));
    q.enqueue([op("tuid-a")]);
    q.enqueue([op("tuid-b")]);
    await q.settled();
    expect(kept()).toEqual([B1, B2]);
    q.setOnline(true);
    await q.drain();
    expect(keptAt).toEqual([[B1, B2], []]);
  });

  test("a stored batch's goes at its ack, with the lane still in use",
  async () => {
    const { q, posts, keptAt } = await laneAroundTwoStored();
    q.setOnline(true);
    await q.drain();
    expect(posts).toEqual([B1, B2, B3, B4]);
    expect(keptAt).toEqual([[B1, B2, B3, B4], [B2, B3, B4], [B3, B4], [B4]]);
  });

  test("a stored batch's goes when the drain finds its row gone", async () => {
    const { q, replica, posts, keptAt } = await laneAroundTwoStored();
    replica.rows.splice(0, 1); // b2, delivered by someone else
    q.setOnline(true);
    await q.drain();
    expect(posts).toEqual([B1, B3, B4]);
    expect(keptAt.at(-1)).toEqual([B4]);
  });

  test("a leased batch's stays until the commit that drops its row",
  async () => {
    const { q, kept, replica } = await laneAroundTwoStored();
    await q.deliverLeased(replica.rows[0], () => undefined);
    expect(kept()).toEqual([B2, B3, B4]);
    q.settleCommitted([{ batch_id: B2, skipped: [] }]);
    expect(kept()).toEqual([B3, B4]);
    q.dispose();
  });

  test("a stored batch's goes when a reset discards it, and a lane entry's " +
       "does not", async () => {
    const { q, kept } = await laneAroundTwoStored();
    q.settleDiscarded([{ batch_id: B2 }, { batch_id: B3 }]);
    expect(kept()).toEqual([B1, B4]);
  });

  test("a stored batch's goes when a reset discards it with its POST out",
  async () => {
    const { q, kept, posts } = await laneAroundTwoStored(
      ({ batch_id: id }) => id === B2 ? new Promise(() => undefined) : ACK);
    q.setOnline(true);
    await vi.waitFor(() => { expect(posts).toEqual([B1, B2]); });
    q.settleDiscarded([{ batch_id: B2 }]);
    expect(kept()).toEqual([B3, B4]);
    q.dispose();
  });

  /** b1 in the lane with an entry, b2 stored behind it with none, and b3 in
   * the lane with one. `heard` has each answer that onAtRisk told of. */
  async function storedWithoutACopy(answer?: (body: OpBatch) => OpsAck) {
    const replica = replicaThat("lane", "ok", "lane");
    const made = await keeping(replica, answer);
    const heard: boolean[] = [];
    made.q.onAtRisk(() => heard.push(made.q.atRisk()));
    const counts: [number, number][] = [];
    made.q.onUnsentInMemory((lost, kept) => counts.push([lost, kept]));
    made.q.enqueue([op("tuid-a")]);
    made.env.full = true;
    made.q.enqueue([op("tuid-b")]);
    made.env.full = false;
    made.q.enqueue([op("tuid-c")]);
    await made.q.settled();
    await turn(); // the drain that each write kicked has met "offline"
    expect(made.kept()).toEqual([B1, B3]);
    return { ...made, replica, heard, counts };
  }

  test("a stored batch behind a lane entry is at risk without one: its " +
       "place goes with the page", async () => {
    const { q, heard, counts } = await storedWithoutACopy();
    expect(q.atRisk()).toBe(true);
    expect(heard).toEqual([true]);
    expect(q.keepsUp()).toBe(false);
    expect(counts.at(-1)).toEqual([0, 2]); // the row itself is not lost
  });

  type Stored = Awaited<ReturnType<typeof storedWithoutACopy>>;
  const drained = async ({ q }: Stored) => {
    q.setOnline(true);
    await q.drain();
  };
  test.each<[string, (made: Stored) => unknown, BatchId?]>([
    ["is acked by the drain", drained],
    ["is found gone by the drain", async (made) => {
      made.replica.rows.splice(0, 1);
      await drained(made);
    }],
    ["is refused by the server", drained, B2],
    ["is refused under a lease", ({ q, replica }) =>
      q.deliverLeased(replica.rows[0], () => undefined).catch(() => undefined), B2],
    ["is settled by a commit, the replica gone", async ({ q, replica }) => {
      replica.pendingCount = async () => {
        throw new RpcLifecycleError("worker-error", "replica worker failed");
      };
      await q.refreshPending();
      q.settleCommitted([{ batch_id: B2, skipped: [] }]);
    }],
    ["is discarded by a reset", ({ q }) =>
      q.settleDiscarded([{ batch_id: B2 }])],
  ])("one at risk for its place stops, and says so, once it %s",
     async (_, end, refused) => {
    const made = await storedWithoutACopy(
      refused === undefined ? undefined : refusing(refused));
    expect(made.heard).toEqual([true]);
    await end(made);
    expect(made.q.atRisk()).toBe(false);
    expect(made.heard).toEqual([true, false]);
    made.q.dispose();
  });

  test("one at risk for its place stops, and says so, once the lane empties",
  async () => {
    let atPost: boolean | null = null;
    const { q, env } = await keeping(replicaThat("lane"), ({ batch_id: id }) => {
      if (id === B2) atPost = q.atRisk();
      return ACK;
    });
    const heard: boolean[] = [];
    q.onAtRisk(() => heard.push(q.atRisk()));
    q.enqueue([op("tuid-a")]);
    env.full = true;
    q.enqueue([op("tuid-b")]);
    await q.settled();
    await turn();
    expect(heard).toEqual([true]);
    q.setOnline(true);
    await q.drain();
    expect(atPost).toBe(false);
    expect(heard).toEqual([true, false]);
  });

  test("a stored batch's goes when the server refuses it", async () => {
    const { q, kept } = await laneAroundTwoStored(refusing(B2));
    q.setOnline(true);
    await q.drain();
    expect(q.holds("poison")).toBe(true);
    expect(kept()).toEqual([B3, B4]);
    q.dispose();
  });

  test("a leased batch's goes when the server refuses it", async () => {
    const { q, kept, replica } = await laneAroundTwoStored(refusing(B2));
    await expect(q.deliverLeased(replica.rows[0], () => undefined))
      .rejects.toMatchObject({ status: 400 });
    expect(kept()).toEqual([B3, B4]);
    q.dispose();
  });

  test("a batch whose persist reply was lost keeps its own until the lane " +
       "copy is answered", async () => {
    const { q, kept, posts, keptAt } = await keeping(replicaThat("lost"));
    q.enqueue([op("tuid-a")]);
    await q.settled();
    q.setOnline(true);
    await q.drain();
    expect(posts).toEqual([B1, B1]); // the row, then the lane copy
    expect(keptAt).toEqual([[B1], [B1]]);
    expect(kept()).toEqual([]);
  });

  test("a lost reply's goes at the lane copy's ack, with the lane still in " +
       "use", async () => {
    const { q, posts, keptAt } =
      await keeping(replicaThat("lane", "lost", "lane"));
    for (const uid of ["tuid-a", "tuid-b", "tuid-c"]) q.enqueue([op(uid)]);
    await q.settled();
    q.setOnline(true);
    await q.drain();
    expect(posts.at(-1)).toBe(B3);
    expect(keptAt.at(-1)).toEqual([B3]);
  });

  describe("a draft's own entry, once a batch takes the draft in", () => {
    const D1 = bid("draft-1");
    const A = uidOf("tuid-a");
    const edit = (text: string, over: string): BlockOp => ({
      op: "update_text", uid: A, text, base_text_hash: sha256Hex(over) });

    /** A draft "one more" with its entry, flushed into b1, which has none. */
    async function flushedWhenFull(
      replica: Replica, answer?: (body: OpBatch) => OpsAck,
      { before }: { before?: BlockOp } = {},
    ) {
      const made = await keeping(replica, answer);
      const keep = (text: string) => made.unstored.putDraft(D1, {
        uid: A, text, base: "one", pageTitle: canonicalTitleOf("Page") });
      const flush = (...ops: BlockOp[]) => {
        made.env.full = true;
        const write = made.q.enqueue(ops, undefined, D1);
        made.env.full = false;
        return write;
      };
      if (before) made.q.enqueue([before]);
      expect(keep("one more")).toBe(true);
      const write = flush(edit("one more", "one"));
      return { ...made, keep, flush, write,
               draft: () => made.entryOf(D1) !== null };
    }

    test("goes at once when the batch has an entry", async () => {
      const { q, unstored, entryOf } = await keeping();
      unstored.putDraft(D1, { uid: A, text: "one more", base: "one",
                              pageTitle: canonicalTitleOf("Page") });
      q.enqueue([edit("one more", "one")], undefined, D1);
      expect(entryOf(B1)).toMatchObject({ takesIn: D1 });
      expect(entryOf(D1)).toBeNull();
    });

    test("stays when the batch has none, until the batch is stored",
    async () => {
      const { q, draft, write } = await flushedWhenFull(memReplica());
      expect(draft()).toBe(true);
      expect(q.atRisk()).toBe(true);
      await write.settled;
      expect(draft()).toBe(false);
      expect(q.atRisk()).toBe(false);
    });

    test("stays when only a lone surrogate differs from what was sent",
    async () => {
      const { keep, flush, draft, q } = await flushedWhenFull(memReplica());
      await q.settled();
      keep("x\uD800");
      flush(edit("x\uD800", "one"));
      expect(draft()).toBe(true);
    });

    test("goes at the flush when it holds an older text", async () => {
      const { keep, flush, draft, q } = await flushedWhenFull(memReplica());
      await q.settled();
      keep("one m");
      flush(edit("one more", "one"));
      expect(draft()).toBe(false);
    });

    test("goes at the flush when the queue refuses the batch", async () => {
      const { keep, flush, draft, q } = await flushedWhenFull(memReplica());
      await q.settled();
      const text = "x".repeat(MAX_BLOCK_TEXT_CHARS + 1);
      keep(text);
      flush(edit(text, "one"));
      expect(draft()).toBe(false);
    });

    test.each<[string, ((body: OpBatch) => OpsAck) | undefined]>([
      ["acked", undefined], ["refused", refusing(B1)],
    ])("stays while the batch is in the lane, until it is %s",
       async (_, answer) => {
      const { q, draft } = await flushedWhenFull(laneOnlyReplica(), answer);
      await q.settled();
      expect(draft()).toBe(true);
      q.setOnline(true);
      await q.drain();
      expect(draft()).toBe(false);
    });

    test("goes when the replica refuses the batch", async () => {
      const { q, draft } = await flushedWhenFull(memReplica({
        enqueue: async () => {
          throw new ReplicaError("bad title", { rejected: true });
        } }));
      await q.settled();
      expect(draft()).toBe(false);
    });

    test("stays while the batch is stored behind the lane, until a reset "
      + "discards it", async () => {
      const { q, draft } = await flushedWhenFull(replicaThat("lane"), undefined,
        { before: op("tuid-b") });
      await q.settled();
      expect(draft()).toBe(true);
      q.settleDiscarded([{ batch_id: B2 }]);
      expect(draft()).toBe(false);
    });

    test("goes once a later batch typed over its text has an entry, since put "
      + "back it would win over that", async () => {
      const { q, draft, env } = await flushedWhenFull(
        memReplica({ enqueue: () => new Promise(() => undefined) }));
      q.enqueue([edit("not over it", "one")]);
      expect(draft()).toBe(true);
      env.full = true;
      q.enqueue([edit("one more line", "one more")]);
      expect(draft()).toBe(true);
      env.full = false;
      q.enqueue([edit("one more line", "one more")]);
      expect(draft()).toBe(false);
      expect(q.atRisk()).toBe(true);
    });
  });

  test("an over-limit batch has none, and is not at risk behind one that " +
       "waits", async () => {
    const opened = deferred<void>();
    const replica = memReplica();
    const store = replica.enqueue.bind(replica);
    replica.enqueue = async (...args) => {
      await opened.promise;
      return store(...args);
    };
    const { q, env } = await keeping(replica);
    q.enqueue([op("tuid-u1")]);
    const refused = q.enqueue([{ op: "update_text", uid: uidOf("tuid-u2"),
                                 text: "x".repeat(MAX_BLOCK_TEXT_CHARS + 1) }]);
    expect(env.storage.length).toBe(1);
    expect(q.atRisk()).toBe(false);
    opened.resolve();
    await expect(refused.settled).resolves.toMatchObject({ status: "failed" });
    expect(env.storage.length).toBe(0);
  });

  test("one the replica refuses leaves none", async () => {
    const { q, kept } = await keeping(memReplica({
      enqueue: async () => {
        throw new ReplicaError("unsupported title", { rejected: true });
      },
    }));
    q.enqueue([op("tuid-u1")]);
    expect(kept()).toEqual([B1]);
    await q.settled();
    expect(kept()).toEqual([]);
    expect(q.waiting()).toBe(false);
  });

  test("dispose leaves every one, for a batch that fails after it too",
  async () => {
    const stop = deferred<void>();
    let calls = 0;
    const { q, kept } = await keeping(memReplica({
      enqueue: async () => {
        calls += 1;
        if (calls > 1) await stop.promise;
        throw new Error(CANTOPEN);
      },
    }));
    const lane = q.enqueue([op("tuid-a")]);
    await lane.settled;
    q.enqueue([op("tuid-b")]); // with the replica
    await vi.waitFor(() => { expect(calls).toBe(2); });
    q.enqueue([op("tuid-c")]); // not sent yet
    q.dispose();
    expect(kept()).toEqual([B1, B2, B3]);
    stop.resolve();
    await q.settled();
    expect(calls).toBe(2);
    expect(kept()).toEqual([B1, B2, B3]);
  });

  test("a replica that cannot be opened marks every one", async () => {
    const { q, entryOf } = await keeping(memReplica({
      enqueue: async () => { throw new ReplicaUnusableError("no opfs"); },
    }));
    q.enqueue([op("tuid-a")]);
    q.enqueue([op("tuid-b")]);
    expect(entryOf(B1)).toMatchObject({ replica: true });
    await q.settled();
    q.enqueue([op("tuid-c")]);
    for (const id of [B1, B2, B3]) {
      expect(entryOf(id)).toMatchObject({ replica: false });
    }
  });

  test("a replica that stops answering marks none: it may hold rows",
  async () => {
    const { q, entryOf } = await keeping(memReplica({
      enqueue: async () => {
        throw new RpcLifecycleError("worker-error", "replica worker failed");
      },
    }));
    q.enqueue([op("tuid-a")]);
    await q.settled();
    expect(entryOf(B1)).toMatchObject({ replica: true });
  });

  test("a kept batch waits but is not at risk", async () => {
    const { q } = await keeping(laneOnlyReplica());
    const heard = vi.fn();
    q.onAtRisk(heard);
    const counts: [number, number][] = [];
    q.onUnsentInMemory((lost, kept) => counts.push([lost, kept]));
    expect(q.waiting()).toBe(false);
    q.enqueue([op("tuid-u1")]);
    expect([q.waiting(), q.atRisk()]).toEqual([true, false]);
    await q.settled();
    expect([q.waiting(), q.atRisk()]).toEqual([true, false]);
    q.setOnline(true);
    await q.drain();
    expect(q.waiting()).toBe(false);
    expect(counts).toEqual([[0, 1], [0, 0]]);
    expect(heard).not.toHaveBeenCalled();
  });

  test("with the storage full a batch is still delivered, and is at risk " +
       "until then", async () => {
    const { q, env, posts } = await keeping(laneOnlyReplica());
    const heard: boolean[] = [];
    q.onAtRisk(() => heard.push(q.atRisk()));
    const counts: [number, number][] = [];
    q.onUnsentInMemory((lost, kept) => counts.push([lost, kept]));
    q.enqueue([op("tuid-u1")]);
    await q.settled();
    env.full = true;
    const lost = q.enqueue([op("tuid-u2")]);
    expect(heard).toEqual([true]); // before anything is awaited
    await q.settled();
    expect(counts).toEqual([[0, 1], [1, 1]]);
    expect(q.keepsUp()).toBe(false);
    q.setOnline(true);
    await expect(lost.delivered).resolves.toEqual({ status: "delivered" });
    expect(posts).toEqual([B1, B2]);
    expect(heard).toEqual([true, false]);
    expect(counts.at(-1)).toEqual([0, 0]);
  });

  test("a batch made before the page load has its lock is not kept, then or " +
       "later", async () => {
    const { q, kept, grant } = await keeping(laneOnlyReplica(), undefined,
                                             { granted: false });
    q.enqueue([op("tuid-u1")]);
    expect(q.atRisk()).toBe(true);
    await q.settled();
    grant();
    await turn();
    q.enqueue([op("tuid-u2")]);
    expect(kept()).toEqual([B2]);
    expect(q.atRisk()).toBe(true);
  });
});
