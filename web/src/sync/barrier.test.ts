// @vitest-environment node
// The queue's recovery barrier with its owners composed as the sync session
// (session.ts) composes them: the real queue, the client runtime's poison
// repair and the outline repair, over an in-memory replica and a recording
// POST. Each test leaves one owner's claim standing while another owner lets
// go of its own, and reads back what reached the server.
import { describe, expect, test } from "vitest";
import { ApiError } from "../api/client";
import type { BatchId } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { OpBatch, OpsAck } from "../api/payloads";
import { MAX_BLOCK_TEXT_CHARS } from "../grammar/textLimits";
import type { Replica } from "../replica/client";
import { batchIdOf, seqOf, uidOf } from "../test-helpers";
import { createClientRuntime } from "./clientRuntime";
import { createOutlineRepair } from "./outlineRepair";
import { memReplica } from "./memReplica";
import { createOpQueue, WriteDiscardedError } from "./opQueue";
import { createReplicaSync, type ReplicaSyncDeps } from "./replicaSync";
import type { SyncEvent } from "./syncState";

const op = (rawUid: string): BlockOp => ({ op: "delete", uid: uidOf(rawUid) });
const overLimit: BlockOp = {
  op: "update_text", uid: uidOf("tuid-big"),
  text: "x".repeat(MAX_BLOCK_TEXT_CHARS + 1),
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A POST that records each batch id and rejects the ones in `bad` with a
 * 400, as the server rejects a batch outright. */
function recordingPost(bad: Set<BatchId>) {
  const posted: BatchId[] = [];
  const post = async (body: OpBatch): Promise<OpsAck> => {
    posted.push(body.batch_id);
    if (bad.has(body.batch_id)) throw new ApiError(400, "/api/ops", "bad batch");
    return { ok: true, ts: 1, applied: 1, seq: seqOf(1) };
  };
  return { posted, post };
}

describe("one owner's resume leaves another's claim standing", () => {
  test("a local refusal's outline repair does not lift the poison repair's barrier",
       async () => {
    const bad = new Set<BatchId>();
    const { posted, post } = recordingPost(bad);
    const replica = memReplica();
    const queue = createOpQueue(replica, { post });
    const events: SyncEvent[] = [];
    const runtime = createClientRuntime({
      queue,
      replica,
      replicaSync: {
        start: async () => true,
        // The poison repair's snapshot fetch fails: its Retry banner stays.
        rebaseAuthoritative: async () => { throw new TypeError("fetch failed"); },
        noteUnavailable: () => undefined,
      },
      onSyncEvent: (event) => { events.push(event); },
    });
    const outline = createOutlineRepair({
      repairSessions: async (onStable) => { onStable(); },
      onEvent: (event) => { events.push(event); },
      resume: () => queue.resume("lane"),
      isMounted: () => true,
    });
    queue.onDesync((desync) => { void outline.run(desync.error, desync); });
    await runtime.startup();
    queue.setOnline(true);

    const rejected = queue.enqueue([op("tuid-a")]);
    queue.enqueue([op("tuid-b")]);
    await queue.settled();
    bad.add(replica.enqueued[0]);
    await queue.drain();
    await rejected.delivered;
    await flush();
    expect(events.at(-1)).toMatchObject({ type: "repair-failed" });

    queue.enqueue([overLimit]);
    await queue.settled();
    await flush();
    await queue.drain();
    await flush();

    expect(posted).toEqual([replica.enqueued[0]]);
  });

  test("a recovery's resume does not lift a lane repair that is still reading",
       async () => {
    const bad = new Set<BatchId>();
    const { posted, post } = recordingPost(bad);
    const replica = memReplica({
      enqueue: async () => { throw new Error("SQLITE_IOERR"); },
    });
    const ids: BatchId[] = [];
    let minted = 0;
    const queue = createOpQueue(replica, {
      post,
      newBatchId: () => {
        minted += 1;
        const id = batchIdOf(`lane-${minted}`);
        ids.push(id);
        return id;
      },
    });
    const reading = deferred();
    const outline = createOutlineRepair({
      repairSessions: async (onStable) => { await reading.promise; onStable(); },
      onEvent: () => undefined,
      resume: () => queue.resume("lane"),
      isMounted: () => true,
    });
    queue.onDesync((desync) => { void outline.run(desync.error, desync); });

    queue.enqueue([op("tuid-a")]);
    queue.enqueue([op("tuid-b")]);
    await queue.settled();
    bad.add(ids[0]);
    await queue.drain();
    await flush();
    expect(posted).toEqual([ids[0]]);

    // A normal recovery (replicaSync's runRecovery) runs and ends while the
    // outline repair is still reading.
    queue.pause("recovery");
    queue.resume("recovery");
    await queue.drain();
    await flush();
    expect(posted).toEqual([ids[0]]);

    reading.resolve();
    await flush();
    await queue.drain();
    expect(posted).toEqual([ids[0], ids[1]]);
  });
});

const SNAPSHOT = { generation: "g1", seq: 5, pages: [], blocks: [], sidebar: [] };
const feed = (latest: number) => ({
  reset: false, generation: "g1", next_since: latest, latest_seq: latest,
  pages: [], blocks: [], sidebar: [], tombstones: [],
});
const fetchJson: ReplicaSyncDeps["fetchJson"] = async (path) =>
  path.startsWith("/api/sync/snapshot") ? SNAPSHOT : feed(5);

/** The queue, the replica sync and the runtime, wired as the session
 * wires them. */
function wire(replica: Replica, post: (body: OpBatch) => Promise<OpsAck>) {
  const queue = createOpQueue(replica, { post });
  const replicaSync = createReplicaSync({
    replica, fetchJson, queue,
    holdsPoison: () => queue.holds("poison"),
    onState: () => undefined,
  });
  const runtime = createClientRuntime({
    queue, replica, replicaSync,
    onSyncEvent: () => undefined,
  });
  return { queue, replicaSync, runtime };
}

describe("what a reset does with the tickets of what it discards", () => {
  /** A replica whose reset drops the queue, as the worker's does. */
  function resettable(over: Partial<Replica> = {}) {
    const replica = memReplica({
      commitRecovery: async (_token, input) => {
        if (input.kind === "reset") replica.rows.length = 0;
      },
      ...over,
    });
    return replica;
  }
  const discarded = {
    status: "failed", error: expect.any(WriteDiscardedError) as unknown,
  };

  test("stored edits it discards fail as discarded", async () => {
    const { posted, post } = recordingPost(new Set());
    const { queue, replicaSync } = wire(resettable(), post);
    queue.setOnline(false);
    const a = queue.enqueue([op("tuid-a")]);
    const b = queue.enqueue([op("tuid-b")]);
    await queue.settled();

    await replicaSync.resetLocalData({ discardPending: true });
    queue.setOnline(true);
    await queue.drain();

    expect(posted).toEqual([]);
    expect(await a.delivered).toEqual(discarded);
    expect(await b.delivered).toEqual(discarded);
  });

  test("an edit its own flush delivered is delivered", async () => {
    const { posted, post } = recordingPost(new Set());
    const replica = resettable();
    const { queue, replicaSync } = wire(replica, post);
    queue.setOnline(false);
    const a = queue.enqueue([op("tuid-a")]);
    await queue.settled();

    await replicaSync.resetLocalData({ discardPending: false });
    queue.setOnline(true);
    await queue.drain();
    expect(posted).toEqual([replica.enqueued[0]]);
    expect(await a.delivered).toEqual({ status: "delivered" });
  });

  test("an edit the server took before the reset is delivered, though its " +
       "row was still there", async () => {
    const { post } = recordingPost(new Set());
    const { queue, replicaSync } = wire(resettable({
      deleteBatch: async () => { throw new Error("SQLITE_BUSY"); },
    }), post);
    const a = queue.enqueue([op("tuid-a")]);
    await queue.settled();
    await queue.drain();

    await replicaSync.resetLocalData({ discardPending: true });
    expect(await a.delivered).toEqual({ status: "delivered" });
  });

  test.each([
    ["answers", { status: "delivered" }],
    ["fails", discarded],
  ] as const)("an edit still being sent is settled by its POST, which %s",
              async (how, outcome) => {
    const answer = deferred();
    const { queue, replicaSync } = wire(resettable(), async () => {
      await answer.promise;
      if (how === "fails") throw new TypeError("network error");
      return { ok: true, ts: 1, applied: 1, seq: seqOf(1) };
    });
    const a = queue.enqueue([op("tuid-a")]);
    await flush();
    let settled = false;
    void a.delivered.then(() => { settled = true; });

    await replicaSync.resetLocalData({ discardPending: true });
    await flush();
    expect(settled).toBe(false);

    answer.resolve();
    await flush();
    await queue.drain();
    expect(await a.delivered).toEqual(outcome);
  });
});

describe("the poison claim under a discard", () => {
  test("a reset and a pass needing recovery wait for a repair whose change " +
       "was discarded", async () => {
    const bad = new Set<BatchId>();
    const { post } = recordingPost(bad);
    const lease = deferred();
    let leases = 0;
    let needsBootstrap = false;
    const base = memReplica();
    const replica = memReplica({
      prepareRecovery: async () => {
        leases += 1;
        if (leases === 1) await lease.promise;
        return base.prepareRecovery();
      },
      applyChanges: async (window) => needsBootstrap
        ? { status: "needs-bootstrap" }
        : { status: "applied", cursor: window.next_since },
    });
    const { queue, replicaSync, runtime } = wire(replica, post);
    await runtime.startup();
    queue.setOnline(true);

    queue.enqueue([op("tuid-a")]);
    await queue.settled();
    bad.add(replica.enqueued[0]);
    await queue.drain();
    await flush();
    expect(leases).toBe(1);

    await runtime.discardPoisonIntents();
    await expect(replicaSync.resetLocalData({ discardPending: true }))
      .rejects.toThrow("rejected-batch repair in progress");
    needsBootstrap = true;
    replicaSync.onSeq(seqOf(9));
    await flush();
    expect(leases).toBe(1);

    lease.resolve();
    await flush();
    await replicaSync.idle();
    expect(leases).toBe(2);
    expect(queue.holds("poison")).toBe(false);
  });
});
