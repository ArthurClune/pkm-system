import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../api/client";
import type { BlockOp } from "../api/ops";
import type { OpBatch, OpsAck } from "../api/payloads";
import { MAX_BLOCK_TEXT_CHARS } from "../grammar/textLimits";
import type { PendingBatch, Replica } from "../replica/client";
import { ReplicaError, ReplicaUnusableError, RpcLifecycleError }
  from "../replica/errors";
import { LEASE_EXPIRED } from "../replica/recoveryLease";
import { batchIdOf, canonicalTitleOf, clientIdOf, defer, fakeUnstoredEnv, pendingRowIdOf,
         rawTitleOf, seqOf, uidOf } from "../test-helpers";
import type { ClientRuntime, ClientRuntimeDeps } from "./clientRuntime";
import { memReplica } from "./memReplica";
import { PAST_ANY_HEAD } from "./pageFeed";
import type { PoisonEvent } from "./opQueue";
import { ResetBlockedError, STALL_AFTER_FAILURES,
         type ReplicaState } from "./replicaSync";
import { createSyncSession, type LocalBatch, type OutlineHooks,
         type SyncSession, type SyncSessionDeps } from "./session";
import type { WsBatch } from "./socket";
import type { SyncEvent, SyncProblem, SyncStatus } from "./syncState";
import { entryKey, parseEntry } from "./unstoredCore";
import { createUnstoredStore, type UnstoredStore } from "./unstoredStore";

// One log for the replica's calls, the runtime's and the fakes', so a test
// can read their relative order.
const trace = vi.hoisted(() => ({ log: [] as string[] }));

vi.mock("./clientRuntime", async (importOriginal) => {
  const real = await importOriginal<typeof import("./clientRuntime")>();
  return {
    ...real,
    createClientRuntime: (deps: ClientRuntimeDeps): ClientRuntime => {
      const runtime = real.createClientRuntime(deps);
      return {
        ...runtime,
        startup: () => {
          trace.log.push("runtime.startup");
          return runtime.startup();
        },
        startupRun: () => runtime.startupRun().then(() => {
          trace.log.push("runtime.startupRun settled");
        }),
        retryFailedRepair: () => {
          trace.log.push("runtime.retryFailedRepair");
          return runtime.retryFailedRepair();
        },
        dispose: () => {
          trace.log.push("runtime.dispose");
          runtime.dispose();
        },
      };
    },
  };
});

const SESSION_CLIENT = clientIdOf("session-test");
const SNAPSHOT = { generation: "g1", seq: 5, pages: [], blocks: [], sidebar: [] };
const feed = (latest: number) => ({
  reset: false, generation: "g1", next_since: latest, latest_seq: latest,
  pages: [], blocks: [], sidebar: [], tombstones: [],
});

const op = (rawUid: string): BlockOp => ({ op: "delete", uid: uidOf(rawUid) });
/** Refused before it is stored: the queue raises a desync for it. */
const overLimit = (): BlockOp => ({
  op: "update_text", uid: uidOf("aaaaaaaa"),
  text: "x".repeat(MAX_BLOCK_TEXT_CHARS + 1),
});
const leftover = (n: number): PendingBatch => ({
  id: pendingRowIdOf(n), batch_id: batchIdOf(`left-${n}`),
  ops: [op("bbbbbbbb")], poisoned: false,
});

/** The replica's calls, logged to the trace. A changes window moves the
 * cursor to its next_since, as the real worker does. */
function loggingReplica(over: Partial<Replica> = {}) {
  const replica = memReplica();
  const { pendingCount, init, poisonedBatches, applySnapshot } = replica;
  const logged: Partial<Replica> = {
    pendingCount: () => { trace.log.push("pendingCount"); return pendingCount(); },
    init: () => { trace.log.push("init"); return init(); },
    poisonedBatches: () => {
      trace.log.push("poisonedBatches");
      return poisonedBatches();
    },
    applySnapshot: (snapshot, ids) => {
      trace.log.push("applySnapshot");
      return applySnapshot(snapshot, ids);
    },
    applyChanges: async (changes) => {
      trace.log.push("applyChanges");
      return { status: "applied", cursor: changes.next_since };
    },
  };
  return Object.assign(replica, logged, over);
}

/** A replica no previous session bootstrapped: start() needs the snapshot. */
const emptyInit: Replica["init"] = async () => {
  trace.log.push("init");
  return { empty: true, cursor: seqOf(0), generation: null, schemaMismatch: false,
           pendingBatches: [], plainSpaceTitleCanonicalization: false };
};

interface Reported {
  statuses: SyncStatus[];
  modes: ReplicaState[];
  problems: (SyncProblem | undefined)[];
  resyncs: number;
  pending: number[];
  /** Lane entries without a copy on the device, and with one. */
  unsent: [lost: number, kept: number][];
  events: SyncEvent[];
}

interface RigOptions {
  replica?: Replica | null;
  /** The server's answer to one POST; the default acks it. */
  answer?: (body: OpBatch) => OpsAck;
  isMounted?: () => boolean;
  retryBaseMs?: number;
  repairSessions?: OutlineHooks["repairSessions"];
  /** The mark intents a previous page load left; none by default. */
  retained?: readonly PoisonEvent[];
  unstored?: UnstoredStore;
}

const sessions: SyncSession[] = [];

function rig(options: RigOptions = {}) {
  const posts: OpBatch[] = [];
  const server = { offline: false, changesFail: false, posts };
  const fetchJson: SyncSessionDeps["fetchJson"] = async (path) => {
    trace.log.push(path.endsWith(PAST_ANY_HEAD) ? "fetch the feed's head"
      : `fetch ${path.split("?")[0]}`);
    if (server.offline) throw new TypeError("Failed to fetch");
    if (path.startsWith("/api/sync/snapshot")) return SNAPSHOT;
    if (path.startsWith("/api/sync/changes")) {
      if (server.changesFail) throw new ApiError(500, path);
      return path.endsWith(`since=${PAST_ANY_HEAD}`)
        ? { ...feed(5), reset: true, next_since: 0 } : feed(5);
    }
    throw new Error(`unexpected fetch ${path}`);
  };
  const post = async (body: OpBatch): Promise<OpsAck> => {
    trace.log.push("post");
    server.posts.push(body);
    return options.answer?.(body)
      ?? { ok: true, ts: 1, applied: body.ops.length, seq: seqOf(6) };
  };
  let minted = 0;
  const reported: Reported = {
    statuses: [], modes: [], problems: [], resyncs: 0, pending: [], unsent: [],
    events: [],
  };
  const outlines = {
    track: vi.fn<OutlineHooks["track"]>(),
    trackLeftover: vi.fn<OutlineHooks["trackLeftover"]>(),
    showRefused: vi.fn<OutlineHooks["showRefused"]>(),
    hear: vi.fn<OutlineHooks["hear"]>(),
    forgetLeftovers: vi.fn<OutlineHooks["forgetLeftovers"]>(),
    hearPages: vi.fn<OutlineHooks["hearPages"]>(),
    attachReplay: vi.fn<OutlineHooks["attachReplay"]>(),
    retryPutOffReads: vi.fn<OutlineHooks["retryPutOffReads"]>(),
    repairSessions: vi.fn<OutlineHooks["repairSessions"]>(
      options.repairSessions ?? (async (onStable) => {
        trace.log.push("repairSessions");
        onStable();
      })),
  };
  const session = createSyncSession({
    replica: options.replica === undefined ? loggingReplica() : options.replica,
    clientId: SESSION_CLIENT,
    fetchJson,
    queue: {
      post,
      poisonStore: { read: () => [...(options.retained ?? [])], write: () => undefined },
      newBatchId: () => { minted += 1; return batchIdOf(`batch-${minted}`); },
      unstored: options.unstored,
    },
    retryBaseMs: options.retryBaseMs,
    outlines,
    isMounted: options.isMounted,
    report: {
      status: (s) => { reported.statuses.push(s); },
      replicaState: (s) => { reported.modes.push(s); },
      problem: (p) => { reported.problems.push(p); },
      resync: () => { reported.resyncs += 1; },
      pending: (n) => { reported.pending.push(n); },
      unsentInMemory: (lost, kept) => { reported.unsent.push([lost, kept]); },
      event: (e) => { reported.events.push(e); },
    },
  });
  sessions.push(session);
  return { session, server, reported, outlines };
}

function replicaSyncOf(session: SyncSession) {
  const replicaSync = session.replicaSync;
  if (replicaSync === null) throw new Error("this session has no replica");
  return replicaSync;
}

/** console.error's calls, silenced. */
function errorsLogged(): unknown[][] {
  const logged: unknown[][] = [];
  vi.spyOn(console, "error")
    .mockImplementation((...args: unknown[]) => { logged.push(args); });
  return logged;
}

const turns = async (n = 3): Promise<void> => {
  for (let i = 0; i < n; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

const only = (labels: readonly string[]): string[] =>
  trace.log.filter((entry) => labels.includes(entry));

beforeEach(() => { trace.log.length = 0; });

afterEach(() => {
  sessions.forEach((session) => session.dispose());
  sessions.length = 0;
  vi.restoreAllMocks();
});

describe("the first connect", () => {
  test("a first-connect reconnect().begin() rejection is logged, not left unhandled",
  async () => {
    // reconnectFlow's begin() does not swallow. A non-empty durable queue on
    // first connect drives begin({ viewsAreStale: true }); a throw inside it
    // must not become an unhandled rejection. Thrown from begin's own drain:
    // a replicaSync.start() failure can reach the queue's drain observer
    // first, which swallows it.
    const replica = loggingReplica();
    replica.rows.push(leftover(1));
    const { session } = rig({ replica });
    await session.startup();
    const boom = new Error("drain failed");
    vi.spyOn(session.queue, "drain").mockRejectedValue(boom);
    const logged = errorsLogged();

    await session.onSocketStatus(true);

    expect(logged.some((args) => args[0] === "first-connect reconnect.begin() failed"
      && args.includes(boom))).toBe(true);
  });

  test("a reconnect's begin() rejection is logged, not left unhandled", async () => {
    const { session } = rig();
    await session.startup();
    const logged = errorsLogged();
    // An empty durable queue and a started replica: the first connect skips
    // begin() entirely.
    await session.onSocketStatus(true);
    expect(logged).toEqual([]);

    const boom = new Error("drain failed");
    vi.spyOn(session.queue, "drain").mockRejectedValue(boom);
    await session.onSocketStatus(false);
    await session.onSocketStatus(true);

    expect(logged.some((args) => args[0] === "reconnect.begin() failed"
      && args.includes(boom))).toBe(true);
  });

  test("offline cold start with an empty queue still bootstraps once online",
  async () => {
    // The startup run tried replicaSync.start() before the first connect;
    // offline, its snapshot fetch failed and the failure was swallowed,
    // leaving the replica un-started with an empty durable queue. Only the
    // first connect retries the bootstrap.
    const { session, server } = rig({ replica: loggingReplica({ init: emptyInit }) });
    server.offline = true;
    await session.startup();
    expect(replicaSyncOf(session).hasStarted()).toBe(false);
    const start = vi.spyOn(replicaSyncOf(session), "start");

    server.offline = false;
    await session.onSocketStatus(true);

    expect(start).toHaveBeenCalledTimes(1);
    expect(replicaSyncOf(session).hasStarted()).toBe(true);
    expect(session.replicaState()).toEqual({ mode: "ready" });
  });

  test("online cold start with an already-bootstrapped replica and empty queue " +
  "stays quiet", async () => {
    // A replica the startup run already brought up has nothing left for
    // begin() to do when the queue is empty.
    const { session, reported } = rig();
    await session.startup();
    expect(replicaSyncOf(session).hasStarted()).toBe(true);
    const start = vi.spyOn(replicaSyncOf(session), "start");
    const resyncs = reported.resyncs;

    await session.onSocketStatus(true);

    expect(start).not.toHaveBeenCalled();
    expect(reported.resyncs).toBe(resyncs);
    expect(reported.statuses).toEqual(["connected"]);
  });

  test("each connect retries a failed repair, the first after the startup gate",
  async () => {
    // A startup that failed offline leaves the replica un-started, so the
    // first connect runs the reconnect protocol; it must not ask the runtime
    // until startup has answered.
    const { session, server } = rig({ replica: loggingReplica({ init: emptyInit }) });
    server.offline = true;
    await session.startup();
    server.offline = false;
    const replicaSync = replicaSyncOf(session);
    const realStart = replicaSync.start;
    vi.spyOn(replicaSync, "start").mockImplementation(() => {
      trace.log.push("start");
      return realStart();
    });
    const labels = ["runtime.startupRun settled", "runtime.retryFailedRepair", "start"];
    trace.log.length = 0;

    await session.onSocketStatus(true);
    expect(only(labels)).toEqual(labels);

    trace.log.length = 0;
    await session.onSocketStatus(false);
    await session.onSocketStatus(true);
    expect(only(labels)).toEqual(["runtime.retryFailedRepair", "start"]);
  });

  test("a first connect with pending rows bumps resync even when the pull moved nothing",
  async () => {
    // The views read the server before this session's flush: only the
    // stale-views resync refreshes them, whatever the cursor says.
    const replica = loggingReplica();
    replica.rows.push(leftover(1));
    const { session, server, reported } = rig({ replica });
    await session.startup();
    const before = replicaSyncOf(session).appliedVersion();
    const resyncs = reported.resyncs;

    await session.onSocketStatus(true);

    expect(server.posts.map((p) => p.batch_id)).toEqual([batchIdOf("left-1")]);
    expect(replicaSyncOf(session).appliedVersion()).toBe(before);
    expect(reported.resyncs).toBe(resyncs + 1);
  });

  test("a first connect whose startup outlives dispose starts nothing", async () => {
    const discovery = defer<PoisonEvent[]>();
    const replica = loggingReplica({ poisonedBatches: () => discovery.promise });
    replica.rows.push(leftover(1));
    const { session } = rig({ replica });
    void session.startup();
    const drain = vi.spyOn(session.queue, "drain");
    const connected = session.onSocketStatus(true);

    session.dispose();
    trace.log.length = 0;
    discovery.resolve([]);
    await connected;
    await turns();

    expect(drain).not.toHaveBeenCalled();
    expect(only(["init", "post"])).toEqual([]);
  });

  test("socket status before startup throws", () => {
    const { session, reported } = rig();
    expect(() => session.onSocketStatus(true)).toThrow();
    expect(session.status()).toBe("connecting");
    expect(reported.statuses).toEqual([]);
  });
});

describe("a reload's retained poison mark", () => {
  test("a connect while a reload's poison mark keeps failing leaves recovery " +
       "to the poison claim", async () => {
    const replica = loggingReplica({
      markPoisoned: async () => { throw new Error("mark rpc failed"); },
      applyChanges: async () => {
        trace.log.push("applyChanges");
        return { status: "needs-bootstrap" };
      },
      prepareRecovery: async () => {
        trace.log.push("prepareRecovery");
        return { token: "lease", batches: [...replica.rows] };
      },
    });
    const rejected = leftover(1);
    replica.rows.push(rejected, leftover(2));
    const { session, server, reported } = rig({
      replica,
      retained: [{ id: rejected.id, batch_id: rejected.batch_id,
                   ops: rejected.ops, status: 400, message: "rejected" }],
    });
    await session.startup();
    await session.onSocketStatus(true);
    await turns();

    expect(trace.log).not.toContain("prepareRecovery");
    expect(server.posts).toEqual([]);
    expect(reported.modes.map((m) => m.mode)).not.toContain("recovery-failed");
  });
});

describe("the poison claim", () => {
  test("a pass needing recovery during a poison repair waits for the repair, " +
       "then runs", async () => {
    const lease = defer<void>();
    let leases = 0;
    let needsBootstrap = false;
    const replica = loggingReplica({
      applyChanges: async (changes) => needsBootstrap
        ? { status: "needs-bootstrap" }
        : { status: "applied", cursor: changes.next_since },
      prepareRecovery: async () => {
        leases += 1;
        if (leases === 1) await lease.promise;
        return { token: `lease-${leases}`, batches: [...replica.rows] };
      },
    });
    const { session } = rig({
      replica,
      answer: () => { throw new ApiError(400, "/api/ops", "rejected"); },
    });
    await session.startup();
    await session.onSocketStatus(true);
    session.actions.enqueue([op("cccccccc")]);
    await vi.waitFor(() => { expect(leases).toBe(1); });

    needsBootstrap = true;
    session.onSeq({ type: "seq", seq: seqOf(9) });
    await turns();
    expect(leases).toBe(1);

    lease.resolve();
    await vi.waitFor(() => { expect(leases).toBe(2); });
    expect(session.queue.holds("poison")).toBe(false);
  });
});

test("the outlines read again when the socket goes, its status already told",
async () => {
  const { session, outlines } = rig();
  const seen: SyncStatus[] = [];
  outlines.retryPutOffReads.mockImplementation(() => {
    seen.push(session.status());
  });
  await session.startup();
  await session.onSocketStatus(true);
  await session.onSocketStatus(false);
  expect(seen).toEqual(["connected", "reconnecting"]);
});

describe("a poison repair", () => {
  test("has the outlines read again as it starts and when it fails or ends",
  async () => {
    let fails = true;
    const replica = loggingReplica({
      prepareRecovery: async () => {
        if (fails) throw new Error("no lease");
        return { token: "lease", batches: [...replica.rows] };
      },
    });
    const { session, reported, outlines } = rig({
      replica,
      answer: () => { throw new ApiError(400, "/api/ops", "rejected"); },
    });
    const seen: string[] = [];
    outlines.retryPutOffReads.mockImplementation(() => {
      seen.push(reported.events.at(-1)!.type);
    });
    await session.startup();
    await session.onSocketStatus(true);
    seen.length = 0;
    session.actions.enqueue([op("cccccccc")]);
    await vi.waitFor(() => {
      expect(seen).toEqual(["repair-started", "repair-failed"]);
    });
    fails = false;
    await session.actions.retryProblem();
    expect(seen.slice(2)).toEqual(["repair-started", "repair-succeeded"]);
  });
});

describe("whether a reload is safe", () => {
  /** What the unload guard and a draft each ask. */
  const answers = (session: SyncSession) => ({
    keepsUp: session.keepsUp(), storesAtOnce: session.actions.storesAtOnce(),
  });
  const SAFE = { keepsUp: true, storesAtOnce: true };
  const ASKS = { keepsUp: false, storesAtOnce: false };

  /** Connected with a repair under way: the server refuses the first batch. */
  async function repairing(prepareRecovery: Replica["prepareRecovery"]) {
    const made = rig({
      replica: loggingReplica({ prepareRecovery }),
      answer: () => { throw new ApiError(400, "/api/ops", "rejected"); },
    });
    await made.session.startup();
    await made.session.onSocketStatus(true);
    expect(answers(made.session)).toEqual(SAFE);
    made.session.actions.enqueue([op("cccccccc")]);
    return made;
  }

  test("not until the replica is ready, with nothing queued", async () => {
    const { session } = rig();
    expect(session.queue.atRisk()).toBe(false);
    expect(answers(session)).toEqual(ASKS);
    await session.startup();
    expect(session.replicaState().mode).toBe("ready");
    expect(answers(session)).toEqual(SAFE);
  });

  test("with one batch just sent, for that batch but not for a draft",
  async () => {
    const { session } = rig({
      replica: loggingReplica({ enqueue: () => new Promise(() => undefined) }),
    });
    await session.startup();
    session.actions.enqueue([op("aaaaaaaa")]);
    expect(answers(session)).toEqual({ keepsUp: true, storesAtOnce: false });
  });

  test("with a copy of it on the device, though a draft is not stored at once",
  async () => {
    const owner = clientIdOf("session-test");
    const env = fakeUnstoredEnv();
    const unstored = createUnstoredStore(env.tab(owner));
    const { session, reported } = rig({
      unstored,
      replica: loggingReplica({
        enqueue: async () => { throw new Error("SQLITE_IOERR"); },
      }),
    });
    await session.startup();
    session.actions.enqueue([op("aaaaaaaa")], undefined, batchIdOf("draft-1"));
    expect(parseEntry(env.storage.getItem(
      entryKey(owner, batchIdOf("batch-1"))))).toMatchObject({
      takesIn: "draft-1", ops: [op("aaaaaaaa")],
    });
    await session.actions.settled();
    expect(session.queue.atRisk()).toBe(false);
    expect(session.actions.storesAtOnce()).toBe(false);
    expect(reported.unsent.at(-1)).toEqual([0, 1]);
  });

  test("a draft is kept in the store, and forgotten there", async () => {
    const owner = clientIdOf("session-test");
    const env = fakeUnstoredEnv();
    const { session } = rig({ unstored: createUnstoredStore(env.tab(owner)) });
    await session.startup();
    const id = batchIdOf("draft-1");
    const draft = { uid: uidOf("aaaaaaaa"), text: "on", base: "o",
                    pageTitle: canonicalTitleOf("P") };
    const kept = () => parseEntry(env.storage.getItem(entryKey(owner, id)));
    expect(session.actions.keepDraft(id, draft)).toBe(true);
    expect(kept()).toMatchObject({ kind: "draft", id, ...draft });
    env.full = true;
    expect(session.actions.keepDraft(id, { ...draft, text: "one" })).toBe(false);
    expect(kept()).toMatchObject(draft);
    session.actions.forgetDraft(id);
    expect(kept()).toBeNull();
  });

  test("with no store no draft is kept", () => {
    const { session } = rig();
    const id = batchIdOf("draft-1");
    expect(session.actions.keepDraft(id, {
      uid: uidOf("aaaaaaaa"), text: "on", base: "o",
      pageTitle: canonicalTitleOf("P") })).toBe(false);
    expect(() => session.actions.forgetDraft(id)).not.toThrow();
  });

  test("not while a recovery holds the replica, whose mode stays ready",
  async () => {
    const { session } = await repairing(() => new Promise(() => undefined));
    await vi.waitFor(() => {
      expect(session.queue.holds("recovery")).toBe(true);
    });
    expect(session.queue.atRisk()).toBe(false);
    expect(session.replicaState().mode).toBe("ready");
    expect(answers(session)).toEqual(ASKS);
  });

  test("again once a repair has failed: poison is held, the replica is not",
  async () => {
    const { session, reported } =
      await repairing(async () => { throw new Error("no lease"); });
    await vi.waitFor(() => {
      expect(reported.events.at(-1)!.type).toBe("repair-failed");
    });
    expect(session.queue.holds("poison")).toBe(true);
    expect(answers(session)).toEqual(SAFE);
  });
});

describe("later connects", () => {
  test("a later connect retries the poison repair, then the outline repair, then drains",
  async () => {
    let failNext = true;
    const { session, reported } = rig({
      repairSessions: async (onStable) => {
        trace.log.push("repairSessions");
        if (failNext) {
          failNext = false;
          throw new Error("authoritative read failed");
        }
        onStable();
      },
    });
    await session.startup();
    await session.onSocketStatus(true);
    await session.actions.enqueue([overLimit()]).settled;
    await vi.waitFor(() => expect(session.problem()).toMatchObject({
      kind: "outline-rejected", repair: "failed",
    }));
    const queue = session.queue;
    const realDrain = queue.drain;
    vi.spyOn(queue, "drain").mockImplementation(() => {
      trace.log.push("drain");
      return realDrain();
    });
    trace.log.length = 0;

    await session.onSocketStatus(false);
    await session.onSocketStatus(true);

    expect(only(["runtime.retryFailedRepair", "repairSessions", "drain"]))
      .toEqual(["runtime.retryFailedRepair", "repairSessions", "drain"]);
    expect(reported.problems.at(-1)).toMatchObject({
      kind: "outline-rejected", repair: "repaired",
    });
  });
});

describe("startup", () => {
  test("startup reads the durable count, starts the runtime, then reads the initial pending",
  async () => {
    const { session } = rig();
    const run = session.startup();
    expect(trace.log).toEqual(["pendingCount", "runtime.startup", "pendingCount"]);
    await run;
  });

  test("with nothing left by an earlier page load, startup makes the same " +
       "calls, none later than before", async () => {
    let turn = 0;
    const calls: [name: string, turn: number][] = [];
    const real = memReplica();
    const names = Object.keys(real) as (keyof typeof real)[];
    const replica = Object.assign({ ...real }, Object.fromEntries(
      names.filter((name) => typeof real[name] === "function").map((name) => [
        name, (...args: unknown[]) => {
          calls.push([name, turn]);
          return (real[name] as (...a: unknown[]) => unknown)(...args);
        },
      ])));
    const unstored =
      createUnstoredStore(fakeUnstoredEnv().tab(clientIdOf("session-test")));
    const { session } = rig({ replica, unstored });
    let done = false;
    void session.startup().then(() => { done = true; });
    for (; !done; turn += 1) await Promise.resolve();
    // The second number is how many promise turns went by before the call.
    expect(calls).toEqual([
      ["pendingCount", 0], ["pendingBatches", 0], ["pendingCount", 0],
      ["poisonedBatches", 0], ["init", 1], ["pendingBatches", 2],
      ["pendingCount", 3], ["applyChanges", 4],
    ]);
  });

  test("a second startup returns the first run and starts nothing", async () => {
    const { session } = rig();
    const first = session.startup();
    trace.log.length = 0;
    const second = session.startup();
    expect(second).toBe(first);
    expect(trace.log).toEqual([]);
    await first;
  });

  test("with no replica, startup reports no-replica and the queue delivers online-only",
  async () => {
    const { session, server, reported } = rig({ replica: null });
    expect(session.replicaSync).toBeNull();
    await session.startup();
    const absent = { mode: "no-replica", error: "no replica in this environment" };
    expect(reported.modes).toEqual([absent]);
    expect(session.replicaState()).toEqual(absent);
    expect(session.problem()).toEqual({
      kind: "replica-unusable", error: "no replica in this environment",
    });

    await session.onSocketStatus(true);
    const ticket = session.actions.enqueue([op("cccccccc")]);

    await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
    expect(server.posts).toHaveLength(1);
  });

  describe("where the pages of a tab without a replica have gone", () => {
    const heardPages = async () => {
      const made = rig({ replica: null });
      await made.session.startup();
      await turns();
      const { hearPages } = made.outlines;
      expect(hearPages).not.toHaveBeenCalled();
      return { ...made, hearPages };
    };

    test("is read from the feed when a seq frame comes alone", async () => {
      const { session, hearPages } = await heardPages();
      session.onSeq({ type: "seq", seq: seqOf(6) });
      await turns();
      expect(hearPages).toHaveBeenCalledTimes(1);
    });

    test("is read at a reconnect before the views read again", async () => {
      const { session, hearPages, reported } = await heardPages();
      await session.onSocketStatus(true);
      await session.onSocketStatus(false);
      const before = reported.resyncs;
      let resyncsWhenHeard = -1;
      hearPages.mockImplementation(() => { resyncsWhenHeard = reported.resyncs; });
      await session.onSocketStatus(true);
      expect(resyncsWhenHeard).toBe(before);
      expect(reported.resyncs).toBe(before + 1);
    });
  });

  test("building the session reports nothing", () => {
    const { reported } = rig();
    expect(reported).toEqual({
      statuses: [], modes: [], problems: [], resyncs: 0, pending: [], unsent: [],
      events: [],
    });
  });
});

describe("liveness", () => {
  test("a desync after unmount starts no repair", async () => {
    let mounted = true;
    const { session, outlines } = rig({ isMounted: () => mounted });
    await session.startup();
    await session.onSocketStatus(true);

    mounted = false;
    await session.actions.enqueue([overLimit()]).settled;
    await turns();

    expect(outlines.repairSessions).not.toHaveBeenCalled();
  });

  test("dispose stops replicaSync, then disposes the queue, then the runtime, once",
  () => {
    const { session } = rig();
    const replicaSync = replicaSyncOf(session);
    const realStop = replicaSync.stop;
    vi.spyOn(replicaSync, "stop").mockImplementation(() => {
      trace.log.push("replicaSync.stop");
      realStop();
    });
    const realDispose = session.queue.dispose;
    vi.spyOn(session.queue, "dispose").mockImplementation(() => {
      trace.log.push("queue.dispose");
      realDispose();
    });

    session.dispose();
    session.dispose();

    expect(trace.log).toEqual(["replicaSync.stop", "queue.dispose", "runtime.dispose"]);
  });
});

describe("the problem fold", () => {
  test("a stalled report raises replica-stalled while connected", async () => {
    const { session, server, reported } = rig({ retryBaseMs: 1 });
    await session.startup();
    await session.onSocketStatus(true);
    server.changesFail = true;
    trace.log.length = 0;

    session.onSeq({ type: "seq", seq: seqOf(99) });

    await vi.waitFor(() => expect(session.problem()).toMatchObject({
      kind: "replica-stalled", reset: "idle",
    }));
    expect(only(["fetch /api/sync/changes"]).length)
      .toBeGreaterThanOrEqual(STALL_AFTER_FAILURES);
    expect(reported.problems.at(-1)).toBe(session.problem());
    expect(session.replicaState()).toMatchObject({ mode: "stalled" });
    expect(reported.events.find((event) => event.type === "replica-state"
      && event.state.mode === "stalled")).toMatchObject({
      prev: "ready", status: "connected",
    });
  });

  test("a problem is reported only when its identity changes", async () => {
    const { session, reported } = rig();
    await session.startup();
    await session.onSocketStatus(true);
    const before = reported.problems.length;

    session.actions.dismissProblem();
    await session.actions.resetReplica();

    // reset-started raises a stalled problem; reset-succeeded clears it.
    expect(reported.problems.slice(before).map((p) => p?.kind))
      .toEqual(["replica-stalled", undefined]);
  });
});

describe("replica mode", () => {
  const deadWorker = (): RpcLifecycleError =>
    new RpcLifecycleError("worker-error", "replica worker failed");
  const online = { mode: "no-replica", error: "replica worker failed" };

  test("a queue RPC that meets a dead worker reports no-replica before any pull",
  async () => {
    let dead = false;
    const replica = loggingReplica();
    const { enqueue } = replica;
    replica.enqueue = (ops, batchId) =>
      dead ? Promise.reject(deadWorker()) : enqueue(ops, batchId);
    const { session, reported } = rig({ replica });
    await session.startup();
    await session.onSocketStatus(true);
    trace.log.length = 0;

    dead = true;
    await session.actions.enqueue([op("cccccccc")]).settled;

    expect(session.replicaState()).toEqual(online);
    expect(reported.modes.at(-1)).toEqual(online);
    expect(session.problem()).toEqual({
      kind: "replica-unusable", error: "replica worker failed",
    });
    expect(replicaSyncOf(session).appliedVersion()).toBeNull();
    expect(only(["fetch /api/sync/changes"])).toEqual([]);
  });

  test("a replica startup finds unusable answers appliedVersion null and " +
       "reports its mode once", async () => {
    const unusable = new ReplicaUnusableError("no opfs");
    const replica = loggingReplica({
      pendingCount: () => Promise.reject(unusable),
      poisonedBatches: () => Promise.reject(unusable),
      init: () => Promise.reject(unusable),
    });
    const { session, reported } = rig({ replica });
    await session.startup();
    expect(replicaSyncOf(session).appliedVersion()).toBeNull();

    await session.onSocketStatus(true);
    await turns();

    expect(reported.modes).toEqual([{ mode: "no-replica", error: "no opfs" }]);
    expect(session.problem()).toEqual({
      kind: "replica-unusable", error: "no opfs",
    });
  });

  test("a recovery that meets a dead worker ends on the online-only banner",
  async () => {
    let needsBootstrap = false;
    const replica = loggingReplica({
      applyChanges: async (changes) => needsBootstrap
        ? { status: "needs-bootstrap" }
        : { status: "applied", cursor: changes.next_since },
      prepareRecovery: () => Promise.reject(deadWorker()),
    });
    const { session } = rig({ replica });
    await session.startup();
    await session.onSocketStatus(true);

    needsBootstrap = true;
    session.onSeq({ type: "seq", seq: seqOf(99) });
    await replicaSyncOf(session).idle();

    expect(session.replicaState()).toEqual(online);
    expect(session.problem()).toEqual({
      kind: "replica-unusable", error: "replica worker failed",
    });
  });

  test("a rejected-batch repair that meets a dead worker offers Reload, " +
       "not a Retry", async () => {
    let deletes = 0;
    const replica = loggingReplica({
      deleteBatch: () => { deletes += 1; return Promise.reject(deadWorker()); },
    });
    replica.rows.push(leftover(1));
    const { session, reported } = rig({
      replica,
      answer: (body) => {
        throw new ApiError(409, `/api/ops ${body.batch_id}`, "conflict");
      },
    });
    await session.startup();
    await session.onSocketStatus(true);
    await vi.waitFor(() => expect(session.problem()).toEqual({
      kind: "replica-unusable", error: "replica worker failed", paused: true,
    }));
    expect(session.replicaState()).toEqual(online);
    expect(deletes).toBe(1);
    const shown = reported.problems.length;
    const folded = reported.events.length;

    // Neither the banner's action nor a reconnect's rerun of the failed
    // repair brings a Retry back.
    await session.actions.retryProblem();
    await session.onSocketStatus(false);
    await session.onSocketStatus(true);

    expect(reported.events.slice(folded).map((e) => e.type))
      .toEqual(expect.arrayContaining(["repair-started", "repair-failed"]));
    expect(reported.problems.slice(shown)).toEqual([]);
  });

  test("a startup discovery that meets a dead worker offers Reload, " +
       "keeping the startup gate", async () => {
    const replica = loggingReplica({
      poisonedBatches: () => Promise.reject(deadWorker()),
    });
    const { session, reported } = rig({ replica });
    await session.startup();

    expect(reported.events.map((e) => e.type)).toContain("poison-discovery-failed");
    const paused = {
      kind: "replica-unusable", error: "replica worker failed", paused: true,
    };
    expect(session.problem()).toEqual(paused);
    await session.actions.retryProblem();
    expect(session.queue.holds("startup")).toBe(true);
    expect(session.problem()).toEqual(paused);

    // The banner follows the barrier itself, not the problem that held it.
    session.queue.resume("startup");
    expect(session.problem()).toEqual({
      kind: "replica-unusable", error: "replica worker failed",
    });
  });

  test("a reload's retained poison claim marks the online-only banner " +
       "paused from the start", async () => {
    const { session } = rig({ replica: null, retained: [{
      id: pendingRowIdOf(1), batch_id: batchIdOf("b1"), ops: [],
      status: 409, message: "conflict",
    }] });
    expect(session.queue.holds("poison")).toBe(true);
    await session.startup();
    expect(session.problem()).toEqual({
      kind: "replica-unusable", error: "no replica in this environment",
      paused: true,
    });
  });

  test("a stall followed by a worker death ends on the online-only banner",
  async () => {
    let dead = false;
    const replica = loggingReplica();
    const { pendingBatches } = replica;
    replica.pendingBatches = () =>
      dead ? Promise.reject(deadWorker()) : pendingBatches();
    const { session, server } = rig({ replica, retryBaseMs: 1 });
    await session.startup();
    await session.onSocketStatus(true);
    server.changesFail = true;

    session.onSeq({ type: "seq", seq: seqOf(99) });
    await vi.waitFor(() => expect(session.problem()).toMatchObject({
      kind: "replica-stalled",
    }));
    dead = true;

    await vi.waitFor(() => expect(session.problem()).toEqual({
      kind: "replica-unusable", error: "replica worker failed",
    }));
    expect(session.replicaState()).toEqual(online);
  });
});

describe("skipped ops", () => {
  test("a recovery flush whose ack skips an op bumps resync once", async () => {
    let needsBootstrap = false;
    const replica = loggingReplica({
      applyChanges: async (changes) => {
        if (!needsBootstrap) return { status: "applied", cursor: changes.next_since };
        needsBootstrap = false;
        return { status: "needs-bootstrap" };
      },
      prepareRecovery: async () => ({ token: "lease-1", batches: [leftover(7)] }),
    });
    const { session, reported, server } = rig({
      replica,
      answer: (body) => ({
        ok: true, ts: 1, applied: body.ops.length, seq: seqOf(6),
        skipped: [{ index: 0, op: "delete", uid: uidOf("bbbbbbbb"),
                    reason: "block_not_found", note_page: null }],
      }),
    });
    await session.startup();
    await session.onSocketStatus(true);
    const resyncs = reported.resyncs;

    needsBootstrap = true;
    session.onSeq({ type: "seq", seq: seqOf(99) });
    await replicaSyncOf(session).idle();

    expect(server.posts.map((b) => b.batch_id)).toEqual([batchIdOf("left-7")]);
    expect(reported.events.filter((e) => e.type === "ops-skipped")).toHaveLength(1);
    expect(reported.resyncs - resyncs).toBe(1);
  });
});

describe("the actions", () => {
  test("an own echo reaches no subscriber and no outline", () => {
    const { session, outlines } = rig();
    const seen: WsBatch[] = [];
    const off = session.actions.subscribe((batch) => { seen.push(batch); });
    const other = clientIdOf("other-tab");

    session.onBatch({ client_id: SESSION_CLIENT, ts: 1, ops: [] });
    session.onBatch({ client_id: other, ts: 2, ops: [] });
    off();
    session.onBatch({ client_id: other, ts: 3, ops: [] });

    expect(seen.map((batch) => batch.ts)).toEqual([2]);
    expect(outlines.hear.mock.calls.map(([batch]) => batch.ts)).toEqual([2, 3]);
  });

  test("enqueue tracks the write with the open outlines and replays attach to them",
  async () => {
    const { session, outlines } = rig();
    const ops = [op("dddddddd")];
    const ticket = session.actions.enqueue(ops, ["page", "Inbox"]);
    expect(outlines.track).toHaveBeenCalledWith(ticket, ops);

    session.actions.attachOutlineReplay(ticket, rawTitleOf("Inbox"), []);
    expect(outlines.attachReplay)
      .toHaveBeenCalledWith(ticket, rawTitleOf("Inbox"), []);
    await session.actions.settled();
  });

  test("subscribeLocal hears each own batch once, after the outlines track it",
  async () => {
    const { session, outlines } = rig();
    const seen: { batch: LocalBatch; tracked: number }[] = [];
    const off = session.actions.subscribeLocal((batch) => {
      seen.push({ batch, tracked: vi.mocked(outlines.track).mock.calls.length });
    });
    const ops = [op("dddddddd")];

    const ticket = session.actions.enqueue(ops, ["page", "Inbox"]);

    expect(seen).toEqual([{ batch: { ticket, ops }, tracked: 1 }]);
    session.onBatch({ client_id: clientIdOf("other-tab"), ts: 1, ops });
    off();
    session.actions.enqueue(ops);
    expect(seen).toHaveLength(1);
    await session.actions.settled();
  });

  test("the outlines hear of the batches an earlier page load left once the "
    + "replica can answer", async () => {
    const replica = loggingReplica({ init: emptyInit });
    replica.rows.push(leftover(1), leftover(2));
    const { session, server, outlines } = rig({ replica });
    server.offline = true;
    const modes: string[] = [];
    outlines.trackLeftover.mockImplementation(() => {
      modes.push(session.replicaState().mode);
    });
    await session.startup();
    await turns();
    expect(modes).toEqual([]);

    server.offline = false;
    await session.onSocketStatus(true);

    expect(modes).toEqual(["ready", "ready"]);
    expect(outlines.trackLeftover.mock.calls.map(([, ops]) => ops))
      .toEqual([leftover(1).ops, leftover(2).ops]);
    await session.onSocketStatus(false);
    await session.onSocketStatus(true);
    expect(modes).toHaveLength(2);

    expect(outlines.forgetLeftovers).not.toHaveBeenCalled();
    replicaSyncOf(session).noteUnavailable(new ReplicaUnusableError("gone"));
    expect(outlines.forgetLeftovers).toHaveBeenCalledTimes(1);
  });

  test("subscribeLocal hears of the batches an earlier page load left, before "
    + "any is delivered", async () => {
    const replica = loggingReplica();
    replica.rows.push(leftover(1), leftover(2));
    const { session, server, outlines } = rig({ replica });
    const seen: { batch: LocalBatch; posts: number }[] = [];
    session.actions.subscribeLocal((batch) => {
      seen.push({ batch, posts: server.posts.length });
    });

    const started = session.startup();
    await session.onSocketStatus(true);
    await started;

    expect(seen.map(({ batch, posts }) => [batch.ops, posts]))
      .toEqual([[leftover(1).ops, 0], [leftover(2).ops, 0]]);
    expect(seen.every(({ batch }) => batch.leftover)).toBe(true);
    expect(server.posts.map((p) => p.batch_id)).toEqual(["left-1", "left-2"]);
    for (const { batch } of seen) {
      await expect(batch.ticket.settled).resolves
        .toMatchObject({ status: "persisted" });
      await expect(batch.ticket.delivered).resolves
        .toEqual({ status: "delivered" });
    }
    expect(outlines.track).not.toHaveBeenCalled();
  });

  test("a throwing local listener stops neither the write nor the others",
  async () => {
    const { session } = rig();
    const heard = vi.fn();
    session.actions.subscribeLocal(() => { throw new Error("boom"); });
    session.actions.subscribeLocal(heard);

    const ticket = session.actions.enqueue([op("dddddddd")]);

    expect(heard).toHaveBeenCalledTimes(1);
    await expect(ticket.settled).resolves
      .toMatchObject({ status: "persisted" });
  });

  describe("subscribeOtherWrites", () => {
    const own = { client_id: SESSION_CLIENT, ts: 1, ops: [] };
    const remote = { client_id: clientIdOf("other-tab"), ts: 1, ops: [] };
    const seq = { type: "seq", seq: seqOf(9) } as const;

    test.each(["with", "without"])(
      "%s a replica, hears a seq frame no batch came just before", (replica) => {
      const { session } =
        rig(replica === "with" ? {} : { replica: null });
      const heard = vi.fn();
      const off = session.actions.subscribeOtherWrites(heard);

      session.onSeq(seq);
      expect(heard).toHaveBeenCalledTimes(1);
      for (const batch of [own, remote]) {
        session.onBatch(batch);
        session.onSeq(seq);
      }
      expect(heard).toHaveBeenCalledTimes(1);
      session.onSeq(seq);
      expect(heard).toHaveBeenCalledTimes(2);
      off();
      session.onSeq(seq);
      expect(heard).toHaveBeenCalledTimes(2);
    });

    test("a batch whose own seq frame was lost hides none after a reconnect",
    async () => {
      const { session } = rig({ replica: null });
      const heard = vi.fn();
      session.actions.subscribeOtherWrites(heard);
      await session.startup();
      await session.onSocketStatus(true);
      session.onBatch(remote);
      await session.onSocketStatus(false);
      await session.onSocketStatus(true);
      session.onSeq(seq);
      expect(heard).toHaveBeenCalledTimes(1);
    });
  });

  test("retryProblem reruns a failed outline repair, and dismiss clears it once repaired",
  async () => {
    let failNext = true;
    const { session, reported } = rig({
      repairSessions: async (onStable) => {
        if (failNext) {
          failNext = false;
          throw new Error("authoritative read failed");
        }
        onStable();
      },
    });
    await session.startup();
    await session.onSocketStatus(true);
    await session.actions.enqueue([overLimit()]).settled;
    await vi.waitFor(() => expect(session.problem()).toMatchObject({
      kind: "outline-rejected", repair: "failed",
    }));
    const resyncs = reported.resyncs;

    await session.actions.retryProblem();
    expect(session.problem()).toMatchObject({
      kind: "outline-rejected", repair: "repaired",
    });
    expect(reported.resyncs).toBe(resyncs + 1);

    session.actions.dismissProblem();
    expect(session.problem()).toBeUndefined();
  });

  test("retryProblem with no runtime and nothing to retry does nothing", async () => {
    const { session } = rig({ replica: null });
    await session.startup();
    const before = session.problem();
    await session.actions.retryProblem();
    await session.actions.discardProblem();
    expect(session.problem()).toBe(before);
  });

  test("discardProblem only acts on a mark-failed rejected batch", async () => {
    const { session } = rig();
    await session.startup();
    await session.actions.discardProblem();
    expect(session.problem()).toBeUndefined();
  });

  test("a reset blocked by unsent changes is reported with their count", async () => {
    const { session } = rig();
    await session.startup();
    vi.spyOn(replicaSyncOf(session), "resetLocalData")
      .mockRejectedValue(new ResetBlockedError(2));

    await session.actions.resetReplica();

    expect(session.problem()).toMatchObject({
      kind: "replica-stalled", reset: "blocked", pending: 2,
    });
  });

  test("a repaired rejected batch dismisses", async () => {
    const replica = loggingReplica();
    replica.rows.push(leftover(1));
    const { session } = rig({
      replica,
      answer: (body) => {
        throw new ApiError(409, `/api/ops ${body.batch_id}`, "conflict");
      },
    });
    await session.startup();
    await session.onSocketStatus(true);
    await vi.waitFor(() => expect(session.problem()).toMatchObject({
      kind: "rejected-batch", repair: "repaired",
    }));

    session.actions.dismissProblem();

    expect(session.problem()).toBeUndefined();
  });

  test("a reset that fails is reported, and an acknowledged failure dismisses",
  async () => {
    const { session } = rig();
    await session.startup();
    vi.spyOn(replicaSyncOf(session), "resetLocalData")
      .mockRejectedValue(new Error("reset boom"));

    await session.actions.resetReplica();
    expect(session.problem()).toMatchObject({
      kind: "replica-stalled", reset: "failed", resetError: "reset boom",
    });

    session.actions.dismissProblem();
    expect(session.problem()).toBeUndefined();
  });

  test("a failed reset shows the error's message without its class name",
  async () => {
    const { session } = rig();
    await session.startup();
    vi.spyOn(replicaSyncOf(session), "resetLocalData")
      .mockRejectedValue(new ReplicaError(LEASE_EXPIRED));

    await session.actions.resetReplica();

    expect(session.problem()).toMatchObject({
      kind: "replica-stalled", reset: "failed", resetError: LEASE_EXPIRED,
    });
  });
});
