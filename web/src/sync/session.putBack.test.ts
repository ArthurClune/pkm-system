// @vitest-environment node
// What one page load kept and could not store, put back by the next: the
// real session, queue and worker handlers over one database and one
// localStorage that outlive the page loads.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../api/client";
import type { BatchId, BlockUid } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { OpBatch, OpsAck } from "../api/payloads";
import { applySnapshot, type Snapshot } from "../replica/apply";
import { createReplica, type Replica } from "../replica/client";
import { ReplicaUnusableError, RpcLifecycleError } from "../replica/errors";
import { allBatches, enqueueBatch } from "../replica/queue";
import { serveRpc, toPortLike } from "../replica/rpc";
import { sha256Hex } from "../replica/sha256";
import { openTestDb, type TestDb } from "../replica/testDb";
import { buildHandlers } from "../replica/workerHandlers";
import { batchIdOf, canonicalTitleOf, clientIdOf, defer, fakeUnstoredEnv,
         orderIdxOf, pageIdOf, pendingRowIdOf, rawTitleOf, seqOf, uidOf,
         type FakeUnstoredEnv } from "../test-helpers";
import type { PoisonEvent } from "./opQueue";
import { CLAIM_LIMIT_MS } from "./putBackFlow";
import { createSyncSession, type LocalBatch, type OutlineHooks,
         type SyncSession } from "./session";
import { createUnstoredStore, type UnstoredStore } from "./unstoredStore";

const LINE = uidOf("tuid-line");
const OTHER = uidOf("tuid-other");
const GEN = "gen-1";
const bid = (id: string): BatchId => batchIdOf(id);
// The real one, for the tests that hold the clock.
const later = setTimeout;
const turn = () => new Promise((done) => { later(done, 0); });

const blockRow = (uid: BlockUid, text: string, at: number) => ({
  uid, page_id: pageIdOf(1), parent_uid: null, order_idx: orderIdxOf(at), text,
  heading: null, view_type: null, collapsed: 0, created_at: 1, updated_at: 1,
  refs: [],
});
const SNAP: Snapshot = {
  generation: GEN, plain_space_title_canonicalization: false, seq: seqOf(5),
  pages: [{ id: pageIdOf(1), title: canonicalTitleOf("P"), created_at: 1,
            updated_at: 1 }],
  blocks: [blockRow(LINE, "one", 0), blockRow(OTHER, "two", 1)], sidebar: [],
};

/** An edit of `uid` by someone who saw `base` there. */
const typed = (uid: BlockUid, text: string, base: string): BlockOp =>
  ({ op: "update_text", uid, text, base_text_hash: sha256Hex(base) });

/** The server's side of the contract this feature rests on: one answer for
 * each batch_id, a conflict copy of the text that an edit made over other
 * text replaces, and nothing done for an edit to the text it has already. */
function fakeServer() {
  const texts = new Map<BlockUid, { text: string; changed: number; at: number }>([
    [LINE, { text: "one", changed: 5, at: 0 }], [OTHER, { text: "two", changed: 5, at: 1 }]]);
  const acks = new Map<BatchId, OpsAck>();
  const posts: OpBatch[] = [];
  const conflicts: string[] = [];
  const log: string[] = [];
  const refused = new Set<BatchId>();
  const server = {
    posts, conflicts, log, refused, head: 5,
    textOf: (uid: BlockUid) => texts.get(uid)?.text,
    /** Another device's edit. */
    edit(uid: BlockUid, text: string) {
      server.head += 1;
      texts.set(uid, { ...texts.get(uid)!, text, changed: server.head });
    },
    async post(body: OpBatch): Promise<OpsAck> {
      server.log.push(`post ${body.batch_id}`);
      server.posts.push(body);
      const stored = acks.get(body.batch_id);
      if (stored !== undefined) return stored;
      if (refused.has(body.batch_id)) {
        throw new ApiError(400, "/api/ops", "refused");
      }
      for (const op of body.ops) {
        if (op.op !== "update_text") continue;
        const { text } = texts.get(op.uid)!;
        if (op.text === text) continue;
        if (op.base_text_hash !== sha256Hex(text)) server.conflicts.push(text);
        server.edit(op.uid, op.text);
      }
      const ack = { ok: true, ts: 1, applied: body.ops.length, seq: seqOf(server.head) };
      acks.set(body.batch_id, ack);
      return ack;
    },
    async fetchJson(path: string): Promise<unknown> {
      const url = new URL(path, "http://x");
      server.log.push(url.pathname);
      const blocks = (since: number) => [...texts].filter(([, b]) => b.changed > since)
        .map(([uid, b]) => blockRow(uid, b.text, b.at));
      if (url.pathname === "/api/sync/snapshot") {
        return { ...SNAP, seq: seqOf(server.head), blocks: blocks(0) };
      }
      return { reset: false, generation: GEN, next_since: server.head,
               plain_space_title_canonicalization: false,
               latest_seq: server.head, pages: [], sidebar: [], tombstones: [],
               blocks: blocks(Number(url.searchParams.get("since"))) };
    },
  };
  return server;
}

let env: FakeUnstoredEnv;
let t: TestDb;
let server: ReturnType<typeof fakeServer>;
let ends: (() => void)[];
beforeEach(async () => {
  env = fakeUnstoredEnv();
  t = await openTestDb();
  applySnapshot(t.db, SNAP, 1);
  server = fakeServer();
  ends = [];
});
afterEach(async () => {
  ends.forEach((end) => end());
  await turn();
  t.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A page load that writes to its store and lives on until `die`. */
async function otherPage(name: string, write: (store: UnstoredStore) => void) {
  const owner = clientIdOf(name);
  const store = createUnstoredStore(env.tab(owner));
  await turn();
  write(store);
  return { die: () => env.kill(owner) };
}
const deadPage = async (name: string, write: (store: UnstoredStore) => void) =>
  (await otherPage(name, write)).die();
/** A batch with an entry, as a page with a replica at seq 5 keeps one. */
const keep = (id: string, ...ops: BlockOp[]) => (store: UnstoredStore) => {
  store.notePosition({ cursor: seqOf(5), generation: GEN });
  store.putBatch(bid(id), ops, null);
};
const refusedDraft = (id: string) => (store: UnstoredStore) => {
  store.putDraft(bid(id), { uid: LINE, text: "a [[bad#title]]", base: "one",
                            pageTitle: canonicalTitleOf("P") });
};

interface PageOptions {
  /** null: an environment with no replica. */
  over?: Partial<Replica> | null;
  /** The worker cannot open its database. */
  unusable?: boolean;
  isMounted?: () => boolean;
  retained?: readonly PoisonEvent[];
  /** What the answers about other page loads' locks wait for. */
  lockAnswer?: Promise<void>;
  showRefused?: OutlineHooks["showRefused"];
  onResync?: () => void;
}

/** A page load of the app, not started. */
async function page(name: string, options: PageOptions = {}) {
  const owner = clientIdOf(name);
  const tab = env.tab(owner);
  const unstored = createUnstoredStore({ ...tab, locks: {
    request: async (lock, asked, callback) => {
      if (asked.ifAvailable) await options.lockAnswer;
      return tab.locks.request(lock, asked, callback);
    } } });
  await turn();
  const channel = new MessageChannel();
  serveRpc(toPortLike(channel.port2), buildHandlers({ openDb: async () => {
    if (options.unusable) throw new Error("no opfs");
    return t.db;
  } }));
  const real = createReplica(toPortLike(channel.port1), () => {
    channel.port1.close();
    channel.port2.close();
  });
  const calls: string[] = [];
  const replica = { ...real, ...options.over };
  const { putBack } = replica;
  replica.putBack = (batches) => { calls.push("putBack"); return putBack(batches); };
  const told: LocalBatch[] = [];
  const reported = { resyncs: 0, pending: [] as number[],
                     unsent: [] as [number, number][] };
  const outlines = {
    track: vi.fn<OutlineHooks["track"]>(),
    trackLeftover: vi.fn<OutlineHooks["trackLeftover"]>(),
    hear: vi.fn<OutlineHooks["hear"]>(),
    forgetLeftovers: vi.fn<OutlineHooks["forgetLeftovers"]>(),
    attachReplay: vi.fn<OutlineHooks["attachReplay"]>(),
    retryPutOffReads: vi.fn<OutlineHooks["retryPutOffReads"]>(),
    hearPages: vi.fn<OutlineHooks["hearPages"]>(),
    showRefused: vi.fn<OutlineHooks["showRefused"]>(options.showRefused),
    repairSessions: async (onStable: () => void) => { onStable(); },
  };
  let minted = 0;
  const session: SyncSession = createSyncSession({
    replica: options.over === null ? null : replica,
    clientId: owner, fetchJson: (path) => server.fetchJson(path),
    queue: {
      post: (body) => server.post(body), unstored,
      newBatchId: () => bid(`${name}-${minted += 1}`),
      poisonStore: { read: () => [...options.retained ?? []], write: () => undefined },
    },
    outlines, isMounted: options.isMounted,
    report: {
      status: () => undefined, replicaState: () => undefined,
      problem: () => undefined,
      resync: () => {
        server.log.push("resync");
        reported.resyncs += 1;
        options.onResync?.();
      },
      pending: (n) => { reported.pending.push(n); },
      unsentInMemory: (lost, kept) => { reported.unsent.push([lost, kept]); },
    },
  });
  session.actions.subscribeLocal((batch) => { told.push(batch); });
  const end = () => { session.dispose(); void real.dispose(); };
  ends.push(end);
  return { session, replica, calls, told, reported, outlines, unstored,
           die: () => { env.kill(owner); end(); } };
}

const kept = (): string[] => Array.from({ length: env.storage.length },
  (_, i) => env.storage.key(i) ?? "")
  .filter((key) => key.startsWith("pkm.unstored.v1."))
  .map((key) => key.split(".").at(-1)!).sort();
/** The locks held on the entries of page loads other than `here`. */
const locksBut = (here: string): string[] => Object.keys(env.held())
  .map((name) => name.split(".").at(-1)!).filter((name) => name !== here);
const posted = () => server.posts.map((b) => b.batch_id);
const textHere = (uid: BlockUid) =>
  t.db.select("SELECT text FROM blocks WHERE uid = ?", ["text"], [uid])[0]?.text;
const never = () => new Promise<never>(() => undefined);

describe("at startup", () => {
  test("an edit its page load never stored is shown, told as a leftover and "
    + "posted once under its first id", async () => {
    const first = await page("first", { over: { enqueue: never } });
    await first.session.startup();
    first.session.actions.enqueue([typed(LINE, "one more", "one")]);
    first.die();
    expect(kept()).toEqual(["first-1"]);

    const next = await page("next");
    await next.session.startup();
    expect(textHere(LINE)).toBe("one more");
    expect(next.told).toMatchObject(
      [{ leftover: true, ops: [{ text: "one more" }] }]);
    expect(next.outlines.trackLeftover).toHaveBeenCalledTimes(1);
    expect(next.reported.pending.at(-1)).toBe(1);
    expect(kept()).toEqual([]);
    expect(locksBut("next")).toEqual([]);
    expect(server.posts).toEqual([]);
    next.reported.resyncs = 0;

    await next.session.onSocketStatus(true);
    expect(server.posts).toMatchObject([
      { batch_id: "first-1", seen_seq: 5, ops: [{ text: "one more" }] }]);
    expect(server.textOf(LINE)).toBe("one more");
    expect(next.reported.resyncs).toBe(1);
  });

  test("one that was stored though its page load never heard is posted once",
  async () => {
    const op = typed(LINE, "one more", "one");
    enqueueBatch(t.db, [op], 1, bid("b1"));
    await deadPage("dead", keep("b1", op));
    const next = await page("next");
    await next.session.startup();
    await next.session.onSocketStatus(true);
    expect(posted()).toEqual(["b1"]);
    expect(kept()).toEqual([]);
  });

  test("one the server has already leaves its newer text here", async () => {
    const op = typed(LINE, "one more", "one");
    await server.post({ client_id: clientIdOf("dead"), batch_id: bid("b1"),
                        ops: [op] });
    server.edit(LINE, "newer");
    await deadPage("dead", keep("b1", op));
    const next = await page("next");
    await next.session.startup();
    await next.session.onSocketStatus(true);
    expect(textHere(LINE)).toBe("newer");
    expect(server.textOf(LINE)).toBe("newer");
    expect(server.conflicts).toEqual([]);
  });

  test("an edit typed before the lock is granted goes second, and neither text "
    + "is lost", async () => {
    await deadPage("dead", keep("b1", typed(LINE, "old edit", "one")));
    const next = await page("next");
    const started = next.session.startup();
    next.session.actions.enqueue([typed(LINE, "new edit", "one")]);
    await started;
    await next.session.onSocketStatus(true);
    expect(posted()).toEqual(["b1", "next-1"]);
    expect(server.textOf(LINE)).toBe("new edit");
    expect(server.conflicts).toEqual(["old edit"]);
  });

  describe("a draft whose batch was stored without an entry, its page gone "
    + "before it heard", () => {
    const draftOf = (store: UnstoredStore) => {
      store.putDraft(bid("draft-1"), { uid: LINE, text: "one more",
        base: "one", pageTitle: canonicalTitleOf("P") });
    };

    test("is sent twice, which changes nothing", async () => {
      enqueueBatch(t.db, [typed(LINE, "one more", "one")], 1, bid("b1"));
      await deadPage("dead", draftOf);
      const next = await page("next");
      await next.session.startup();
      await next.session.onSocketStatus(true);
      expect(posted()).toEqual(["b1", "draft-1"]);
      expect(server.textOf(LINE)).toBe("one more");
      expect(server.conflicts).toEqual([]);
      expect(kept()).toEqual([]);
    });

    test("wins over a later edit stored by then, whose text is in a conflict "
      + "copy", async () => {
      enqueueBatch(t.db, [typed(LINE, "one more", "one")], 1, bid("b1"));
      enqueueBatch(t.db, [typed(LINE, "one more line", "one more")], 2, bid("b2"));
      await deadPage("dead", draftOf);
      const next = await page("next");
      await next.session.startup();
      await next.session.onSocketStatus(true);
      expect(posted()).toEqual(["b1", "b2", "draft-1"]);
      expect(server.textOf(LINE)).toBe("one more");
      expect(server.conflicts).toEqual(["one more line"]);
    });
  });

  test("an edit of a line changed since gives a conflict copy", async () => {
    await deadPage("dead", keep("b1", typed(LINE, "typed here", "one")));
    server.edit(LINE, "typed there");
    // This replica has seen the other text already.
    applySnapshot(t.db, { ...SNAP, seq: seqOf(6),
      blocks: [blockRow(LINE, "typed there", 0), blockRow(OTHER, "two", 1)] }, 1);
    const next = await page("next");
    await next.session.startup();
    await next.session.onSocketStatus(true);
    expect(server.textOf(LINE)).toBe("typed here");
    expect(server.conflicts).toEqual(["typed there"]);
    expect(textHere(LINE)).toBe("typed here");
  });

  // By seen_seq the server tells a create made before its page was deleted.
  test("an edit says how much its own page load had seen, not this one",
  async () => {
    await deadPage("dead", (store) => {
      store.notePosition({ cursor: seqOf(3), generation: GEN });
      store.putBatch(bid("b1"), [{ op: "create_page",
                                   page_title: rawTitleOf("Gone") }], null);
    });
    const next = await page("next");
    await next.session.startup();
    await next.session.onSocketStatus(true);
    expect(server.posts).toMatchObject([{ batch_id: "b1", seen_seq: 3 }]);
  });

  test("a batch refused before the reload is marked before its row moves, so "
    + "it is not posted again", async () => {
    const refused = typed(OTHER, "bad", "two");
    enqueueBatch(t.db, [refused], 1, bid("b2"));
    const [{ id }] = allBatches(t.db);
    await deadPage("dead", (store) => {
      keep("b1", typed(LINE, "one more", "one"))(store);
      keep("b2", refused)(store);
    });
    const next = await page("next", { retained: [
      { id, batch_id: bid("b2"), ops: [refused], status: 400, message: "no" }] });
    await next.session.startup();
    await next.session.onSocketStatus(true);
    await vi.waitFor(() => { expect(posted()).toEqual(["b1"]); });
    await next.session.queue.drain();
    expect(posted()).toEqual(["b1"]);
    expect(allBatches(t.db)).toEqual([]);
  });

  test("a mark that fails holds up neither the put-back nor the edits behind "
    + "it", async () => {
    await deadPage("dead", keep("b1", typed(LINE, "one more", "one")));
    const next = await page("next", {
      over: { markPoisoned: async () => { throw new Error("mark failed"); } },
      retained: [{ id: pendingRowIdOf(9), batch_id: bid("gone"), ops: [],
                   status: 400, message: "no" }],
    });
    void next.session.startup();
    const own = next.session.actions.enqueue([typed(OTHER, "two more", "two")]);
    await own.settled;
    expect(allBatches(t.db).map((b) => b.batch_id)).toEqual(["b1", "next-1"]);
  });

  test("when the replica does not answer in time the entries stay and startup "
    + "finishes", async () => {
    await deadPage("dead", keep("b1", typed(LINE, "one more", "one")));
    const next = await page("next", { over: { putBack: async () => {
      throw new RpcLifecycleError("timeout", "timed out");
    } } });
    const logged = vi.spyOn(console, "error").mockReturnValue();
    await next.session.startup();
    expect(logged.mock.calls).toEqual(
      [[expect.any(String), expect.objectContaining({ message: "timed out" })]]);
    expect(next.session.replicaState().mode).toBe("ready");
    expect(kept()).toEqual(["b1"]);
    await turn();
    expect(locksBut("next")).toEqual([]);
    expect(server.log).not.toContain("/api/sync/snapshot");
  });

  test("one the replica fails to store goes out at a later page load, behind "
    + "the edit made since, and neither text is lost", async () => {
    await deadPage("dead", keep("b1", typed(LINE, "old edit", "one")));
    const next = await page("next", { over: { putBack: async () => {
      throw new Error("disk full");
    } } });
    vi.spyOn(console, "error").mockReturnValue();
    await next.session.startup();
    const edit = next.session.actions.enqueue([typed(OTHER, "new edit", "two")]);
    await edit.settled;
    await next.session.onSocketStatus(true);
    await edit.delivered;
    expect(posted()).toEqual(["next-1"]);
    expect(kept()).toEqual(["b1"]);
    next.die();

    const last = await page("last");
    await last.session.startup();
    await last.session.onSocketStatus(true);
    expect(posted()).toEqual(["next-1", "b1"]);
    expect([server.textOf(LINE), server.textOf(OTHER)]).toEqual(["old edit", "new edit"]);
    expect(server.conflicts).toEqual([]);
    expect(kept()).toEqual([]);
  });

  test("a second startup puts nothing back again", async () => {
    await deadPage("dead", keep("b1", typed(LINE, "one more", "one")));
    const next = await page("next");
    await Promise.all([next.session.startup(), next.session.startup()]);
    expect(next.calls).toEqual(["putBack"]);
  });

  test("the position is noted for the entries this page load makes", async () => {
    const next = await page("next", { over: { enqueue: never } });
    await next.session.startup();
    server.edit(LINE, "newer");
    await next.session.onSocketStatus(true);
    next.session.onSeq({ type: "seq", seq: seqOf(6) });
    await vi.waitFor(() => { expect(textHere(LINE)).toBe("newer"); });
    await turn();
    next.session.actions.enqueue([typed(LINE, "more", "newer")]);
    next.die();
    const after = await page("after");
    const [claim] = await after.unstored.claimEarlier();
    expect(claim.entries).toMatchObject(
      [{ seen: { cursor: 6, generation: GEN } }]);
  });
});

describe.each([
  ["no replica here", { over: null }],
  ["a replica that cannot be opened", { unusable: true }],
] satisfies [string, PageOptions][])("with %s", (_what, options) => {
  test("what a page load with a replica left is not touched", async () => {
    await deadPage("dead", keep("b1", typed(LINE, "one more", "one")));
    const next = await page("next", options);
    await next.session.startup();
    await next.session.onSocketStatus(true);
    await turn();
    expect(posted()).toEqual([]);
    expect(kept()).toEqual(["b1"]);
    expect(locksBut("next")).toEqual([]);
  });

  test("what one with a replica leaves goes to its next page load at once, "
    + "though this one has heard of it and its changes are held", async () => {
    const tab = await otherPage("tab", keep("b1", typed(LINE, "one more", "one")));
    const next = await page("next", options);
    await next.session.startup();
    await next.session.onSocketStatus(true);
    next.session.queue.pause("poison");
    tab.die();
    const reloaded = await page("reloaded");
    await reloaded.session.startup();
    expect(kept()).toEqual([]);
    await reloaded.session.onSocketStatus(true);
    expect(posted()).toEqual(["b1"]);
  });

  test("what one without left is posted from the lane, then the views refetch",
  async () => {
    await deadPage("dead", (store) => {
      store.noReplica();
      keep("b1", typed(LINE, "one more", "one"))(store);
    });
    const next = await page("next", options);
    await next.session.startup();
    await next.session.onSocketStatus(true);
    await vi.waitFor(() => { expect(kept()).toEqual([]); });
    await turn();
    expect(posted()).toEqual(["b1"]);
    expect(next.told).toEqual([]);
    expect(next.reported.unsent.at(-1)).toEqual([0, 0]);
    expect(next.reported.unsent).toContainEqual([0, 1]);
    expect(server.log.filter((e) => /post|resync/.test(e)))
      .toEqual(["post b1", "resync"]);
    expect(locksBut("next")).toEqual([]);
  });
});

describe("from a page load that ends later", () => {
  /** `next` connected, beside a tab that has kept `b1`. */
  async function beside(options: PageOptions = {}, ...ops: BlockOp[]) {
    const tab = await otherPage("tab", keep("b1",
      ...ops.length > 0 ? ops : [typed(LINE, "one more", "one")]));
    const next = await page("next", options);
    await next.session.startup();
    await next.session.onSocketStatus(true);
    expect(next.calls).toEqual([]);
    expect(posted()).toEqual([]);
    server.log.length = 0;
    next.reported.resyncs = 0;
    return { tab, next };
  }

  test("its text is stored, posted, pulled and then shown by a last refetch",
  async () => {
    const { tab, next } = await beside();
    tab.die();
    await vi.waitFor(() => { expect(next.reported.resyncs).toBe(2); });
    await turn();
    expect(server.log.filter((e) => e !== "resync"))
      .toEqual(["post b1", "/api/sync/changes"]);
    expect(server.log.at(-1)).toBe("resync");
    expect(next.told).toEqual([]);
    expect(next.outlines.trackLeftover).not.toHaveBeenCalled();
    expect(kept()).toEqual([]);
    expect(locksBut("next")).toEqual([]);
    expect(textHere(LINE)).toBe("one more");
  });

  test("offline, the views read it from the replica at once", async () => {
    const read: unknown[] = [];
    const { tab, next } = await beside({
      onResync: () => { read.push(textHere(LINE)); } });
    await next.session.onSocketStatus(false);
    read.length = 0;
    tab.die();
    await vi.waitFor(() => { expect(read).toEqual(["one more"]); });
    await turn();
    expect(server.log).toEqual(["resync"]);
  });

  test("one the server had already ends as the server's text, though no "
    + "window is due", async () => {
    const op = typed(LINE, "one more", "one");
    const { tab, next } = await beside({}, op);
    await server.post({ client_id: clientIdOf("tab"), batch_id: bid("b1"),
                        ops: [op] });
    server.edit(LINE, "newer");
    next.session.onSeq({ type: "seq", seq: seqOf(server.head) });
    await vi.waitFor(() => { expect(textHere(LINE)).toBe("newer"); });
    tab.die();
    await vi.waitFor(() => { expect(next.reported.resyncs).toBe(2); });
    expect(posted()).toEqual(["b1", "b1"]);
    expect(textHere(LINE)).toBe("newer");
  });

  test("a claim it cannot finish gives the lock back and refetches nothing",
  async () => {
    const { tab, next } = await beside({ over: {
      putBack: async () => { throw new Error("SQLITE_IOERR"); } } });
    const logged = vi.spyOn(console, "error").mockReturnValue();
    tab.die();
    await vi.waitFor(() => { expect(next.calls).toEqual(["putBack"]); });
    await turn();
    expect(logged.mock.calls).toEqual(
      [[expect.any(String), new Error("SQLITE_IOERR")]]);
    expect(locksBut("next")).toEqual([]);
    expect(kept()).toEqual(["b1"]);
    expect(next.reported.resyncs).toBe(0);
  });

  test("one that is refused by the server goes the way of any refused batch",
  async () => {
    server.refused.add(bid("b1"));
    const { tab, next } = await beside();
    tab.die();
    await vi.waitFor(() => {
      expect(next.session.problem()).toMatchObject(
        { kind: "rejected-batch", repair: "repaired" });
    });
    expect(allBatches(t.db)).toEqual([]);
    expect(kept()).toEqual([]);
    expect(textHere(LINE)).toBe("one");
  });

  test("it waits for a poison claim, and is put back at its release",
  async () => {
    const { tab, next } = await beside();
    next.session.queue.pause("poison");
    tab.die();
    await turn();
    await turn();
    expect(next.calls).toEqual([]);
    next.session.queue.resume("poison");
    await vi.waitFor(() => { expect(posted()).toEqual(["b1"]); });
  });
});

describe.each([
  ["succeeds", async () => server.fetchJson("/api/sync/snapshot")],
  ["fails", async () => { throw new Error("offline"); }],
])("a page load that ends during a recovery", (how, answer) => {
  test(`is put back once the recovery ${how}, and holds up no edit`,
  async () => {
    const tab = await otherPage("tab",
      keep("b1", typed(LINE, "one more", "one")));
    const next = await page("next");
    await next.session.startup();
    await next.session.onSocketStatus(true);
    const snapshot = defer<void>();
    const { fetchJson } = server;
    server.fetchJson = async (path) => {
      if (!path.startsWith("/api/sync/snapshot")) return fetchJson(path);
      await snapshot.promise;
      return answer();
    };
    const run = next.session.replicaSync!.rebaseAuthoritative("poison")
      .catch((error: unknown) => error);
    await vi.waitFor(() => {
      expect(next.session.queue.holds("recovery")).toBe(true); });
    tab.die();
    await turn();
    await turn();
    expect(next.calls).toEqual([]);
    server.fetchJson = fetchJson;
    snapshot.resolve();
    await run;
    await vi.waitFor(() => { expect(posted()).toEqual(["b1"]); });
    await vi.waitFor(() => { expect(locksBut("next")).toEqual([]); });
    expect(server.textOf(LINE)).toBe("one more");
  });
});

describe("when the locks do not answer at startup", () => {
  /** A dead page's edit, and a started page load whose lock query waits. */
  async function unanswered() {
    await deadPage("dead", keep("b1", typed(LINE, "one more", "one")));
    const answer = defer<void>();
    const next = await page("next", { lockAnswer: answer.promise });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let started = false;
    void next.session.startup().then(() => { started = true; });
    const own = next.session.actions.enqueue([typed(OTHER, "two more", "two")]);
    void next.session.onSocketStatus(true);
    await turn();
    expect(started).toBe(false);
    const warned = vi.spyOn(console, "warn").mockReturnValue();
    vi.advanceTimersByTime(CLAIM_LIMIT_MS);
    expect(warned).toHaveBeenCalledTimes(1);
    return { next, own, answer };
  }
  /** Once `check` holds, by the real clock. */
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await turn();
    expect(check()).toBe(true);
  };

  test("startup goes on without: this page load's edit is stored, posted and "
    + "counted", async () => {
    const { next, own } = await unanswered();
    await expect(own.settled).resolves.toMatchObject({ status: "persisted" });
    await until(() => posted().length > 0);
    expect(posted()).toEqual(["next-1"]);
    expect(next.session.replicaState().mode).toBe("ready");
    await until(() => next.reported.pending.at(-1) === 0);
    expect(next.reported.pending).toContain(1);
    expect(next.calls).toEqual([]);
    expect(kept()).toEqual(["b1"]);
  });

  test("an answer after the limit is put back once, pulled and shown",
  async () => {
    const { next, answer } = await unanswered();
    await until(() => next.reported.resyncs > 0);
    server.log.length = 0;
    next.reported.resyncs = 0;
    answer.resolve();
    await until(() => next.reported.resyncs > 1);
    expect(next.calls).toEqual(["putBack"]);
    expect(server.log.filter((e) => e !== "resync"))
      .toEqual(["post b1", "/api/sync/changes"]);
    expect(server.log.at(-1)).toBe("resync");
    expect(textHere(LINE)).toBe("one more");
    expect(kept()).toEqual([]);
    await turn();
    expect(locksBut("next")).toEqual([]);
  });

  test("an answer after the session has ended is given back", async () => {
    const { next, answer } = await unanswered();
    next.session.dispose();
    answer.resolve();
    await turn();
    await turn();
    expect(next.calls).toEqual([]);
    expect(kept()).toContain("b1");
    expect(locksBut("next")).toEqual([]);
  });
});

describe("a draft with a title the server refuses", () => {
  test("is shown, and keeps its entry until it is dismissed", async () => {
    await deadPage("dead", refusedDraft("d1"));
    const next = await page("next");
    await next.session.startup();
    await next.session.onSocketStatus(true);
    expect(posted()).toEqual([]);
    expect(next.outlines.showRefused).toHaveBeenCalledTimes(1);
    const [shown, forget] = next.outlines.showRefused.mock.calls[0];
    expect(shown).toMatchObject({ text: "a [[bad#title]]", pageTitle: "P" });
    expect(kept()).toEqual(["d1"]);
    expect(locksBut("next")).toEqual(["dead"]);
    forget();
    expect(kept()).toEqual([]);
    await turn();
    expect(locksBut("next")).toEqual([]);
  });

  test("one that cannot be shown gives the lock back", async () => {
    await deadPage("dead", refusedDraft("d1"));
    const next = await page("next", {
      showRefused: () => { throw new Error("no notice"); } });
    const logged = vi.spyOn(console, "error").mockReturnValue();
    await next.session.startup();
    expect(logged).toHaveBeenCalledTimes(1);
    await turn();
    expect(next.session.replicaState().mode).toBe("ready");
    expect(locksBut("next")).toEqual([]);
    expect(kept()).toEqual(["d1"]);
  });
});

/** Two tabs that end, the first of which has to let the second go ahead: a
 * poison claim comes while it is in line behind an edit. */
async function firstLosesItsTurn(
  ...writes: [(store: UnstoredStore) => void, (store: UnstoredStore) => void]
) {
  const first = await otherPage("first", writes[0]);
  const second = await otherPage("second", writes[1]);
  const stored = defer<void>();
  const next = await page("next");
  const { enqueue } = next.replica;
  next.replica.enqueue = async (...args) => {
    await stored.promise;
    return enqueue(...args);
  };
  await next.session.startup();
  await next.session.onSocketStatus(true);
  next.session.actions.enqueue([typed(OTHER, "two more", "two")]);
  first.die();
  await turn();
  next.session.queue.pause("poison");
  second.die();
  await turn();
  stored.resolve();
  await turn();
  await turn();
  expect(next.calls).toEqual([]);
  next.session.queue.resume("poison");
  await vi.waitFor(() => { expect(next.calls).toHaveLength(2); });
  await turn();
  return next;
}

test("two tabs' refused drafts are both shown, whichever is put back first",
async () => {
  const next = await firstLosesItsTurn(refusedDraft("d1"), refusedDraft("d2"));
  const shown = next.outlines.showRefused.mock.calls;
  expect(shown.map(([draft]) => draft.id)).toEqual(["d2", "d1"]);
  expect(kept()).toEqual(["d1", "d2"]);
  expect(locksBut("next").sort()).toEqual(["first", "second"]);
  shown.forEach(([, forget]) => { forget(); });
  await turn();
  expect(kept()).toEqual([]);
  expect(locksBut("next")).toEqual([]);
});

describe("one of two drafts that cannot be shown", () => {
  const showRefused: OutlineHooks["showRefused"] = ({ id }) => {
    if (id === bid("d1")) throw new Error("no notice");
  };

  test("the other is shown, and the lock goes back when it is dismissed",
  async () => {
    await deadPage("dead", (store) => {
      refusedDraft("d1")(store);
      refusedDraft("d2")(store);
    });
    const next = await page("next", { showRefused });
    const logged = vi.spyOn(console, "error").mockReturnValue();
    await next.session.startup();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(next.outlines.showRefused).toHaveBeenCalledTimes(2);
    await turn();
    expect(locksBut("next")).toEqual(["dead"]);
    next.outlines.showRefused.mock.calls[1][1]();
    await turn();
    expect(kept()).toEqual(["d1"]);
    expect(locksBut("next")).toEqual([]);
  });

  test("a batch beside it in the lane is delivered under the lock, then the "
    + "views refetch", async () => {
    await deadPage("dead", (store) => {
      store.noReplica();
      keep("b1", typed(LINE, "one more", "one"))(store);
      refusedDraft("d1")(store);
    });
    const next = await page("next", { unusable: true, showRefused });
    vi.spyOn(console, "error").mockReturnValue();
    await next.session.startup();
    await turn();
    expect(locksBut("next")).toEqual(["dead"]);
    await next.session.onSocketStatus(true);
    await vi.waitFor(() => { expect(posted()).toEqual(["b1"]); });
    await vi.waitFor(() => { expect(locksBut("next")).toEqual([]); });
    expect(kept()).toEqual(["d1"]);
    await vi.waitFor(() => { expect(server.log.at(-1)).toBe("resync"); });
  });
});

describe("when the session ends first", () => {
  const nothingTaken = async () => {
    await turn();
    await turn();
    expect(locksBut("next")).toEqual([]);
    expect(kept()).toEqual(["b1"]);
  };
  const deadEdit = () =>
    deadPage("dead", keep("b1", typed(LINE, "one more", "one")));

  test("as the claims are asked for", async () => {
    await deadEdit();
    const next = await page("next");
    void next.session.startup();
    next.session.dispose();
    await nothingTaken();
    expect(next.calls).toEqual([]);
  });

  test("while the marks are out", async () => {
    await deadEdit();
    const mark = defer<{ pending: number; matched: boolean }>();
    const next = await page("next", {
      over: { markPoisoned: () => mark.promise },
      retained: [{ id: pendingRowIdOf(9), batch_id: bid("gone"), ops: [],
                   status: 400, message: "no" }],
    });
    void next.session.startup();
    await turn();
    expect(locksBut("next")).toEqual(["dead"]);
    next.session.dispose();
    await nothingTaken();
    mark.resolve({ pending: 0, matched: false });
    await nothingTaken();
    expect(next.calls).toEqual([]);
  });

  test("while the replica stores them", async () => {
    await deadEdit();
    const next = await page("next", { over: { putBack: never } });
    void next.session.startup();
    await vi.waitFor(() => { expect(next.calls).toEqual(["putBack"]); });
    next.session.dispose();
    await nothingTaken();
  });

  test("while they wait in the lane", async () => {
    await deadPage("dead", (store) => {
      store.noReplica();
      keep("b1", typed(LINE, "one more", "one"))(store);
    });
    const next = await page("next", { unusable: true });
    await next.session.startup();
    expect(locksBut("next")).toEqual(["dead"]);
    next.session.dispose();
    await nothingTaken();
    expect(posted()).toEqual([]);
  });

  test("while a later claim waits for a poison repair, and no more are heard",
  async () => {
    const tab = await otherPage("tab",
      keep("b1", typed(LINE, "one more", "one")));
    const next = await page("next");
    await next.session.startup();
    next.session.queue.pause("poison");
    tab.die();
    await turn();
    expect(locksBut("next")).toEqual(["tab"]);
    next.session.dispose();
    await nothingTaken();
    const late = await otherPage("late", keep("b2", typed(OTHER, "x", "two")));
    late.die();
    await turn();
    expect(locksBut("next")).toEqual([]);
  });

  test("with a refused draft shown: the lock goes back, the text stays",
  async () => {
    await deadPage("dead", refusedDraft("b1"));
    const next = await page("next");
    await next.session.startup();
    next.session.dispose();
    await nothingTaken();
  });

  test("unmounted, though not yet disposed, it shows and refetches nothing",
  async () => {
    await deadPage("dead", refusedDraft("b1"));
    let mounted = true;
    const reply = defer<{ pending: number }>();
    const next = await page("next", {
      isMounted: () => mounted, over: { putBack: () => reply.promise } });
    void next.session.startup();
    await vi.waitFor(() => { expect(next.calls).toEqual(["putBack"]); });
    expect(locksBut("next")).toEqual(["dead"]);
    mounted = false;
    reply.resolve({ pending: 0 });
    await nothingTaken();
    expect(next.outlines.showRefused).not.toHaveBeenCalled();
  });
});

test("a session whose store holds nothing of another's asks for no lock",
async () => {
  const next = await page("next");
  await next.session.startup();
  await next.session.onSocketStatus(true);
  expect(next.calls).toEqual([]);
  expect(locksBut("next")).toEqual([]);
});

test("an unusable replica is told by the put-back as by any other call",
async () => {
  await deadPage("dead", keep("b1", typed(LINE, "one more", "one")));
  const next = await page("next", { over: { putBack: async () => {
    throw new ReplicaUnusableError("gone");
  } } });
  await next.session.startup();
  expect(next.session.replicaState().mode).toBe("no-replica");
  expect(kept()).toEqual(["b1"]);
});
