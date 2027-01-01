// @vitest-environment node
// A session over the real worker handlers and a real SQLite database: what
// becomes of a batch that the server refuses after a reset of local data has
// dropped its row.
import { afterEach, expect, test } from "vitest";
import { ApiError } from "../api/client";
import type { BatchId } from "../api/brands";
import type { OpBatch, OpsAck } from "../api/payloads";
import { createReplica, type Replica } from "../replica/client";
import { serveRpc, toPortLike } from "../replica/rpc";
import { openRawTestDb } from "../replica/testDb";
import { buildHandlers } from "../replica/workerHandlers";
import { batchIdOf, clientIdOf, defer, seqOf, uidOf } from "../test-helpers";
import { createSyncSession, type SyncSession } from "./session";

const sessions: SyncSession[] = [];
afterEach(() => { sessions.splice(0).forEach((s) => { s.dispose(); }); });

const turns = async (): Promise<void> => {
  for (let i = 0; i < 40; i += 1) {
    await new Promise((done) => { setTimeout(done, 0); });
  }
};

/** A connected page whose first poison mark fails. Each POST waits for
 * `answer`. */
async function connected() {
  const t = await openRawTestDb();
  const { port1, port2 } = new MessageChannel();
  serveRpc(toPortLike(port2), buildHandlers({ openDb: async () => t.db }));
  const real = createReplica(toPortLike(port1));
  let marks = 0;
  const replica: Replica = {
    ...real,
    markPoisoned: async (...args) => {
      marks += 1;
      const first = marks === 1;
      // Behind whatever holds the worker, as the mark itself would be.
      await real.pendingCount();
      if (first) throw new Error("SQLITE_BUSY: database is locked");
      return real.markPoisoned(...args);
    },
  };
  const server = { generation: "g1" };
  const posts = new Map<BatchId, ReturnType<typeof defer<OpsAck>>>();
  let minted = 0;
  const session = createSyncSession({
    replica, clientId: clientIdOf("dropped-row"),
    fetchJson: async (path) => path.startsWith("/api/sync/snapshot")
      ? { generation: server.generation, seq: 5, pages: [], blocks: [], sidebar: [],
          plain_space_title_canonicalization: false }
      : { reset: false, generation: server.generation, next_since: 5, latest_seq: 5,
          plain_space_title_canonicalization: false,
          pages: [], blocks: [], sidebar: [], tombstones: [] },
    queue: {
      post: (body: OpBatch) => {
        const waiting = defer<OpsAck>();
        posts.set(body.batch_id, waiting);
        return waiting.promise;
      },
      poisonStore: { read: () => [], write: () => undefined },
      newBatchId: () => batchIdOf(`b${minted += 1}`),
    },
    outlines: {
      track: () => undefined, trackLeftover: () => undefined, hear: () => undefined,
      hearPages: () => undefined, forgetLeftovers: () => undefined,
      showRefused: () => undefined, attachReplay: () => undefined,
      retryPutOffReads: () => undefined,
      repairSessions: async (onStable) => { onStable(); },
    },
    report: {
      status: () => undefined, replicaState: () => undefined, problem: () => undefined,
      resync: () => undefined, pending: () => undefined, unsentInMemory: () => undefined,
    },
  });
  sessions.push(session);
  await session.startup();
  await session.onSocketStatus(true);
  const edit = async (): Promise<void> => {
    await session.actions.enqueue([{ op: "delete", uid: uidOf("uid_gone") }]).settled;
    await turns();
  };
  const refuse = async (id: string): Promise<void> => {
    posts.get(batchIdOf(id))!.reject(new ApiError(400, "/api/ops", "bad batch"));
    await turns();
  };
  return { session, replica: real, server, edit, refuse, posts: () => [...posts.keys()] };
}

test("a refused batch whose row is gone goes with the repair of the next", async () => {
  const { session, replica, server, edit, refuse, posts } = await connected();
  await edit();
  await session.actions.resetReplica(true);
  await edit();
  // Another generation, so the next pull takes a recovery, which sends b2.
  server.generation = "g2";
  session.replicaSync?.onSeq(seqOf(6));
  await turns();
  expect(posts()).toEqual(["b1", "b2"]);
  await refuse("b1");
  expect(session.queue.holds("poison")).toBe(true);
  await refuse("b2");

  expect(session.queue.holds("poison")).toBe(false);
  expect(session.queue.poisonMarkIntents()).toEqual([]);
  expect(session.problem()).toMatchObject({ repair: "repaired", event: { batch_id: "b2" } });
  expect(await replica.pendingBatches()).toEqual([]);
  await edit();
  expect(posts()).toEqual(["b1", "b2", "b3"]);
});
