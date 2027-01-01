import { act, render, screen } from "@testing-library/react";
import { StrictMode, useEffect, useMemo } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { BatchId, SyncSeq } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { OpsAck } from "../api/payloads";
import { DndProvider, useDnd } from "../dnd/DndContext";
import { acquireOutlineSession } from "../outline/outlineSessions";
import { sha256Hex } from "../replica/sha256";
import {
  block,
  FakeWebSocket,
  jsonResponse,
  orderIdxOf,
  stubFetch,
  canonicalTitleOf,
  uidOf,
  batchIdOf,
  seqOf,
  pendingRowIdOf,
  defer,
  sentBatchId,
  sentOps,
  stringContaining,
} from "../test-helpers";
import { apiFetch, REFRESH_WAIT_MS, replicaFetch } from "../api/client";
import type { WsBatch } from "./socket";
import { clientId, createOpQueue } from "./opQueue";
import { RETRY_BASE_MS } from "./replicaSync";
import { SyncProvider, useResync, useResyncGeneration, useSyncActions,
         useSyncEditability, useSyncHealth, type Sync } from "./SyncProvider";

/** Every slice at once. The app has no such consumer — a component that only
 * writes must not wake for a pending tick — but these tests assert on the
 * provider's whole output, so they compose it here rather than making the
 * provider export a hook nothing ships. */
function useSyncWhole(): Sync {
  const actions = useSyncActions();
  const health = useSyncHealth();
  const editability = useSyncEditability();
  const resyncGeneration = useResyncGeneration();
  // Stable while its parts are: a probe subscribing in an effect keyed on the
  // whole value must not resubscribe on every unrelated render.
  return useMemo(() => ({ ...health, ...editability, resyncGeneration, ...actions }),
                 [health, editability, resyncGeneration, actions]);
}

function Probe({ onBatch }: { onBatch: (b: WsBatch) => void }) {
  const sync = useSyncWhole();
  useEffect(() => sync.subscribe(onBatch), [sync, onBatch]);
  return <div data-testid="status">{sync.status}:{sync.resyncGeneration}</div>;
}

beforeEach(() => {
  localStorage.clear();
  stubFetch([["/api/ops", { ok: true }]]);
});

function lastWs(): FakeWebSocket {
  return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
}

// Every test here picks an arbitrary batch-id string, same shape as the
// production mint; this mints the brand once rather than at every call.
const bid = (s: string): BatchId => batchIdOf(s);

describe("the socket and remote batches", () => {
  test("status: connecting -> connected -> reconnecting -> connected, resync bump on re-open", async () => {
    vi.useFakeTimers();
    const onBatch = vi.fn();
    render(<SyncProvider><Probe onBatch={onBatch} /></SyncProvider>);
    expect(screen.getByTestId("status").textContent).toBe("connecting:0");
    act(() => lastWs().open());
    expect(screen.getByTestId("status").textContent).toBe("connected:0");
    act(() => lastWs().drop());
    expect(screen.getByTestId("status").textContent).toBe("reconnecting:0");
    act(() => { vi.advanceTimersByTime(2000); }); // reconnect timer -> new socket
    // the resync bump is deferred until the preserved queue has drained
    await act(async () => { lastWs().open(); });
    // re-established after a gap: views must refetch (resyncGeneration bumped)
    expect(screen.getByTestId("status").textContent).toBe("connected:1");
    vi.useRealTimers();
  });

  test("on reconnect, resyncGeneration bumps only after the preserved queue has flushed", async () => {
    vi.useFakeTimers();
    let releasePost!: () => void;
    const postGate = new Promise<void>((r) => { releasePost = r; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("/api/ops")) await postGate;
      return new Response(JSON.stringify({ ok: true }),
        { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return <div data-testid="status">{sync.status}:{sync.resyncGeneration}</div>;
    }
    render(<SyncProvider><Grab /></SyncProvider>);
    act(() => lastWs().open());  // first connect
    act(() => lastWs().drop());  // offline: queue paused
    void act(() => sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }])); // preserved, not sent
    act(() => { vi.advanceTimersByTime(2000); }); // socket reconnect timer
    await act(async () => { lastWs().open(); }); // reconnect: flush starts (gated)

    // the flush POST is still outstanding, so the refetch must not be signalled
    expect(screen.getByTestId("status").textContent).toBe("connected:0");
    await act(async () => { releasePost(); }); // flush completes
    expect(screen.getByTestId("status").textContent).toBe("connected:1");
    vi.useRealTimers();
  });

  test("dispatches remote batches to subscribers, filters own echoes", () => {
    const onBatch = vi.fn();
    render(<SyncProvider><Probe onBatch={onBatch} /></SyncProvider>);
    act(() => lastWs().open());
    const remote = { client_id: "someone-else", ts: 1,
                     ops: [{ op: "delete", uid: uidOf("tuid-u1") }] };
    act(() => lastWs().message(remote));
    act(() => lastWs().message({ client_id: clientId, ts: 2, ops: [] }));
    expect(onBatch).toHaveBeenCalledTimes(1);
    expect(onBatch).toHaveBeenCalledWith(remote);
  });

  test("an open page hears a remote batch, though its view does not subscribe",
  () => {
    const page = acquireOutlineSession(canonicalTitleOf("Heard"),
                                       [block("tuid-u1", "old")]);
    render(<SyncProvider><p /></SyncProvider>);
    try {
      page.setAuthoritativeLoader("editable", async () => []);
      act(() => lastWs().open());
      act(() => lastWs().message({ client_id: "someone-else", ts: 1, ops: [
        { op: "update_text", uid: uidOf("tuid-u1"), text: "theirs" }] }));
      expect(page.getSnapshot().blocks[0].text).toBe("theirs");
    } finally {
      page.release();
    }
  });

  test("ignores non-batch frames (e.g. a seq nudge), still dispatches batches", () => {
    const onBatch = vi.fn();
    render(<SyncProvider><Probe onBatch={onBatch} /></SyncProvider>);
    act(() => lastWs().open());
    act(() => lastWs().message({ type: "seq", seq: 42 }));
    expect(onBatch).not.toHaveBeenCalled();
    const remote = { client_id: "someone-else", ts: 1,
                     ops: [{ op: "delete", uid: uidOf("tuid-u1") }] };
    act(() => lastWs().message(remote));
    expect(onBatch).toHaveBeenCalledTimes(1);
    expect(onBatch).toHaveBeenCalledWith(remote);
  });

  test("connects to /api/ws on the current host", () => {
    render(<SyncProvider><div /></SyncProvider>);
    expect(lastWs().url).toMatch(/^ws{1,2}:\/\/.+\/api\/ws$/);
  });

  test("enqueue outside a provider throws instead of dropping writes", () => {
    let sync: Sync | undefined;
    function Probe() {
      sync = useSyncWhole();
      return null;
    }
    render(<Probe />);
    expect(() => sync!.enqueue([])).toThrow(/SyncProvider/);
  });
});

// --- replica lifecycle ---

import type { PendingRowId, Replica } from "../replica/client";
import { ReplicaUnusableError, RpcLifecycleError } from "../replica/errors";

function fakeReplicaForProvider(): Replica & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    init: async () => {
      log.push("init");
      return { empty: true, cursor: seqOf(0), generation: null, schemaMismatch: false,
               plainSpaceTitleCanonicalization: false, pendingBatches: [] };
    },
    applySnapshot: async () => {
      log.push("applySnapshot");
      return { status: "applied" as const };
    },
    applyChanges: async (f) => {
      log.push("applyChanges");
      return { status: "applied", cursor: f.next_since };
    },
    enqueue: async (_ops, batchId) => ({ pending: 0, batchId }),
    putBack: async () => ({ pending: 0 }),
    nextBatch: async () => null,
    pendingBatches: async () => [],
    poisonedBatches: async () => [],
    deleteBatch: async () => ({ pending: 0 }),
    markPoisoned: async () => ({ pending: 0, matched: true }),
    pendingCount: async () => 0,
    localApi: async () => ({ handled: false as const }),
    prepareRecovery: async () => ({ token: "lease-1", batches: [] }),
    commitRecovery: async () => undefined,
    renewRecovery: async () => undefined,
    abortRecovery: async () => undefined,
    diagnostics: async () => ({
      sqliteVersion: "fake", quickCheck: ["ok"],
      integrity: { blocks_fts: "ok", pages_fts: "ok" },
      counts: { pages: 0, blocks: 0, pending_ops: 0,
                pages_fts_docsize: 0, blocks_fts_docsize: 0 },
      meta: { cursor: "0", generation: null, schema_version: null },
    }),
    dispose: async () => { log.push("dispose"); },
  };
}

const SNAPSHOT = { generation: "g1", seq: 5, pages: [], blocks: [], sidebar: [] };
const EMPTY_FEED = { reset: false, generation: "g1", next_since: 5,
                     latest_seq: 5, pages: [], blocks: [], sidebar: [],
                     tombstones: [] };

/** A fake server journal: a seq that advances when something is written to the
 * server, and the changes window a pull then reads. Needed because a reconnect
 * bumps resyncGeneration only when its pull actually advances the replica's
 * cursor — EMPTY_FEED is a server with nothing to say, which is exactly the
 * case no view has to refetch for, so a test about a reconnect that MUST
 * refetch has to give the server something new. */
function fakeServerJournal() {
  let latest = EMPTY_FEED.latest_seq;
  return {
    /** An accepted write: /api/ops landing here, or another tab's edit. */
    wrote: () => { latest += 1; },
    window: () => ({ ...EMPTY_FEED, next_since: latest, latest_seq: latest }),
  };
}

describe("replica bootstrap and nudges", () => {
  test("first connect bootstraps an empty replica and reports ready", async () => {
    const fetchMock = stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", EMPTY_FEED],
      ["/api/ops", { ok: true }],
    ]);
    const replica = fakeReplicaForProvider();
    function Mode() {
      return <div data-testid="mode">{useSyncWhole().replicaMode}</div>;
    }
    render(<SyncProvider replica={replica}><Mode /></SyncProvider>);
    expect(screen.getByTestId("mode").textContent).toBe("starting");
    await act(async () => { lastWs().open(); });
    expect(replica.log).toContain("applySnapshot");
    expect(screen.getByTestId("mode").textContent).toBe("ready");
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls).toContain("/api/sync/snapshot");
  });

  test("a WS seq nudge beyond the cursor pulls the changes feed", async () => {
    const fetchMock = stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", { ...EMPTY_FEED, next_since: 9, latest_seq: 9 }],
      ["/api/ops", { ok: true }],
    ]);
    const replica = fakeReplicaForProvider();
    render(<SyncProvider replica={replica}><div /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    const before = fetchMock.mock.calls.length;
    await act(async () => { lastWs().message({ type: "seq", seq: 12 }); });
    const changeCalls = fetchMock.mock.calls.slice(before)
      .map((c) => String(c[0]))
      .filter((u) => u.startsWith("/api/sync/changes"));
    expect(changeCalls).toEqual(["/api/sync/changes?since=9"]);
  });

  test("a forced equal-cursor generation nudge immediately "
    + "reboots an active replica without moving its cursor", async () => {
    let localGeneration = "g1";
    let localActivation = false;
    let localCursor = seqOf(9);
    let committedSnapshot: {
      generation: string;
      plain_space_title_canonicalization: boolean;
      seq: SyncSeq;
    } | null = null;
    const replica = fakeReplicaForProvider();
    replica.init = async () => ({
      empty: false, cursor: localCursor, generation: "g1", schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [],
    });
    replica.applyChanges = async (changes) => {
      if (changes.generation !== localGeneration) {
        return { status: "needs-bootstrap" };
      }
      localCursor = changes.next_since;
      return { status: "applied", cursor: localCursor };
    };
    replica.commitRecovery = async (_token, input) => {
      committedSnapshot = input.snapshot;
      localGeneration = input.snapshot.generation;
      localActivation = input.snapshot.plain_space_title_canonicalization;
      localCursor = input.snapshot.seq;
    };

    let changesCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/sync/changes")) {
        changesCalls += 1;
        if (changesCalls === 1) {
          return jsonResponse({
            ...EMPTY_FEED,
            generation: "g1",
            plain_space_title_canonicalization: false,
            next_since: 9,
            latest_seq: 9,
          });
        }
        if (changesCalls === 2) {
          return jsonResponse({
            ...EMPTY_FEED,
            generation: "g2",
            plain_space_title_canonicalization: true,
            next_since: 9,
            latest_seq: 9,
          });
        }
        return jsonResponse({
          ...EMPTY_FEED,
          generation: "g2",
          plain_space_title_canonicalization: true,
          next_since: 10,
          latest_seq: 10,
        });
      }
      if (url === "/api/sync/snapshot") {
        return jsonResponse({
          ...SNAPSHOT,
          generation: "g2",
          plain_space_title_canonicalization: true,
          seq: 9,
        });
      }
      if (url === "/api/ops") return jsonResponse({ ok: true });
      return jsonResponse({ detail: "not found" }, 404);
    }));

    render(<SyncProvider replica={replica}><div /></SyncProvider>);
    await act(async () => {
      lastWs().open();
      await vi.waitFor(() => expect(changesCalls).toBe(1));
    });

    await act(async () => {
      lastWs().message({ type: "seq", seq: 9, force: true, generation: "g2" });
      await vi.waitFor(() => expect(committedSnapshot).not.toBeNull());
    });

    expect(committedSnapshot).toMatchObject({
      generation: "g2",
      plain_space_title_canonicalization: true,
      seq: 9,
    });
    expect(localGeneration).toBe("g2");
    expect(localActivation).toBe(true);
    expect(localCursor).toBe(9);

    await act(async () => {
      lastWs().message({ type: "seq", seq: 10 });
      await vi.waitFor(() => expect(localCursor).toBe(10));
    });
    expect(changesCalls).toBe(3);
  });

  test("without a replica the provider reports no-replica mode", async () => {
    stubFetch([["/api/ops", { ok: true }]]);
    function Mode() {
      return <div data-testid="mode">{useSyncWhole().replicaMode}</div>;
    }
    render(<SyncProvider replica={null}><Mode /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    expect(screen.getByTestId("mode").textContent).toBe("no-replica");
  });
});

describe("outline repair of a rejected batch", () => {
  test("empty outline repair resumes a wholly later ticket after drain handoff", async () => {
    let postCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== "/api/ops") return jsonResponse({ ok: true });
      postCount += 1;
      return postCount === 1
        ? jsonResponse({ detail: "bad op" }, 400)
        : jsonResponse({ ok: true });
    }));
    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return null;
    }
    const view = render(<SyncProvider replica={null}><Grab /></SyncProvider>);
    let later: ReturnType<Sync["enqueue"]> | undefined;
    try {
      const rejected = sync.enqueue(Array.from(
        { length: 500 }, (_, i) => ({ op: "delete" as const, uid: uidOf(`tuid-bad-${i}`) }),
      ));
      later = sync.enqueue([{ op: "delete", uid: uidOf("tuid-later") }]);

      await expect(rejected.delivered).resolves.toMatchObject({ status: "failed" });
      await vi.waitFor(() => expect(postCount).toBe(2));
      await expect(later.delivered).resolves.toEqual({ status: "delivered" });
    } finally {
      view.unmount();
    }
  });

  test("outline repair rebases an unmounted cross-page target before resuming its move", async () => {
    const sourceTitle = canonicalTitleOf("Unmounted replay source");
    const targetTitle = canonicalTitleOf("Unmounted replay target");
    const moved = block("tuid-moved", "moved", {
      children: [block("tuid-child", "child")],
    });
    const sourceTree = [block("source-root", "source", {
      children: [moved],
    })];
    const targetTree = [block("target-root", "target", {
      children: [block("existing", "existing")],
    })];
    let releaseSourceRepair!: () => void;
    const sourceRepairGate = new Promise<void>((done) => {
      releaseSourceRepair = done;
    });
    const source = acquireOutlineSession(sourceTitle, sourceTree);
    const sourceLoad = vi.fn(async () => {
      await sourceRepairGate;
      return sourceTree;
    });
    const removeSourceLoader = source.setAuthoritativeLoader("editable", sourceLoad);
    let target: ReturnType<typeof acquireOutlineSession> | undefined;
    let removeTargetLoader: (() => void) | undefined;
    let targetAtResume: ReturnType<
      ReturnType<typeof acquireOutlineSession>["getSnapshot"]
    > | undefined;
    let postCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== "/api/ops") return jsonResponse({ ok: true });
      postCount += 1;
      if (postCount === 1) return jsonResponse({ detail: "bad op" }, 400);
      targetAtResume = target?.getSnapshot();
      return jsonResponse({ ok: true });
    }));

    let sync!: Sync;
    let dnd!: ReturnType<typeof useDnd>;
    function Grab() {
      sync = useSyncWhole();
      dnd = useDnd();
      return null;
    }
    const view = render(
      <SyncProvider replica={null}>
        <DndProvider><Grab /></DndProvider>
      </SyncProvider>,
    );
    const sourceDnd = {
      title: () => sourceTitle,
      moveTo: vi.fn(),
      flushDraft: vi.fn(() => true),
      removeSubtreeLocal: vi.fn(() => moved),
      insertSubtreeLocal: vi.fn(),
      refuse: vi.fn(),
    };
    const sourceRegistration = dnd.registerOutline(sourceTitle, sourceDnd);
    try {
      const rejected = sync.enqueue(Array.from(
        { length: 500 }, (_, i) => ({ op: "delete" as const, uid: uidOf(`tuid-bad-${i}`) }),
      ), ["page", sourceTitle]);
      dnd.drop(
        { kind: "blocks", height: 0, uid: uidOf("tuid-moved"), pageTitle: sourceTitle },
        { parent_uid: uidOf("target-root"), order_idx: orderIdxOf(1), page_title: targetTitle },
      );

      await expect(rejected.delivered).resolves.toMatchObject({ status: "failed" });
      await vi.waitFor(() => expect(sourceLoad).toHaveBeenCalledTimes(1));
      target = acquireOutlineSession(targetTitle, targetTree);
      const targetLoad = vi.fn(async () => targetTree);
      removeTargetLoader = target.setAuthoritativeLoader("editable", targetLoad);
      expect(postCount).toBe(1);

      releaseSourceRepair();
      await vi.waitFor(() => expect(targetLoad).toHaveBeenCalled());
      await vi.waitFor(() => expect(postCount).toBe(2));
      expect(targetAtResume?.blocks[0]).toMatchObject({
        uid: "target-root",
        children: [
          expect.objectContaining({ uid: "existing", order_idx: 0 }),
          expect.objectContaining({
            uid: "tuid-moved",
            order_idx: 1,
            children: [expect.objectContaining({ uid: "tuid-child" })],
          }),
        ],
      });
      await vi.waitFor(() => expect(sync.pending).toBe(0));
    } finally {
      releaseSourceRepair();
      if (sourceRegistration.accepted) sourceRegistration.unregister();
      view.unmount();
      removeTargetLoader?.();
      target?.release();
      removeSourceLoader();
      source.release();
    }
  });

  test("outline rejection resumes later delivery only after active outline repair", async () => {
    let postCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== "/api/ops") return jsonResponse({ ok: true });
      postCount += 1;
      return postCount === 1
        ? jsonResponse({ detail: "bad op" }, 400)
        : jsonResponse({ ok: true });
    }));
    let releaseRepair!: () => void;
    const repairGate = new Promise<void>((done) => { releaseRepair = done; });
    const session = acquireOutlineSession(canonicalTitleOf("Outline repair target"), []);
    const load = vi.fn(async () => {
      await repairGate;
      return [];
    });
    const removeLoader = session.setAuthoritativeLoader("editable", load);
    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return <div data-testid="outline-resync">{sync.resyncGeneration}</div>;
    }

    const view = render(<SyncProvider replica={null}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    const rejected = sync.enqueue(
      [{ op: "delete", uid: uidOf("tuid-bad") }], ["page", "Outline repair target"],
    );
    session.applyLocal(rejected, [{ op: "delete", uid: uidOf("tuid-bad") }]);
    await expect(rejected.delivered).resolves.toMatchObject({ status: "failed" });
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));

    const later = sync.enqueue([{ op: "delete", uid: uidOf("tuid-later") }]);
    await Promise.resolve();
    expect(postCount).toBe(1);
    expect(screen.getByTestId("outline-resync")).toHaveTextContent("0");

    releaseRepair();
    await expect(later.delivered).resolves.toEqual({ status: "delivered" });
    expect(postCount).toBe(2);
    await vi.waitFor(() => {
      expect(screen.getByTestId("outline-resync")).toHaveTextContent("1");
    });

    view.unmount();
    removeLoader();
    session.release();
  });

  test("outline repair waits for a forced read after an existing stale automatic read", async () => {
    let postCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== "/api/ops") return jsonResponse({ ok: true });
      postCount += 1;
      return postCount === 1
        ? jsonResponse({ detail: "bad op" }, 400)
        : jsonResponse({ ok: true });
    }));
    const stale = (() => {
      let resolve!: (blocks: ReturnType<typeof block>[]) => void;
      const promise = new Promise<ReturnType<typeof block>[]>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    })();
    const forced = (() => {
      let resolve!: (blocks: ReturnType<typeof block>[]) => void;
      const promise = new Promise<ReturnType<typeof block>[]>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    })();
    const session = acquireOutlineSession(
      canonicalTitleOf("Outline forced target"), [block("tuid-u1", "optimistic")],
    );
    const loadForced = vi.fn(() => forced.promise);
    const removeLoader = session.setAuthoritativeLoader("editable", loadForced);
    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return <div data-testid="forced-repair">{
        sync.problem?.kind === "outline-rejected" ? sync.problem.repair : "none"
      }</div>;
    }
    const view = render(<SyncProvider replica={null}><Grab /></SyncProvider>);
    let later: ReturnType<Sync["enqueue"]> | undefined;
    try {
      await act(async () => { lastWs().open(); });
      const rejected = sync.enqueue(
        [{ op: "delete", uid: uidOf("tuid-bad") }], ["page", "Outline forced target"],
      );
      session.applyLocal(rejected, []);
      const existing = session.requestAuthoritative(() => stale.promise);
      await expect(rejected.delivered).resolves.toMatchObject({ status: "failed" });
      later = sync.enqueue(
        [{ op: "delete", uid: uidOf("tuid-later") }], ["page", "Outline forced target"],
      );
      session.applyLocal(later, []);

      stale.resolve([block("tuid-u1", "stale pre-rejection")]);
      await existing;
      await vi.waitFor(() => expect(loadForced).toHaveBeenCalledTimes(1));
      expect(postCount).toBe(1);
      expect(screen.getByTestId("forced-repair")).toHaveTextContent("running");

      forced.resolve([block("tuid-u1", "post-rejection authoritative")]);
      await expect(later.delivered).resolves.toEqual({ status: "delivered" });
      expect(postCount).toBe(2);
    } finally {
      stale.resolve([block("tuid-u1", "cleanup stale")]);
      forced.resolve([block("tuid-u1", "cleanup forced")]);
      view.unmount();
      removeLoader();
      session.release();
    }
  });

  test("outline repair enrolls a session opened before queue resume", async () => {
    let postCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== "/api/ops") return jsonResponse({ ok: true });
      postCount += 1;
      return postCount === 1
        ? jsonResponse({ detail: "bad op" }, 400)
        : jsonResponse({ ok: true });
    }));
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((done) => { releaseFirst = done; });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((done) => { releaseSecond = done; });
    const first = acquireOutlineSession(canonicalTitleOf("Dynamic repair first"), []);
    const firstLoad = vi.fn(async () => {
      await firstGate;
      return [];
    });
    const removeFirstLoader = first.setAuthoritativeLoader("editable", firstLoad);
    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return null;
    }
    const view = render(<SyncProvider replica={null}><Grab /></SyncProvider>);
    let second: ReturnType<typeof acquireOutlineSession> | undefined;
    let removeSecondLoader: (() => void) | undefined;
    try {
      await act(async () => { lastWs().open(); });
      const rejected = sync.enqueue(
        [{ op: "delete", uid: uidOf("tuid-bad") }], ["page", "Dynamic repair first"],
      );
      first.applyLocal(rejected, []);
      await expect(rejected.delivered).resolves.toMatchObject({ status: "failed" });
      await vi.waitFor(() => expect(firstLoad).toHaveBeenCalledTimes(1));

      second = acquireOutlineSession(canonicalTitleOf("Dynamic repair second"), []);
      const secondLoad = vi.fn(async () => {
        await secondGate;
        return [];
      });
      removeSecondLoader = second.setAuthoritativeLoader("editable", secondLoad);
      const later = sync.enqueue([{ op: "delete", uid: uidOf("tuid-later") }]);
      expect(postCount).toBe(1);

      releaseFirst();
      await vi.waitFor(() => expect(secondLoad).toHaveBeenCalledTimes(1));
      expect(postCount).toBe(1);

      releaseSecond();
      await expect(later.delivered).resolves.toEqual({ status: "delivered" });
      expect(postCount).toBe(2);
    } finally {
      releaseFirst();
      releaseSecond();
      view.unmount();
      removeSecondLoader?.();
      second?.release();
      removeFirstLoader();
      first.release();
    }
  });

  test("the Sync enqueue boundary registers a page ticket before its session opens", async () => {
    let releasePost!: () => void;
    const postGate = new Promise<void>((done) => { releasePost = done; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/ops") await postGate;
      return jsonResponse({ ok: true });
    }));
    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return null;
    }
    const view = render(<SyncProvider replica={null}><Grab /></SyncProvider>);
    const targetTitle = canonicalTitleOf("Same-page fallback target");
    const otherTitle = canonicalTitleOf("Unrelated fallback title");
    let target: ReturnType<typeof acquireOutlineSession> | undefined;
    let other: ReturnType<typeof acquireOutlineSession> | undefined;
    let removeLoader: (() => void) | undefined;
    try {
      await act(async () => { lastWs().open(); });
      const ticket = sync.enqueue(
        [{ op: "move", uid: uidOf("tuid-u1"), parent_uid: null, order_idx: orderIdxOf(0) }],
        ["page", targetTitle],
      );
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(
        "/api/ops", expect.anything(),
      ));
      target = acquireOutlineSession(targetTitle, [block("tuid-u1", "opened")]);
      const load = vi.fn(async () => [block("tuid-u1", "post-delivery")]);
      removeLoader = target.setAuthoritativeLoader("editable", load);
      other = acquireOutlineSession(otherTitle, [block("tuid-u2", "other old")]);
      const targetToken = target.beginAuthoritativeRead();
      const otherToken = other.beginAuthoritativeRead();
      target.receiveAuthoritative(targetToken, [block("tuid-u1", "pre-POST")]);
      other.receiveAuthoritative(otherToken, [block("tuid-u2", "other fresh")]);

      expect(target.getSnapshot().blocks[0].text).toBe("opened");
      expect(other.getSnapshot().blocks[0].text).toBe("other fresh");

      releasePost();
      await expect(ticket.delivered).resolves.toEqual({ status: "delivered" });
      await vi.waitFor(() => {
        expect(target!.getSnapshot().blocks[0].text).toBe("post-delivery");
      });
    } finally {
      releasePost();
      removeLoader?.();
      target?.release();
      other?.release();
      view.unmount();
    }
  });

  test("failed outline repair stays visible and Retry releases delivery", async () => {
    let postCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== "/api/ops") return jsonResponse({ ok: true });
      postCount += 1;
      return postCount === 1
        ? jsonResponse({ detail: "bad op" }, 400)
        : jsonResponse({ ok: true });
    }));
    const session = acquireOutlineSession(canonicalTitleOf("Retry outline repair"), []);
    let loadCount = 0;
    const removeLoader = session.setAuthoritativeLoader("editable", async () => {
      loadCount += 1;
      if (loadCount === 1) throw new Error("page read failed");
      return [];
    });
    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return <div data-testid="outline-problem">{
        sync.problem?.kind === "outline-rejected" ? sync.problem.repair : "none"
      }</div>;
    }

    const view = render(<SyncProvider replica={null}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    const rejected = sync.enqueue([{ op: "delete", uid: uidOf("tuid-bad") }]);
    await expect(rejected.delivered).resolves.toMatchObject({ status: "failed" });
    await vi.waitFor(() => {
      expect(screen.getByTestId("outline-problem")).toHaveTextContent("failed");
    });

    const later = sync.enqueue([{ op: "delete", uid: uidOf("tuid-later") }]);
    expect(postCount).toBe(1);
    await act(async () => { await sync.retryProblem(); });
    await expect(later.delivered).resolves.toEqual({ status: "delivered" });
    expect(loadCount).toBe(2);
    expect(postCount).toBe(2);

    view.unmount();
    removeLoader();
    session.release();
  });

  test("a failed outline repair is retried by the next reconnect", async () => {
    let postCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== "/api/ops") return jsonResponse({ ok: true });
      postCount += 1;
      return postCount === 1
        ? jsonResponse({ detail: "bad op" }, 400)
        : jsonResponse({ ok: true });
    }));
    const session = acquireOutlineSession(canonicalTitleOf("Reconnect outline repair"), []);
    let loadCount = 0;
    const removeLoader = session.setAuthoritativeLoader("editable", async () => {
      loadCount += 1;
      // The rejection arrives as the link drops: the repair's page read
      // finds no network.
      if (loadCount === 1) throw new TypeError("fetch failed");
      return [];
    });
    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return <div data-testid="outline-problem">{
        sync.problem?.kind === "outline-rejected" ? sync.problem.repair : "none"
      }</div>;
    }

    const view = render(<SyncProvider replica={null}><Grab /></SyncProvider>);
    try {
      await act(async () => { lastWs().open(); });
      const rejected = sync.enqueue([{ op: "delete", uid: uidOf("tuid-bad") }]);
      await expect(rejected.delivered).resolves.toMatchObject({ status: "failed" });
      await vi.waitFor(() => {
        expect(screen.getByTestId("outline-problem")).toHaveTextContent("failed");
      });
      await act(async () => { lastWs().drop(); });
      const later = sync.enqueue([{ op: "delete", uid: uidOf("tuid-later") }]);
      expect(postCount).toBe(1);

      await act(async () => { lastWs().open(); });

      await expect(later.delivered).resolves.toEqual({ status: "delivered" });
      expect(loadCount).toBe(2);
      expect(postCount).toBe(2);
      expect(screen.getByTestId("outline-problem")).toHaveTextContent("repaired");
    } finally {
      view.unmount();
      removeLoader();
      session.release();
    }
  });
});

describe("durable batches on connect", () => {
  test("leftover durable batches flush on first connect, then views resync", async () => {
    // a reload can kill an in-flight POST: the next session's first connect
    // must drain the leftover AND refetch views (they loaded server state
    // that predates the flush; the WS echo is filtered as this tab's own).
    // Deliberately a feed with nothing new on it: a first connect resyncs on
    // `viewsAreStale`, not on anything the cursor comparison could see.
    const fetchMock = stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", EMPTY_FEED],
      ["/api/ops", { ok: true }],
    ]);
    const replica = fakeReplicaForProvider();
    const rows = [{ id: pendingRowIdOf(1), batch_id: bid("leftover"),
                    ops: [{ op: "delete", uid: uidOf("tuid-u1") } as const], poisoned: false }];
    replica.pendingCount = async () => rows.length;
    replica.nextBatch = async () => rows[0] ?? null;
    replica.deleteBatch = async () => { rows.pop(); return { pending: 0 }; };
    render(<SyncProvider replica={replica}><Probe onBatch={() => undefined} /></SyncProvider>);
    await act(async () => { lastWs().open(); }); // first connect of this load
    expect(rows).toEqual([]); // drained
    const opsPosts = fetchMock.mock.calls.filter((c) => String(c[0]) === "/api/ops");
    expect(opsPosts.length).toBe(1);
    expect(screen.getByTestId("status").textContent).toBe("connected:1"); // resync
  });

  test("a durable batch's ack naming a skipped op bumps resyncGeneration (a " +
  "replica-backed tab's own feed tombstones the row, but nothing else " +
  "resyncs the view for it)", async () => {
    stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", EMPTY_FEED],
      ["/api/ops", {
        ok: true, ts: 1, applied: 1,
        skipped: [{ index: 0, op: "update_text", uid: uidOf("tuid-u1"),
                    reason: "block_not_found", note_page: canonicalTitleOf("2026-09-29") }],
      } satisfies OpsAck],
    ]);
    const replica = fakeReplicaForProvider();
    const rows: Array<{ id: PendingRowId; batch_id: BatchId;
                       ops: BlockOp[]; poisoned: boolean }> = [];
    let nextId = 1;
    replica.enqueue = async (ops, batchId) => {
      rows.push({ id: pendingRowIdOf(nextId++), batch_id: batchId, ops, poisoned: false });
      return { pending: rows.length, batchId };
    };
    replica.nextBatch = async () => rows.find((r) => !r.poisoned) ?? null;
    replica.deleteBatch = async (id) => {
      const i = rows.findIndex((r) => r.id === id);
      if (i !== -1) rows.splice(i, 1);
      return { pending: rows.length };
    };

    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); }); // first connect settles
    const before = sync.resyncGeneration;
    await act(async () => {
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]).delivered;
    });
    expect(sync.resyncGeneration).toBeGreaterThan(before);
    expect(rows).toEqual([]); // delivered normally alongside the resync bump
  });
});

describe("poison repair and startup marks", () => {
  test("poison repair is not a second writer of the pending count",
  async () => {
    // The queue's emitPending has exactly one caller for durable changes
    // (opQueue's setPendingCount) plus refreshPending as the door for an
    // outside re-read (see opQueue.ts's INVARIANT comment). If the repair
    // path instead assigns React state directly from deleteBatch's return
    // value, that value can disagree with the replica's own pendingCount —
    // and once it does, the badge shows the wrong number even though the
    // queue's internal bookkeeping (and every later same-valued publish) is
    // correct and gets suppressed as a no-op repeat.
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/ops") return jsonResponse({ detail: "bad op" }, 400);
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));
    const replica = fakeReplicaForProvider();
    const rows: Array<{ id: PendingRowId; batch_id: BatchId; ops: BlockOp[];
                       poisoned: boolean }> = [];
    replica.enqueue = async (ops, batchId) => {
      rows.push({ id: pendingRowIdOf(1), batch_id: batchId, ops, poisoned: false });
      return { pending: rows.filter((row) => !row.poisoned).length, batchId };
    };
    replica.nextBatch = async () => rows.find((row) => !row.poisoned) ?? null;
    replica.markPoisoned = async (id) => {
      rows.find((row) => row.id === id)!.poisoned = true;
      return { pending: rows.filter((row) => !row.poisoned).length, matched: true };
    };
    // The ground truth the queue is supposed to track and republish.
    replica.pendingCount = async () => rows.filter((row) => !row.poisoned).length;
    replica.pendingBatches = async () => [...rows];
    replica.prepareRecovery = async () => ({ token: "poison-lease", batches: [...rows] });
    replica.commitRecovery = async () => undefined;
    // Deliberately disagrees with pendingCount() above: a real deleteBatch
    // reporting a value from a moment other call sites have already moved
    // past is exactly the race the single-publisher invariant guards against.
    replica.deleteBatch = async (id) => {
      rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { pending: 3 };
    };

    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => {
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-bad") }]).settled;
    });
    await vi.waitFor(() => { expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "repaired",
    }); });

    // Nothing is legitimately pending: the only durable row was poisoned and
    // has now been deleted. The badge must reflect that, not deleteBatch's
    // unrelated stale return value.
    expect(sync.pending).toBe(0);
  });

  test("rejected batch repair finishes before resync and later delivery", async () => {
    let releaseSnapshot!: () => void;
    let snapshotHasStarted = false;
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    const posts: BatchId[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        const body = { batch_id: sentBatchId(init) };
        posts.push(body.batch_id);
        return body.batch_id === "bad-batch"
          ? jsonResponse({ detail: "bad op" }, 400)
          : jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") {
        snapshotHasStarted = true;
        await snapshotGate;
        return jsonResponse(SNAPSHOT);
      }
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));

    const replica = fakeReplicaForProvider();
    const rows: Array<{ id: PendingRowId; batch_id: BatchId; ops: BlockOp[];
                       poisoned: boolean }> = [];
    let nextId = 1;
    const trace: string[] = [];
    replica.init = async () => ({
      empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [],
    });
    replica.enqueue = async (ops) => {
      const id = pendingRowIdOf(nextId++);
      const batch_id = bid(id === 1 ? "bad-batch" : "good-batch");
      rows.push({ id, batch_id, ops, poisoned: false });
      return { pending: rows.filter((row) => !row.poisoned).length, batchId: batch_id };
    };
    replica.nextBatch = async () => rows.find((row) => !row.poisoned) ?? null;
    replica.markPoisoned = async (id) => {
      trace.push("mark poison");
      rows.find((row) => row.id === id)!.poisoned = true;
      return { pending: rows.filter((row) => !row.poisoned).length, matched: true };
    };
    replica.pendingCount = async () => rows.filter((row) => !row.poisoned).length;
    replica.pendingBatches = async () => [...rows];
    replica.prepareRecovery = async () => {
      trace.push("prepare repair");
      return { token: "poison-lease", batches: [...rows] };
    };
    replica.commitRecovery = async () => { trace.push("commit repair"); };
    replica.deleteBatch = async (id, batchId) => {
      trace.push(`delete ${id} ${batchId}`);
      rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { pending: rows.filter((row) => !row.poisoned).length };
    };

    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    const baselineResync = sync.resyncGeneration;
    await act(async () => {
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-bad") }]).settled;
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-good") }]).settled;
      await Promise.resolve();
    });
    await vi.waitFor(() => { expect(snapshotHasStarted).toBe(true); });

    expect(posts).toEqual(["bad-batch"]);
    expect(trace).toEqual(["mark poison", "prepare repair"]);
    expect(sync.resyncGeneration).toBe(baselineResync);

    await act(async () => { releaseSnapshot(); await snapshotGate; });
    await vi.waitFor(() => { expect(posts).toEqual(["bad-batch", "good-batch"]); });
    expect(trace).toEqual([
      // both deletes name the batch: the poison discard, then the drain's ack
      "mark poison", "prepare repair", "commit repair",
      "delete 1 bad-batch", "delete 2 good-batch",
    ]);
    expect(sync.resyncGeneration).toBe(baselineResync + 1);
  });

  test("discardProblem releases ownership before resuming, not only after the re-POST heals",
  async () => {
    // The re-POST discardProblem's own resume triggers is gated at its SECOND
    // attempt: the assertion below runs while that re-POST is still in flight,
    // before it could reject and (via a matched mark) repair its own way to a
    // release. That isolates discardProblem's release from Path B's natural
    // self-heal, which would otherwise make this pass even with the bug.
    let releaseRepost!: () => void;
    const repostGate = new Promise<void>((resolve) => { releaseRepost = resolve; });
    let badBatchPosts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        const body = { batch_id: sentBatchId(init) };
        if (body.batch_id === "bad-batch") {
          badBatchPosts += 1;
          if (badBatchPosts > 1) await repostGate;
          return jsonResponse({ detail: "bad op" }, 400);
        }
        return jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));

    const replica = fakeReplicaForProvider();
    const rows: Array<{ id: PendingRowId; batch_id: BatchId; ops: BlockOp[];
                       poisoned: boolean }> = [];
    let nextId = 1;
    replica.init = async () => ({
      empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [],
    });
    replica.enqueue = async (ops) => {
      const id = pendingRowIdOf(nextId++);
      const batch_id = bid(id === 1 ? "bad-batch" : "good-batch");
      rows.push({ id, batch_id, ops, poisoned: false });
      return { pending: rows.filter((row) => !row.poisoned).length, batchId: batch_id };
    };
    replica.nextBatch = async () => rows.find((row) => !row.poisoned) ?? null;
    // The mark RPC itself fails every time (not a match failure): the row stays
    // unpoisoned and deliverable, reaching problem.repair === "mark-failed"
    // mid-session, exactly the branch discardProblem's fix must release.
    replica.markPoisoned = async () => {
      throw new Error("Access Handles cannot be created");
    };
    replica.pendingCount = async () => rows.filter((row) => !row.poisoned).length;
    replica.pendingBatches = async () => [...rows];

    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => {
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-bad") }]).settled;
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(sync.problem).toMatchObject({
        kind: "rejected-batch", repair: "mark-failed",
      });
    });

    await act(async () => { await sync.discardProblem(); });
    // The still-unmarked row redelivers as designed; wait for that re-POST to
    // actually be in flight (gated, not yet rejected) before checking release.
    await vi.waitFor(() => { expect(badBatchPosts).toBeGreaterThan(1); });

    // Ownership was actually released, not merely "will heal once redelivered":
    // resetLocalData's own barrier guard must no longer see a repair in
    // progress, even though the re-POST above has not yet had a chance to
    // reject and repair its own way to a release.
    await act(async () => { await sync.resetReplica(true); });
    // syncState's "reset-failed" case stores the message in `resetError`, not
    // `error` (that field is the stalled-base default and stays ""); discarding
    // cleared `problem` to undefined first, so this is the only source of a
    // "reset-failed" problem here.
    expect(sync.problem).not.toMatchObject({
      reset: "failed", resetError: stringContaining("in progress"),
    });

    releaseRepost();
  });

  test("an unmatched poison mark releases ownership so delivery resumes and a later rebootstrap can run",
  async () => {
    // Composed across the real opQueue + replicaSync + SyncProvider stack (no
    // mocked queue below the provider), unlike the other two branch tests
    // above: this is the boundary the signal has to cross.
    const posts: BatchId[] = [];
    const trace: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        const body = { batch_id: sentBatchId(init) };
        posts.push(body.batch_id);
        return body.batch_id === "bad-batch"
          ? jsonResponse({ detail: "bad op" }, 400)
          : jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));

    const replica = fakeReplicaForProvider();
    const rows: Array<{ id: PendingRowId; batch_id: BatchId; ops: BlockOp[];
                       poisoned: boolean }> = [];
    let nextId = 1;
    replica.init = async () => ({
      empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [],
    });
    replica.enqueue = async (ops) => {
      const id = pendingRowIdOf(nextId++);
      const batch_id = bid(id === 1 ? "bad-batch" : "good-batch");
      rows.push({ id, batch_id, ops, poisoned: false });
      return { pending: rows.filter((row) => !row.poisoned).length, batchId: batch_id };
    };
    replica.nextBatch = async () => rows.find((row) => !row.poisoned) ?? null;
    // Path A: the row vanished between POST and mark (e.g. a concurrent manual
    // reset raced the drain) — nothing left to mark, so nothing matches.
    replica.markPoisoned = async (id) => {
      const idx = rows.findIndex((row) => row.id === id);
      if (idx !== -1) rows.splice(idx, 1);
      return { pending: rows.filter((row) => !row.poisoned).length, matched: false };
    };
    replica.prepareRecovery = async () => {
      trace.push("prepare repair");
      return { token: "poison-lease", batches: [...rows] };
    };
    replica.deleteBatch = async (id) => {
      const idx = rows.findIndex((row) => row.id === id);
      if (idx !== -1) rows.splice(idx, 1);
      return { pending: rows.filter((row) => !row.poisoned).length };
    };
    replica.pendingCount = async () => rows.filter((row) => !row.poisoned).length;
    replica.pendingBatches = async () => [...rows];

    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => {
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-bad") }]).settled;
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-good") }]).settled;
      await Promise.resolve();
    });
    await vi.waitFor(() => { expect(posts).toEqual(["bad-batch", "good-batch"]); });

    // No repair ever ran (nothing matched), yet delivery still resumed and a
    // later bootstrap-needed pull is not silently deferred.
    expect(trace).not.toContain("prepare repair");
    await act(async () => { await sync.resetReplica(true); });
    expect(sync.problem).not.toMatchObject({
      reset: "failed", resetError: stringContaining("in progress"),
    });
  });

  test("startup repairs durable poison before posting a later batch", async () => {
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    let snapshotStarted = false;
    const posts: BatchId[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sync/snapshot") {
        snapshotStarted = true;
        await snapshotGate;
        return jsonResponse(SNAPSHOT);
      }
      if (url === "/api/ops") {
        posts.push(sentBatchId(init));
        return jsonResponse({ ok: true });
      }
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));

    const rejectedOp = { op: "delete", uid: uidOf("rejected") } as const;
    const goodOp = { op: "delete", uid: uidOf("tuid-good") } as const;
    const rows = [
      { id: pendingRowIdOf(1), batch_id: bid("old-poison"), ops: [rejectedOp], poisoned: true },
      { id: pendingRowIdOf(2), batch_id: bid("later-good"), ops: [goodOp], poisoned: false },
    ];
    const replica = fakeReplicaForProvider();
    replica.init = async () => ({
      empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [...rows],
    });
    replica.poisonedBatches = async () => [{
      id: pendingRowIdOf(1), batch_id: bid("old-poison"), ops: [rejectedOp], status: 400,
      message: "request failed: 400 /api/ops",
    }];
    replica.pendingCount = async () => rows.filter((row) => !row.poisoned).length;
    replica.pendingBatches = async () => [...rows];
    replica.nextBatch = async () => rows.find((row) => !row.poisoned) ?? null;
    replica.prepareRecovery = async () => ({ token: "startup-poison", batches: [...rows] });
    replica.commitRecovery = async () => undefined;
    replica.deleteBatch = async (id) => {
      rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { pending: rows.filter((row) => !row.poisoned).length };
    };

    render(<SyncProvider replica={replica}><div /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });
    await vi.waitFor(() => { expect(snapshotStarted).toBe(true); });
    expect(posts).toEqual([]);

    await act(async () => { releaseSnapshot(); await snapshotGate; });
    await vi.waitFor(() => { expect(posts).toEqual(["later-good"]); });
    expect(rows).toEqual([]);
  });

  test("reload retries only the durable mark and surfaces failure before startup",
  async () => {
    const posts: BatchId[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        const batchId = sentBatchId(init);
        posts.push(batchId);
        return batchId === "bad-batch"
          ? jsonResponse({ detail: "bad op" }, 400)
          : jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));

    const replica = fakeReplicaForProvider();
    const rows: Array<{ id: PendingRowId; batch_id: BatchId; ops: BlockOp[];
                       poisoned: boolean }> = [];
    let nextId = 1;
    let markAttempts = 0;
    let poisonDiscoveryCalls = 0;
    let initCalls = 0;
    replica.enqueue = async (ops) => {
      const id = pendingRowIdOf(nextId++);
      const batch_id = bid(id === 1 ? "bad-batch" : "later-good");
      rows.push({ id, batch_id, ops, poisoned: false });
      return { pending: rows.filter((row) => !row.poisoned).length, batchId: batch_id };
    };
    replica.nextBatch = async () => rows.find((row) => !row.poisoned) ?? null;
    replica.pendingCount = async () => rows.filter((row) => !row.poisoned).length;
    replica.pendingBatches = async () => [...rows];
    replica.markPoisoned = async (id) => {
      markAttempts += 1;
      if (markAttempts <= 2) throw new Error(`mark unavailable ${markAttempts}`);
      rows.find((row) => row.id === id)!.poisoned = true;
      return { pending: rows.filter((row) => !row.poisoned).length, matched: true };
    };
    replica.poisonedBatches = async () => {
      poisonDiscoveryCalls += 1;
      return rows.filter((row) => row.poisoned).map((row) => ({
        id: row.id, batch_id: row.batch_id, ops: row.ops,
        status: 400, message: "request failed: 400 /api/ops",
      }));
    };
    replica.init = async () => {
      initCalls += 1;
      return { empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
               plainSpaceTitleCanonicalization: false, pendingBatches: [...rows] };
    };
    replica.prepareRecovery = async () => ({ token: "reload-poison", batches: [...rows] });
    replica.commitRecovery = async () => undefined;
    replica.deleteBatch = async (id) => {
      rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { pending: rows.filter((row) => !row.poisoned).length };
    };

    const firstPage = createOpQueue(replica);
    firstPage.enqueue([{ op: "delete", uid: uidOf("tuid-bad") }]);
    firstPage.enqueue([{ op: "delete", uid: uidOf("tuid-good") }]);
    await firstPage.settled();
    await firstPage.drain();
    firstPage.dispose();
    expect(posts).toEqual(["bad-batch"]);
    expect(markAttempts).toBe(1);

    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await vi.waitFor(() => { expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "mark-failed",
    }); });

    expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "mark-failed",
      event: { batch_id: "bad-batch" }, error: "mark unavailable 2",
    });
    expect(posts).toEqual(["bad-batch"]); // reload never redelivered either row
    expect(markAttempts).toBe(2); // startup performed mark-only retry
    expect(poisonDiscoveryCalls).toBe(0);
    expect(initCalls).toBe(0);

    await act(async () => { await sync.retryProblem(); });
    await vi.waitFor(() => { expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "repaired",
    }); });

    expect(markAttempts).toBe(3);
    expect(posts.filter((batchId) => batchId === "bad-batch")).toHaveLength(1);
    expect(poisonDiscoveryCalls).toBe(1);
    expect(initCalls).toBe(1);
  });

  test("startup repairs returned marks even when poison discovery fails", async () => {
    const event = {
      id: pendingRowIdOf(1), batch_id: "bad-batch",
      ops: [{ op: "delete", uid: uidOf("tuid-bad") } as const],
      status: 400, message: "request failed: 400 /api/ops",
    };
    localStorage.setItem("pkm.poison-mark-intents.v1", JSON.stringify({
      version: 1, intents: [event],
    }));
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    let snapshotStarted = false;
    const posts: BatchId[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sync/snapshot") {
        snapshotStarted = true;
        await snapshotGate;
        return jsonResponse(SNAPSHOT);
      }
      if (url === "/api/ops") {
        posts.push(sentBatchId(init));
        return jsonResponse({ ok: true });
      }
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));
    const rows = [
      { id: pendingRowIdOf(1), batch_id: bid("bad-batch"), ops: [...event.ops], poisoned: false },
      { id: pendingRowIdOf(2), batch_id: bid("later-good"),
        ops: [{ op: "delete", uid: uidOf("tuid-good") } as const], poisoned: false },
    ];
    const replica = fakeReplicaForProvider();
    let discoveryCalls = 0;
    let initCalls = 0;
    replica.markPoisoned = async (id) => {
      rows.find((row) => row.id === id)!.poisoned = true;
      return { pending: rows.filter((row) => !row.poisoned).length, matched: true };
    };
    replica.poisonedBatches = async () => {
      discoveryCalls += 1;
      throw new Error("poison discovery unavailable");
    };
    replica.pendingCount = async () => rows.filter((row) => !row.poisoned).length;
    replica.pendingBatches = async () => [...rows];
    replica.nextBatch = async () => rows.find((row) => !row.poisoned) ?? null;
    replica.init = async () => {
      initCalls += 1;
      return { empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
               plainSpaceTitleCanonicalization: false, pendingBatches: [...rows] };
    };
    replica.prepareRecovery = async () => ({ token: "returned-mark", batches: [...rows] });
    replica.commitRecovery = async () => undefined;
    replica.deleteBatch = async (id) => {
      rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { pending: rows.filter((row) => !row.poisoned).length };
    };

    render(<SyncProvider replica={replica}><div /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });
    await vi.waitFor(() => { expect(discoveryCalls).toBe(1); });

    expect(snapshotStarted).toBe(true);
    expect(initCalls).toBe(0);
    expect(posts).toEqual([]);

    await act(async () => { releaseSnapshot(); await snapshotGate; });
  });

  test("startup discovery failure without fallback is visible and retryable",
  async () => {
    const replica = fakeReplicaForProvider();
    let discoveryCalls = 0;
    let initCalls = 0;
    replica.poisonedBatches = async () => {
      discoveryCalls += 1;
      if (discoveryCalls === 1) throw new Error("poison discovery unavailable");
      return [];
    };
    replica.init = async () => {
      initCalls += 1;
      return { empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
               plainSpaceTitleCanonicalization: false, pendingBatches: [] };
    };
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });
    await vi.waitFor(() => { expect(discoveryCalls).toBe(1); });

    expect(sync.problem).toMatchObject({
      kind: "poison-discovery", error: "poison discovery unavailable",
    });
    // Availability is derived from the typed error alone: a plain Error is not
    // the worker's typed ReplicaUnusableError, so availabilityOf(error) is
    // null here and the gate stays up without a separate init() probe asking
    // twice.
    expect(initCalls).toBe(0);
    expect(sync.replicaMode).toBe("starting");

    await act(async () => { await sync.retryProblem(); });
    expect(discoveryCalls).toBe(2);
    // Retry must actually start syncing, not merely re-run discovery.
    expect(initCalls).toBe(1);
    expect(sync.replicaMode).toBe("ready");
  });
});

// --- an unopenable replica must not hold the startup gate ---

/** A replica whose database can never be opened: every handler that reaches
 * `db()` rejects with the worker's latched ReplicaUnusableError, and only
 * `init()` reports the failure as a value the way the real worker does
 * (workerHandlers.ts). The message is a parameter because the open error's
 * cause must not matter to how the session recovers. */
function unopenableReplica(
  message = "Access Handles cannot be created if there is another open Access Handle",
): Replica & { log: string[]; initCalls: () => number } {
  const replica = fakeReplicaForProvider();
  let initCalls = 0;
  // A real worker latches its failed open, so every call — init() included —
  // replays one ReplicaUnusableError. The fixture has to do the same or it
  // is testing a replica that cannot exist.
  const unusable = new ReplicaUnusableError(message);
  const dead = () => Promise.reject(unusable);
  replica.init = () => { initCalls += 1; return dead(); };
  replica.poisonedBatches = dead;
  replica.pendingBatches = dead;
  replica.pendingCount = dead;
  replica.enqueue = dead;
  replica.nextBatch = dead;
  return Object.assign(replica, { initCalls: () => initCalls });
}

describe("a replica worker that dies mid-session", () => {
  test("the next pull ends offline editing and raises the online-only banner",
  async () => {
    stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", { ...EMPTY_FEED, next_since: 9, latest_seq: 9 }],
      ["/api/ops", { ok: true }],
    ]);
    const replica = fakeReplicaForProvider();
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    expect(sync.replicaMode).toBe("ready");

    const dead = new RpcLifecycleError("worker-error", "replica worker failed");
    replica.pendingBatches = () => Promise.reject(dead);
    await act(async () => { lastWs().message({ type: "seq", seq: 12 }); });
    await vi.waitFor(() => { expect(sync.replicaMode).toBe("no-replica"); });
    expect(sync.problem).toMatchObject({
      kind: "replica-unusable", error: "replica worker failed" });

    // offline, a dead replica can neither serve reads nor keep edits
    await act(async () => { lastWs().drop(); });
    expect(sync.status).toBe("reconnecting");
    expect(sync.canEdit).toBe(false);
  });
});

describe("an unopenable replica", () => {
  test("an unopenable replica delivers queued ops online instead of stranding them",
  async () => {
    const posts: BatchId[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        posts.push(sentBatchId(init));
        return jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));
    const replica = unopenableReplica();
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });

    await act(async () => {
      sync.enqueue([{ op: "delete", uid: uidOf("typed-while-dead") }]);
    });

    await vi.waitFor(() => { expect(posts).toHaveLength(1); });
    expect(sync.replicaMode).toBe("no-replica");
    // and it says so, rather than degrading silently
    expect(sync.problem).toMatchObject({ kind: "replica-unusable" });
  });

  async function runDead(message: string) {
    const posts: Array<{ ops: Array<Record<string, unknown>> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        posts.push({ ops: sentOps(init) });
        return jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={unopenableReplica(message)}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });
    await vi.waitFor(() => { expect(sync.replicaMode).toBe("no-replica"); });
    await act(async () => {
      sync.enqueue([{ op: "update_text", uid: uidOf("tuid-u1"), text: "typed while dead" }]);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    return { posts, sync: () => sync };
  }

  test("an SAH-contention unopenable replica delivers the edit", async () => {
    const { posts } = await runDead(
      "Access Handles cannot be created if there is another open Access Handle");
    expect(posts).toHaveLength(1);
  });

  test("a NON-whitelisted unopenable replica delivers the edit too", async () => {
    // Ops are retained by the availability TYPE of the enqueue failure, not by
    // matching specific error messages: a message not on any whitelist must
    // still deliver, not silently drop the edit and rebase the active outline
    // to server state. Deliberately does NOT pin sync.problem — a delivery
    // problem can legitimately take precedence over the background
    // replica-unusable report.
    const { posts } = await runDead("OPFS is not available in this browser");
    expect(posts).toHaveLength(1);
  });

  test("an online-only session's update_text still carries a base_text_hash",
  async () => {
    // What this can and cannot prove: SyncProvider.enqueue takes whatever ops
    // it is given. The provider is NOT where base_text_hash is stamped, and
    // must not be — there is no block tree here to hash against. Stamping is
    // pinned by baseTextHash.test.ts and by the useOutline/undoManager tests.
    // What THIS test pins is the lane: with no replica, the in-memory fallback
    // posts head.ops verbatim, so a lane that stripped or reordered op fields
    // would strand the conflict guard exactly where it is needed most.
    const bodies: Array<{ ops: Array<Record<string, unknown>> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        bodies.push({ ops: sentOps(init) });
        return jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));
    const replica = unopenableReplica();
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });
    await vi.waitFor(() => { expect(sync.replicaMode).toBe("no-replica"); });
    await act(async () => {
      sync.enqueue([{ op: "update_text", uid: uidOf("block-1"), text: "edited online-only",
                      base_text_hash: sha256Hex("hello") }]);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    // The VALUE, not just the field: a lane that carried the property through
    // but mangled its contents would guard nothing.
    expect(bodies[0].ops[0].base_text_hash).toEqual(sha256Hex("hello"));
  });

  test("a reconnect in a no-replica session still bumps resyncGeneration", async () => {
    // A no-replica session's drain must not fall through to replica.nextBatch()
    // on a replica already known dead — that would end every drain in failed()
    // (a ~5s backoff, forever), so drain() never returns "drained",
    // finishReconnect never runs, and views are never told to refetch: changes
    // made elsewhere while this tab was disconnected would stay invisible until
    // the user navigated.
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/ops") return jsonResponse({ ok: true });
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));
    const replica = unopenableReplica();
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });
    await vi.waitFor(() => { expect(sync.replicaMode).toBe("no-replica"); });
    const before = sync.resyncGeneration;

    await act(async () => { lastWs().drop(); await Promise.resolve(); });
    await act(async () => { lastWs().open(); await Promise.resolve(); });

    await vi.waitFor(() => { expect(sync.resyncGeneration).toBeGreaterThan(before); });
  });

  test("a replica that cannot be opened never starts syncing", async () => {
    // Why this is safe without a `disabled` flag: the worker latches its failed
    // open until close(), so start() -> init() rejects for the whole session
    // and can never resume delivery with poison discovery SKIPPED — the exact
    // ordering hazard the recovery barrier exists to prevent. The commitment
    // lives where the commitment happens.
    //
    // A fixture whose init() succeeds on a second call would be testing a
    // replica that cannot exist; the property it used to guard (the provider
    // must not call start() again) is now guarded by the latch itself, so
    // unopenableReplica()'s own permanently-rejecting init is enough here.
    const feeds: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/ops") return jsonResponse({ ok: true });
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) {
        // A tab without a replica reads the feed too, from its head.
        if (url.includes("since=0")) feeds.push(url);
        return jsonResponse(EMPTY_FEED);
      }
      return jsonResponse({ detail: "not found" }, 404);
    }));
    const replica = unopenableReplica();
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });
    await vi.waitFor(() => { expect(sync.replicaMode).toBe("no-replica"); });

    // A reconnect issues start(); it must stay a no-op for the whole session.
    await act(async () => { lastWs().drop(); await Promise.resolve(); });
    await act(async () => { lastWs().open(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    expect(sync.replicaMode).toBe("no-replica");
    expect(feeds).toEqual([]);
  });
});

describe("the poison gate and repair problems", () => {
  /** Models the real worker's open memoisation (`dbPromise` in
   * workerHandlers.ts): one failed open is cached and replayed to every
   * handler, and — crucially — is NOT cleared by any handler's rejection,
   * including `init()`'s. Contention here would clear after the first real
   * attempt, so a worker that re-armed its open WOULD succeed on a second
   * attempt; that this double never does is the property
   * `workerHandlers.test.ts` pins directly ("a failed open stays latched").
   * This test guards the other half: that the provider does not reach the
   * database by some other route once the barrier is lifted.
   * `unopenableReplica()` above is permanently dead and cannot express the
   * race at all. The internal `db()` rejection must be a
   * `ReplicaUnusableError` (not a plain `Error`), because `availabilityOf` —
   * not a second call to `init()` — is what SyncProvider consults to decide
   * "unusable"; a plain `Error` would make this test pass vacuously by never
   * lifting the barrier at all. */
  function racingReplica(): Replica & { log: string[] } {
    const log: string[] = [];
    let state: "unopened" | "failed" | "open" = "unopened";
    let contended = true;
    const sah = () => new ReplicaUnusableError(
      "Access Handles cannot be created if there is another open Access Handle");
    const db = async (): Promise<void> => {
      if (state === "open") return;
      if (state === "failed") throw sah();       // memoised rejection, replayed
      if (contended) { contended = false; state = "failed"; throw sah(); }
      state = "open";
    };
    const rejected = { op: "delete", uid: uidOf("rejected") } as const;
    const rows = [
      { id: pendingRowIdOf(7), batch_id: bid("rejected-last-session"), ops: [rejected], poisoned: true },
      { id: pendingRowIdOf(8), batch_id: bid("queued-behind-poison"),
        ops: [{ op: "delete", uid: uidOf("behind") } as const], poisoned: false },
    ];
    const replica = fakeReplicaForProvider();
    replica.init = async () => {
      log.push("init");
      try {
        await db();
      } catch {
        // Deliberately does NOT reset `state`: the real worker leaves its
        // memoised rejection in place so the database stays latched shut.
        return { empty: true, cursor: seqOf(0), generation: null, schemaMismatch: false,
                 plainSpaceTitleCanonicalization: false, pendingBatches: [] };
      }
      return { empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
               plainSpaceTitleCanonicalization: false, pendingBatches: [...rows] };
    };
    replica.poisonedBatches = async () => {
      log.push("poisonedBatches");
      await db();
      return rows.filter((row) => row.poisoned).map((row) => ({
        id: row.id, batch_id: row.batch_id, ops: [...row.ops],
        status: 400, message: "request failed: 400 /api/ops",
      }));
    };
    replica.nextBatch = async () => {
      log.push("nextBatch");
      await db();
      return rows.find((row) => !row.poisoned) ?? null;
    };
    replica.deleteBatch = async (id) => {
      await db();
      rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { pending: rows.filter((row) => !row.poisoned).length };
    };
    replica.pendingCount = async () => {
      await db();
      return rows.filter((row) => !row.poisoned).length;
    };
    return Object.assign(replica, { log });
  }

  test("a session that declared the replica unavailable must not drain a queue it never checked for poison",
  async () => {
    // The hazard this guards is a database that RE-ARMS
    // after being declared unavailable — the barrier lift then lets resume()'s
    // kick drain through a database that now opens, delivering a batch queued
    // behind an undiscovered poison row, which is precisely what the barrier
    // exists to prevent. The worker's latch (and this fixture's `state` staying
    // "failed" forever, never reset on the caught rejection) is what makes that
    // impossible; this test is the only one that can still express the race at
    // all, since unopenableReplica() is permanently dead.
    const posts: BatchId[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        posts.push(sentBatchId(init));
        return jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));
    const replica = racingReplica();
    render(<SyncProvider replica={replica}><div /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    expect(posts).not.toContain("queued-behind-poison");
  });

  test("a KNOWN-rejected batch still holds the gate when it cannot be repaired",
  async () => {
    // The deliberate asymmetry: with no evidence of a rejected batch an
    // unopenable replica falls back to online-only, but retained mark intents
    // ARE evidence, and delivering past one would post ahead of a batch the
    // server already rejected. This path keeps its gate and its Retry banner.
    localStorage.setItem("pkm.poison-mark-intents.v1", JSON.stringify({
      version: 1,
      intents: [{ id: 1, batch_id: "bad-batch",
                  ops: [{ op: "delete", uid: uidOf("tuid-bad") }],
                  status: 400, message: "request failed: 400 /api/ops" }],
    }));
    const posts: BatchId[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        posts.push(sentBatchId(init));
        return jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));
    const replica = unopenableReplica();
    replica.markPoisoned = async () => {
      throw new Error("Access Handles cannot be created");
    };
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });

    await act(async () => {
      sync.enqueue([{ op: "delete", uid: uidOf("typed-while-wedged") }]);
    });
    await act(async () => { await Promise.resolve(); });

    expect(posts).toEqual([]);
    expect(replica.initCalls()).toBe(0);
  });

  test("discarding an unmarkable intent releases the wedge into online-only",
  async () => {
    // The gate above is correct but is otherwise inescapable — the intent
    // clears only after a successful markPoisoned, which an unopenable replica
    // can never perform, wedging every future session. Discard is the explicit
    // way out: drop the intents, then rejoin the online-only fallback. Safe
    // because the unmarked batch redelivers if the replica ever opens again,
    // and the server rejects it into the normal poison → repair flow.
    localStorage.setItem("pkm.poison-mark-intents.v1", JSON.stringify({
      version: 1,
      intents: [{ id: 1, batch_id: "bad-batch",
                  ops: [{ op: "delete", uid: uidOf("tuid-bad") }],
                  status: 400, message: "request failed: 400 /api/ops" }],
    }));
    const posts: BatchId[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        posts.push(sentBatchId(init));
        return jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));
    const replica = unopenableReplica();
    replica.markPoisoned = async () => {
      throw new Error("Access Handles cannot be created");
    };
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); await Promise.resolve(); });
    await act(async () => {
      sync.enqueue([{ op: "delete", uid: uidOf("typed-while-wedged") }]);
    });
    await act(async () => { await Promise.resolve(); });
    expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "mark-failed",
    });
    expect(posts).toEqual([]);

    await act(async () => { await sync.discardProblem(); });
    await act(async () => { await Promise.resolve(); });

    expect(localStorage.getItem("pkm.poison-mark-intents.v1")).toBeNull();
    // The edit typed while wedged delivers instead of dying with the tab.
    expect(posts).toHaveLength(1);
    // Never the rejected batch itself: nothing may deliver what the server
    // already rejected.
    expect(posts).not.toContain("bad-batch");
    expect(sync.problem).toMatchObject({ kind: "replica-unusable" });
    expect(sync.replicaMode).toBe("no-replica");
  });

  test("failed poison repair stays visible and Retry succeeds without reapplying it", async () => {
    let snapshotCalls = 0;
    const posts: BatchId[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        const batchId = sentBatchId(init);
        posts.push(batchId);
        return batchId === "bad-batch"
          ? jsonResponse({ detail: "bad op" }, 400)
          : jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") {
        snapshotCalls += 1;
        return snapshotCalls === 1
          ? jsonResponse({ detail: "snapshot unavailable" }, 503)
          : jsonResponse(SNAPSHOT);
      }
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));

    const replica = fakeReplicaForProvider();
    const rows: Array<{ id: PendingRowId; batch_id: BatchId; ops: BlockOp[];
                       poisoned: boolean }> = [];
    let nextId = 1;
    replica.init = async () => ({
      empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [],
    });
    replica.enqueue = async (ops) => {
      const id = pendingRowIdOf(nextId++);
      const batch_id = bid(id === 1 ? "bad-batch" : "good-batch");
      rows.push({ id, batch_id, ops, poisoned: false });
      return { pending: rows.filter((row) => !row.poisoned).length, batchId: batch_id };
    };
    replica.nextBatch = async () => rows.find((row) => !row.poisoned) ?? null;
    replica.markPoisoned = async (id) => {
      rows.find((row) => row.id === id)!.poisoned = true;
      return { pending: rows.filter((row) => !row.poisoned).length, matched: true };
    };
    replica.pendingCount = async () => rows.filter((row) => !row.poisoned).length;
    replica.pendingBatches = async () => [...rows];
    replica.prepareRecovery = async () => ({ token: `lease-${snapshotCalls}`, batches: [...rows] });
    replica.commitRecovery = async () => undefined;
    replica.abortRecovery = async () => undefined;
    replica.deleteBatch = async (id) => {
      rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { pending: rows.filter((row) => !row.poisoned).length };
    };

    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => {
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-bad") }]).settled;
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-good") }]).settled;
    });
    await vi.waitFor(() => { expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "failed",
    }); });
    expect(sync.status).toBe("connected");
    expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "failed",
      event: { batch_id: "bad-batch", status: 400 },
      error: "request failed: 503 /api/sync/snapshot: snapshot unavailable",
    });
    expect(posts).toEqual(["bad-batch"]);

    const controls = sync as unknown as {
      retryProblem(): Promise<void>;
      dismissProblem(): void;
    };
    expect(controls.retryProblem).toBeTypeOf("function");
    expect(controls.dismissProblem).toBeTypeOf("function");
    act(() => { controls.dismissProblem(); });
    expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "failed",
    });

    await act(async () => { await controls.retryProblem(); });
    await vi.waitFor(() => { expect(posts).toEqual(["bad-batch", "good-batch"]); });
    expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "repaired",
    });
    expect(snapshotCalls).toBe(2);

    act(() => { controls.dismissProblem(); });
    expect(sync.problem).toBeUndefined();
    await act(async () => { await Promise.resolve(); });
    expect(posts).toEqual(["bad-batch", "good-batch"]);
  });

  test("the session reads the freshest problem for same-tick dispatches: a dismiss " +
  "racing a new repair-started must not erase it", async () => {
    let snapshotCalls = 0;
    const posts: BatchId[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL,
                                        init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ops") {
        const batchId = sentBatchId(init);
        posts.push(batchId);
        return batchId === "bad-batch" || batchId === "bad-batch-2"
          ? jsonResponse({ detail: "bad op" }, 400)
          : jsonResponse({ ok: true });
      }
      if (url === "/api/sync/snapshot") {
        snapshotCalls += 1;
        return snapshotCalls === 1
          ? jsonResponse({ detail: "snapshot unavailable" }, 503)
          : jsonResponse(SNAPSHOT);
      }
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ detail: "not found" }, 404);
    }));

    const replica = fakeReplicaForProvider();
    const rows: Array<{ id: PendingRowId; batch_id: BatchId; ops: BlockOp[];
                       poisoned: boolean }> = [];
    let nextId = 1;
    replica.init = async () => ({
      empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [],
    });
    replica.enqueue = async (ops) => {
      const id = pendingRowIdOf(nextId++);
      const batchId = bid(id === 1 ? "bad-batch" : id === 2 ? "good-batch" : "bad-batch-2");
      rows.push({ id, batch_id: batchId, ops, poisoned: false });
      return { pending: rows.filter((row) => !row.poisoned).length, batchId };
    };
    replica.nextBatch = async () => rows.find((row) => !row.poisoned) ?? null;
    replica.markPoisoned = async (id) => {
      rows.find((row) => row.id === id)!.poisoned = true;
      return { pending: rows.filter((row) => !row.poisoned).length, matched: true };
    };
    replica.pendingCount = async () => rows.filter((row) => !row.poisoned).length;
    replica.pendingBatches = async () => [...rows];
    let prepareCalls = 0;
    let reachedThirdRebase!: () => void;
    const thirdRebase = new Promise<void>((resolve) => { reachedThirdRebase = resolve; });
    replica.prepareRecovery = async () => {
      prepareCalls += 1;
      if (prepareCalls < 3) return { token: `lease-${prepareCalls}`, batches: [...rows] };
      // The third repair (bad-batch-2's) is left permanently mid-flight so its
      // "running" problem state cannot itself progress to repaired/failed
      // before the same-tick dismiss below is dispatched.
      reachedThirdRebase();
      return new Promise<never>(() => undefined);
    };
    replica.commitRecovery = async () => undefined;
    replica.abortRecovery = async () => undefined;
    replica.deleteBatch = async (id) => {
      rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { pending: rows.filter((row) => !row.poisoned).length };
    };

    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => {
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-bad") }]).settled;
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-good") }]).settled;
    });
    await vi.waitFor(() => { expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "failed",
    }); });

    const controls = sync as unknown as { retryProblem(): Promise<void> };
    await act(async () => { await controls.retryProblem(); });
    await vi.waitFor(() => { expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "repaired",
    }); });
    expect(posts).toEqual(["bad-batch", "good-batch"]);

    // Same-tick race: a new batch is rejected (repair-started fires, replacing
    // the still-visible "repaired" problem) and, before React can re-render,
    // dismissProblem() is invoked. dismissProblem must judge the freshest
    // problem (now "running"), not the stale "repaired" snapshot from before
    // this tick -- otherwise it wrongly dismisses the live repair.
    await act(async () => {
      sync.enqueue([{ op: "delete", uid: uidOf("tuid-bad2") }]);
      await thirdRebase;
      sync.dismissProblem();
    });

    expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "running", event: { batch_id: "bad-batch-2" },
    });
  });
});

describe("offline and cold start", () => {
  test("gateway: requests reach the network until the socket has actually dropped", async () => {
    stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", EMPTY_FEED],
      ["/api/ops", { ok: true }],
      ["/api/x", { net: true }],
    ]);
    const replica = fakeReplicaForProvider();
    replica.localApi = async () =>
      ({ handled: true, status: 200, body: { local: true } });
    const { unmount } = render(<SyncProvider replica={replica}><div /></SyncProvider>);
    // "connecting" is not offline: the network is reachable before the socket
    // finishes its handshake (a reload lands here with hot caches)
    await expect(apiFetch("/api/x")).resolves.toEqual({ net: true });
    await act(async () => { lastWs().open(); });
    await expect(apiFetch("/api/x")).resolves.toEqual({ net: true });
    // only a dropped socket routes reads to the replica shim
    await act(async () => { lastWs().drop(); });
    await expect(apiFetch("/api/x")).resolves.toEqual({ local: true });
    unmount(); // deregisters the gateway for later tests
  });

  test("a replica read while connected pulls what the server has first", async () => {
    const fetchMock = stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", EMPTY_FEED],
      ["/api/ops", { ok: true }],
    ]);
    const pulls = () => fetchMock.mock.calls.filter(
      ([url]) => String(url).startsWith("/api/sync/changes")).length;
    const replica = fakeReplicaForProvider();
    const pullsAtAsk: number[] = [];
    replica.localApi = async () => {
      pullsAtAsk.push(pulls());
      return { handled: true, status: 200, body: { local: true } };
    };
    const { unmount } = render(<SyncProvider replica={replica}><div /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const before = pulls();
    const onBehind = vi.fn();
    await expect(replicaFetch("/api/page/X", onBehind)).resolves.toEqual({ local: true });
    expect(pullsAtAsk).toEqual([before + 1]);
    expect(onBehind).not.toHaveBeenCalled();

    // a pull that fails leaves an answer that may lack something
    fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 500 }));
    await expect(replicaFetch("/api/page/X", onBehind)).resolves.toEqual({ local: true });

    expect(onBehind).toHaveBeenCalledTimes(1);

    // offline there is nothing to pull from, and the reconnect resyncs
    await act(async () => { lastWs().drop(); });
    const dropped = pulls();
    await expect(replicaFetch("/api/page/X", onBehind)).resolves.toEqual({ local: true });
    expect(pullsAtAsk[2]).toBe(dropped);
    expect(onBehind).toHaveBeenLastCalledWith("offline");
    unmount();
  });

  test("a replica read waits only so long for a pull that hangs", async () => {
    const fetchMock = stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", EMPTY_FEED],
      ["/api/ops", { ok: true }],
    ]);
    const replica = fakeReplicaForProvider();
    replica.localApi = async () =>
      ({ handled: true, status: 200, body: { local: true } });
    const { unmount } = render(<SyncProvider replica={replica}><div /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    vi.useFakeTimers();
    const pull = defer<Response>();
    fetchMock.mockImplementationOnce(() => pull.promise);
    const answered = vi.fn();
    const caughtUp = vi.fn();
    void replicaFetch("/api/page/X", (until) => { void Promise.resolve(until).then(caughtUp); })
      .then(answered);
    await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS - 1);
    expect(answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(answered).toHaveBeenCalledExactlyOnceWith({ local: true });
    expect(caughtUp).not.toHaveBeenCalled();

    // that pull fails, and the one the backoff sends finishes
    pull.resolve(new Response("{}", { status: 500 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(caughtUp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RETRY_BASE_MS);
    expect(caughtUp).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    unmount();
  });

  test("a replica that the pull shows to be stalled answers no read", async () => {
    const fetchMock = stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", EMPTY_FEED],
      ["/api/ops", { ok: true }],
    ]);
    const replica = fakeReplicaForProvider();
    replica.localApi = async () => ({ handled: true, status: 200, body: {} });
    const { unmount } = render(<SyncProvider replica={replica}><div /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    fetchMock.mockImplementation(async () => new Response("{}", { status: 500 }));
    const answers: unknown[] = [];
    const onBehind = () => undefined;
    for (let i = 0; i < 3; i++) {
      await act(async () => { answers.push(await replicaFetch("/api/page/X", onBehind)); });
    }
    expect(answers).toEqual([{}, {}, null]);
    unmount();
  });

  test("a replica answers once a refused batch is marked, repaired or not",
  async () => {
    let repairable = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/ops") return jsonResponse({ detail: "refused" }, 400);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse(SNAPSHOT, repairable ? 200 : 500);
    }));
    const replica = fakeReplicaForProvider();
    replica.localApi = async () => ({ handled: true, status: 200, body: {} });
    const batchId = bid("refused");
    let queued = false;
    replica.enqueue = async (ops) => {
      queued = true;
      replica.nextBatch = async () => queued
        ? { id: pendingRowIdOf(1), batch_id: batchId, ops, poisoned: false }
        : null;
      return { pending: 1, batchId };
    };
    let markable = false;
    replica.markPoisoned = async () => {
      if (!markable) throw new Error("the mark failed");
      queued = false;
      return { pending: 0, matched: true };
    };
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    const { unmount } = render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const onBehind = () => undefined;
    await expect(replicaFetch("/api/page/X", onBehind)).resolves.toEqual({});

    // Until the mark lands, the replica cannot tell the batch was refused.
    repairable = false;
    await act(async () => {
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]).settled;
    });
    await vi.waitFor(() => { expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "mark-failed",
    }); });
    await expect(replicaFetch("/api/page/X", onBehind)).resolves.toBeNull();

    // Its repair cannot reach the server.
    markable = true;
    await act(async () => { await sync.retryProblem(); });
    await vi.waitFor(() => { expect(sync.problem).toMatchObject({
      kind: "rejected-batch", repair: "failed",
    }); });
    await expect(replicaFetch("/api/page/X", onBehind)).resolves.toEqual({});
    unmount();
  });

  test("offline with a ready replica keeps editing enabled and counts pending", async () => {
    stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", EMPTY_FEED],
      ["/api/ops", { ok: true }],
    ]);
    const replica = fakeReplicaForProvider();
    let pendingN = 2;
    replica.pendingCount = async () => pendingN;
    replica.enqueue = async (_ops, batchId) => ({ pending: ++pendingN, batchId });
    // Nothing drains in this test. It has to PARK rather than answer "empty":
    // a replica reporting two pending rows and an empty batch queue in the same
    // breath is not a state the real one can be in, and the queue now believes
    // (and publishes) the emptier of the two.
    replica.nextBatch = () => new Promise(() => undefined);
    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return <div data-testid="s">{String(sync.canEdit)}:{sync.pending}</div>;
    }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => { lastWs().drop(); }); // offline
    expect(sync.status).toBe("reconnecting");
    expect(sync.canEdit).toBe(true); // replica ready: editing continues
    expect(sync.pending).toBe(2);    // durable queue from a previous session
    await act(async () => {
      const write = sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]);
      await write.settled;
    });
    expect(sync.pending).toBe(3);
    expect(sync.readOnlyReason).toBeUndefined();
  });

  test("a late mount-time durable read cannot wedge the pending count",
  async () => {
    // The count is published to React from exactly one place (the queue's
    // onPending), because the queue suppresses a re-emit of a number that did
    // not move. A second writer breaks that: it moves the React state while the
    // queue's idea of what it last published stays put, and every later emit of
    // that same number is then dropped as a no-op.
    stubFetch([
      ["/api/sync/snapshot", SNAPSHOT],
      ["/api/sync/changes", EMPTY_FEED],
      ["/api/ops", { ok: true }],
    ]);
    const replica = fakeReplicaForProvider();
    let answerCount!: (n: number) => void;
    const durableRead = new Promise<number>((r) => { answerCount = r; });
    // The mount-time read of a previous session's durable rows, held open until
    // the test releases it: a real worker RPC can easily land after a
    // keystroke.
    replica.pendingCount = () => durableRead;
    replica.enqueue = async (_ops, batchId) => ({ pending: 1, batchId });
    // Parks the drain, so nothing else moves the count in this test.
    replica.nextBatch = () => new Promise(() => undefined);
    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return <div data-testid="s">{sync.pending}</div>;
    }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });

    await act(async () => {
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]).settled;
    });
    expect(sync.pending).toBe(1);

    // The mount-time read answers at last, with a count taken before that edit.
    await act(async () => { answerCount(0); await durableRead; });

    await act(async () => {
      await sync.enqueue([{ op: "delete", uid: uidOf("tuid-u2") }]).settled;
    });
    expect(sync.pending).toBe(1); // one durable row again, and it must show
  });

  test("cold start offline: a hydrated replica reaches ready and bumps resync", async () => {
    // no socket ever opens; init is local, and views that errored while the
    // replica was starting must be told to refetch (through the shim)
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    const replica = fakeReplicaForProvider();
    replica.init = async () => ({ empty: false, cursor: seqOf(5), generation: "g1",
                                  schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [] });
    function Grab() {
      const sync = useSyncWhole();
      return <div data-testid="s">{sync.replicaMode}:{sync.resyncGeneration}:{String(sync.canEdit)}</div>;
    }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId("s").textContent).toBe("ready:1:true");
  });

  test("cold start offline: a refetch after the resync bump is served " +
  "through the shim", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    const replica = fakeReplicaForProvider();
    replica.init = async () => ({ empty: false, cursor: seqOf(5), generation: "g1",
                                  schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [] });
    const served: string[] = [];
    replica.localApi = async (req) => {
      // As the real one: it does not serve the sync feed.
      if (req.path.startsWith("/api/sync/")) return { handled: false };
      served.push(req.path);
      return { handled: true, status: 200, body: { local: true } };
    };
    const refetched: unknown[] = [];
    function Consumer() {
      useResync(() => {
        void apiFetch("/api/probe").then((r) => refetched.push(r));
      });
      return null;
    }
    const { unmount } = render(
      <SyncProvider replica={replica}><Consumer /></SyncProvider>);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(served).toEqual(["/api/probe"]);
    expect(refetched).toEqual([{ local: true }]);
    unmount();
  });

  test("offline without a replica stays read-only with a reason", async () => {
    stubFetch([["/api/ops", { ok: true }]]);
    let sync!: Sync;
    function Grab() {
      sync = useSyncWhole();
      return null;
    }
    render(<SyncProvider replica={null}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });
    await act(async () => { lastWs().drop(); });
    expect(sync.canEdit).toBe(false);
    expect(sync.readOnlyReason).toMatch(/offline/);
  });
});

describe("ownership and StrictMode lifecycle", () => {
  test("an injected replica remains caller-owned on provider unmount", async () => {
    const replica = fakeReplicaForProvider();
    const dispose = vi.spyOn(replica, "dispose");
    const { unmount } = render(
      <SyncProvider replica={replica}><div /></SyncProvider>);

    unmount();
    await Promise.resolve();

    expect(dispose).not.toHaveBeenCalled();
  });

  test("the internally created worker closes its database before one termination", async () => {
    const events: string[] = [];
    class FakeWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: { error?: unknown; message?: string }) => void) | null = null;
      onmessageerror: ((ev: { data?: unknown }) => void) | null = null;

      postMessage(message: unknown): void {
        const req = message as { id: number; method: string };
        if (req.method === "close") events.push("close-db");
        const result = req.method === "init"
          ? { empty: true, cursor: seqOf(0), generation: null, schemaMismatch: false,
              plainSpaceTitleCanonicalization: false, pendingBatches: [] }
          : req.method === "pendingCount" ? 0
          : req.method === "pendingBatches" ? [] : null;
        queueMicrotask(() => this.onmessage?.({ data: { id: req.id, result } }));
      }

      terminate(): void { events.push("terminate-worker"); }
    }
    vi.stubGlobal("Worker", FakeWorker);
    const { unmount } = render(
      <StrictMode><SyncProvider><div /></SyncProvider></StrictMode>);
    await act(async () => { await Promise.resolve(); });
    expect(events).toEqual([]);

    unmount();
    await act(async () => { await Promise.resolve(); });

    expect(events).toEqual(["close-db", "terminate-worker"]);
  });

  test("StrictMode effect replay keeps the queue live", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(
      <StrictMode>
        <SyncProvider replica={null}><Grab /></SyncProvider>
      </StrictMode>);
    act(() => lastWs().open());

    const write = sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]);
    // With no replica there is nothing to persist into, so the op rides the
    // in-memory lane; liveness is that the queue still delivers it after
    // StrictMode has replayed the mount effects.
    await act(async () => {
      await expect(write.delivered).resolves.toEqual({ status: "delivered" });
    });

    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/ops"))
      .toHaveLength(1);
  });

  test("StrictMode effect replay leaves exactly one live connect lifecycle", async () => {
    // The replay builds a second socket over the one session. Only the
    // replayed socket may drive it: if the first mount's socket stayed
    // attached, a reconnect would finish twice and bump resyncGeneration
    // twice. Deliberately paired with "StrictMode effect replay keeps the
    // queue live": that one pins what replay must NOT tear down, this one
    // pins what it must not leave running.
    vi.useFakeTimers();
    try {
      let sync!: Sync;
      function Grab() {
        sync = useSyncWhole();
        return <div data-testid="strict-lifecycle">{sync.status}:{sync.resyncGeneration}</div>;
      }
      render(
        <StrictMode>
          <SyncProvider replica={null}><Grab /></SyncProvider>
        </StrictMode>);
      act(() => lastWs().open());
      expect(screen.getByTestId("strict-lifecycle").textContent).toBe("connected:0");

      act(() => lastWs().drop());
      act(() => { vi.advanceTimersByTime(2_000); }); // reconnect timer -> new socket
      await act(async () => { lastWs().open(); });

      expect(screen.getByTestId("strict-lifecycle").textContent).toBe("connected:1");
    } finally {
      vi.useRealTimers();
    }
  });

  test("under StrictMode, a delivered ack naming a skip bumps resync exactly once",
  async () => {
    // The replayed setup subscribes the queue's listeners a second time; the
    // first mount's cleanup must have removed its own, or one skip would
    // refetch every view twice.
    stubFetch([["/api/ops", {
      ok: true, ts: 1, applied: 1,
      skipped: [{ index: 0, op: "update_text", uid: uidOf("tuid-u1"),
                  reason: "block_not_found", note_page: canonicalTitleOf("2026-09-29") }],
    } satisfies OpsAck]]);
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(
      <StrictMode>
        <SyncProvider replica={null}><Grab /></SyncProvider>
      </StrictMode>);
    act(() => lastWs().open());
    const before = sync.resyncGeneration;

    await act(async () => {
      await expect(sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]).delivered)
        .resolves.toEqual({ status: "delivered" });
    });

    expect(sync.resyncGeneration).toBe(before + 1);
  });
});

describe("reconnect pulls and resync", () => {
  test("a blocked reconnect drain does not pull the feed or bump resync", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/ops") {
          return new Response(JSON.stringify({ detail: "busy" }), { status: 503 });
        }
        return new Response(JSON.stringify({}), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }));
      let sync!: Sync;
      function Grab() {
        sync = useSyncWhole();
        return <div data-testid="blocked-status">{sync.resyncGeneration}</div>;
      }
      render(<SyncProvider replica={null}><Grab /></SyncProvider>);
      act(() => lastWs().open());
      act(() => lastWs().drop());
      act(() => { sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]); });
      act(() => { vi.advanceTimersByTime(2_000); });
      await act(async () => { lastWs().open(); await Promise.resolve(); });

      expect(screen.getByTestId("blocked-status").textContent).toBe("0");
    } finally {
      vi.useRealTimers();
    }
  });

  test("automatic retry completes reconnect feed pull and resync exactly once", async () => {
    vi.useFakeTimers();
    try {
      let opsCalls = 0;
      let changeCalls = 0;
      const journal = fakeServerJournal();
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/ops") {
          opsCalls += 1;
          if (opsCalls === 1) return jsonResponse({ detail: "busy" }, 503);
          journal.wrote();
          return jsonResponse({ ok: true });
        }
        if (url.startsWith("/api/sync/changes")) {
          changeCalls += 1;
          return jsonResponse(journal.window());
        }
        return jsonResponse({ ok: true });
      }));
      const replica = fakeReplicaForProvider();
      const rows: Array<{ id: PendingRowId; batch_id: BatchId; ops: BlockOp[];
                         poisoned: boolean }> = [];
      replica.init = async () => ({
        empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
        plainSpaceTitleCanonicalization: false, pendingBatches: [],
      });
      replica.enqueue = async (ops) => {
        rows.push({ id: pendingRowIdOf(1), batch_id: bid("retry-me"), ops, poisoned: false });
        return { pending: rows.length, batchId: bid("retry-me") };
      };
      replica.nextBatch = async () => rows[0] ?? null;
      replica.deleteBatch = async () => {
        rows.pop();
        return { pending: rows.length };
      };
      replica.pendingCount = async () => rows.length;
      let sync!: Sync;
      function Grab() {
        sync = useSyncWhole();
        return <div data-testid="retry-status">{sync.resyncGeneration}</div>;
      }
      render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
      await act(async () => { lastWs().open(); });
      const baselineResync = sync.resyncGeneration;
      const baselineChanges = changeCalls;
      act(() => lastWs().drop());
      await act(async () => {
        await sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]).settled;
      });
      act(() => { vi.advanceTimersByTime(2_000); });
      await act(async () => { lastWs().open(); await Promise.resolve(); });
      expect(sync.resyncGeneration).toBe(baselineResync);

      await act(async () => { await vi.advanceTimersByTimeAsync(250); });

      expect(rows).toEqual([]);
      expect(changeCalls).toBe(baselineChanges + 1);
      expect(sync.resyncGeneration).toBe(baselineResync + 1);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(changeCalls).toBe(baselineChanges + 1);
      expect(sync.resyncGeneration).toBe(baselineResync + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a reconnect joining a running completion gets one trailing pull and no stale intent",
       async () => {
    vi.useFakeTimers();
    try {
      let changeCalls = 0;
      let holdNextFeed = false;
      let releaseFeed!: () => void;
      let feedStarted!: () => void;
      const feedGate = new Promise<void>((resolve) => { releaseFeed = resolve; });
      const started = new Promise<void>((resolve) => { feedStarted = resolve; });
      const journal = fakeServerJournal();
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/sync/changes")) {
          changeCalls += 1;
          if (holdNextFeed) {
            holdNextFeed = false;
            feedStarted();
            await feedGate;
          }
          return jsonResponse(journal.window());
        }
        return jsonResponse({ ok: true });
      }));
      const replica = fakeReplicaForProvider();
      replica.init = async () => ({
        empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
        plainSpaceTitleCanonicalization: false, pendingBatches: [],
      });
      let sync!: Sync;
      function Grab() { sync = useSyncWhole(); return null; }
      render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
      await act(async () => { lastWs().open(); });
      const baselineChanges = changeCalls;
      const baselineResync = sync.resyncGeneration;

      // Another tab edited while this one was away, so the reconnect's single
      // completion has a real change to carry into the views.
      journal.wrote();
      holdNextFeed = true;
      act(() => lastWs().drop());
      act(() => { vi.advanceTimersByTime(2_000); });
      await act(async () => { lastWs().open(); await started; });

      act(() => lastWs().drop());
      act(() => { vi.advanceTimersByTime(2_000); });
      await act(async () => { lastWs().open(); await Promise.resolve(); });
      expect(changeCalls).toBe(baselineChanges + 1);
      expect(sync.resyncGeneration).toBe(baselineResync);

      // The second connect's gap gets a pull of its own, inside the one
      // completion, which resyncs once.
      await act(async () => { releaseFeed(); await feedGate; });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(changeCalls).toBe(baselineChanges + 2);
      expect(sync.resyncGeneration).toBe(baselineResync + 1);

      await act(async () => {
        await sync.enqueue([{ op: "delete", uid: uidOf("unrelated") }]).settled;
        await Promise.resolve();
      });
      expect(changeCalls).toBe(baselineChanges + 2);
      expect(sync.resyncGeneration).toBe(baselineResync + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a reconnect that found nothing pulls the feed but leaves views alone",
     async () => {
    vi.useFakeTimers();
    try {
      // The train symptom, end to end: a flapping link with an empty queue and
      // an unmoving server costs one changes pull per reconnect and no view
      // refetch. Three flaps used to cost three full refetches of every view.
      let changeCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/sync/changes")) {
          changeCalls += 1;
          return jsonResponse(EMPTY_FEED);
        }
        return jsonResponse({ ok: true });
      }));
      const replica = fakeReplicaForProvider();
      replica.init = async () => ({
        empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [],
      });
      let sync!: Sync;
      function Grab() { sync = useSyncWhole(); return null; }
      render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
      await act(async () => { lastWs().open(); });
      const baselineChanges = changeCalls;
      const baselineResync = sync.resyncGeneration;

      for (let flap = 0; flap < 3; flap += 1) {
        act(() => lastWs().drop());
        act(() => { vi.advanceTimersByTime(30_000); });
        await act(async () => { lastWs().open(); await Promise.resolve(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      }

      expect(changeCalls).toBe(baselineChanges + 3);
      expect(sync.resyncGeneration).toBe(baselineResync);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a reconnect whose feed window carries changes still refetches views",
  async () => {
    vi.useFakeTimers();
    try {
      // The other half of the narrowing: the moment the server has something,
      // the views must hear about it, so this must not be a blanket
      // suppression.
      const journal = fakeServerJournal();
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/sync/changes")) {
          return jsonResponse(journal.window());
        }
        return jsonResponse({ ok: true });
      }));
      const replica = fakeReplicaForProvider();
      replica.init = async () => ({
        empty: false, cursor: seqOf(5), generation: "g1", schemaMismatch: false,
      plainSpaceTitleCanonicalization: false, pendingBatches: [],
      });
      let sync!: Sync;
      function Grab() { sync = useSyncWhole(); return null; }
      render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
      await act(async () => { lastWs().open(); });
      const baselineResync = sync.resyncGeneration;

      journal.wrote(); // another tab edited while this one was away
      act(() => lastWs().drop());
      act(() => { vi.advanceTimersByTime(30_000); });
      await act(async () => { lastWs().open(); await Promise.resolve(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });

      expect(sync.resyncGeneration).toBe(baselineResync + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the replica-stalled problem", () => {
  // --- replica stall + manual reset ---

  test("repeated pull failures surface a replica-stalled problem", async () => {
    vi.useFakeTimers();
    try {
      const replica = fakeReplicaForProvider();
      let changesCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
        if (url.startsWith("/api/sync/changes")) {
          changesCalls += 1;
          return new Response("boom", { status: 500 });
        }
        return jsonResponse({ ok: true });
      }));
      let sync!: Sync;
      function Grab() { sync = useSyncWhole(); return null; }
      render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
      await act(async () => { await Promise.resolve(); }); // pull 1 fails
      expect(sync.problem).toBeUndefined();

      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_BASE_MS); }); // pull 2 fails
      expect(sync.problem).toBeUndefined();

      // pull 3 fails -> stalled
      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_BASE_MS * 2); });
      expect(sync.problem).toMatchObject({ kind: "replica-stalled" });
      expect(changesCalls).toBeGreaterThanOrEqual(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test("repeated OfflineError pull failures (network down) do not surface replica-stalled", async () => {
    // Exercises the real production wiring: apiFetch's own fetch-failure
    // fallback (client.ts) routes to the offline gateway when `fetch` itself
    // rejects, and the gateway's localApi doesn't serve /api/sync/changes, so
    // this throws a genuine OfflineError -- not a stand-in. A plain network
    // outage must never cross STALL_AFTER_FAILURES and raise
    // "Local sync is stuck ... Reset local data".
    vi.useFakeTimers();
    try {
      const replica = fakeReplicaForProvider();
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
        throw new TypeError("Failed to fetch"); // changes calls: network down
      }));
      let sync!: Sync;
      function Grab() { sync = useSyncWhole(); return null; }
      render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
      await act(async () => { await Promise.resolve(); }); // pull 1 fails
      expect(sync.problem).toBeUndefined();

      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_BASE_MS); }); // pull 2 fails
      expect(sync.problem).toBeUndefined();

      // pull 3 fails -- before the fix this is where replica-stalled appeared
      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_BASE_MS * 2); });
      expect(sync.problem).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a recovered pull clears the replica-stalled problem", async () => {
    vi.useFakeTimers();
    try {
      const replica = fakeReplicaForProvider();
      let failing = true;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
        if (url.startsWith("/api/sync/changes")) {
          if (failing) return new Response("boom", { status: 500 });
          return jsonResponse(EMPTY_FEED);
        }
        return jsonResponse({ ok: true });
      }));
      let sync!: Sync;
      function Grab() { sync = useSyncWhole(); return null; }
      render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_BASE_MS); });
      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_BASE_MS * 2); });
      expect(sync.problem).toMatchObject({ kind: "replica-stalled" });

      failing = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_BASE_MS * 4); });
      expect(sync.problem).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("recovery-failed while connected also surfaces replica-stalled", async () => {
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/sync/snapshot") {
        await snapshotGate;
        return new Response("boom", { status: 500 });
      }
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ ok: true });
    }));
    const replica = fakeReplicaForProvider();
    replica.init = async () => ({ empty: false, cursor: seqOf(0), generation: "g1",
                                  schemaMismatch: true,
      plainSpaceTitleCanonicalization: false, pendingBatches: [] });
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    // the failed schema recovery fails the start the first connect awaits
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); }); // socket connects before recovery settles
    expect(sync.status).toBe("connected");

    await act(async () => { releaseSnapshot(); await Promise.resolve(); await Promise.resolve(); });
    await vi.waitFor(() => {
      expect(sync.problem).toMatchObject({ kind: "replica-stalled" });
    });
    await vi.waitFor(() => {
      expect(error).toHaveBeenCalledWith("first-connect reconnect.begin() failed",
                                         expect.anything());
    });
  });

  test("recovery-failed while not connected leaves the problem unchanged", async () => {
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/sync/snapshot") {
        await snapshotGate;
        return new Response("boom", { status: 500 });
      }
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ ok: true });
    }));
    const replica = fakeReplicaForProvider();
    replica.init = async () => ({ empty: false, cursor: seqOf(0), generation: "g1",
                                  schemaMismatch: true,
      plainSpaceTitleCanonicalization: false, pendingBatches: [] });
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    // socket never connects -- status stays "connecting"
    expect(sync.status).toBe("connecting");

    await act(async () => { releaseSnapshot(); await Promise.resolve(); await Promise.resolve(); });
    await vi.waitFor(() => {
      expect(sync.replicaMode).toBe("recovery-failed");
    });
    expect(sync.problem).toBeUndefined();
  });
});

describe("resetReplica", () => {
  test("resetReplica success path clears the problem and bumps resync", async () => {
    vi.useFakeTimers();
    try {
      const replica = fakeReplicaForProvider();
      let failing = true; // only the changes feed fails; bootstrap must succeed
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
        if (url.startsWith("/api/sync/changes")) {
          if (failing) return new Response("boom", { status: 500 });
          return jsonResponse(EMPTY_FEED);
        }
        return jsonResponse({ ok: true });
      }));
      let sync!: Sync;
      function Grab() { sync = useSyncWhole(); return null; }
      render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_BASE_MS); });
      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_BASE_MS * 2); });
      expect(sync.problem).toMatchObject({ kind: "replica-stalled" });
      const baselineResync = sync.resyncGeneration;

      failing = false; // resetReplica's own feed pull succeeds
      await act(async () => { await sync.resetReplica(); });

      expect(sync.problem).toBeUndefined();
      expect(sync.resyncGeneration).toBeGreaterThan(baselineResync);
    } finally {
      vi.useRealTimers();
    }
  });

  test("resetReplica surfaces ResetBlockedError as a blocked reset with pending count", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/ops") return new Response("boom", { status: 503 });
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ ok: true });
    }));
    const replica = fakeReplicaForProvider();
    const pendingBatch: { id: PendingRowId; batch_id: BatchId; ops: BlockOp[];
                          poisoned: boolean } =
      { id: pendingRowIdOf(1), batch_id: bid("b1"), ops: [{ op: "delete", uid: uidOf("tuid-u1") }], poisoned: false };
    replica.prepareRecovery = async () =>
      ({ token: "lease-1", batches: [pendingBatch] });
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });

    await act(async () => { await sync.resetReplica(); }); // discardPending defaults false

    expect(sync.problem).toMatchObject({
      kind: "replica-stalled", reset: "blocked", pending: 1,
    });
  });

  test("resetReplica(true) discards pending writes instead of flushing them", async () => {
    const opsPosts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/ops") { opsPosts.push(url); return new Response("boom", { status: 503 }); }
      if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
      if (url.startsWith("/api/sync/changes")) return jsonResponse(EMPTY_FEED);
      return jsonResponse({ ok: true });
    }));
    const replica = fakeReplicaForProvider();
    const pendingBatch: { id: PendingRowId; batch_id: BatchId; ops: BlockOp[];
                          poisoned: boolean } =
      { id: pendingRowIdOf(1), batch_id: bid("b1"), ops: [{ op: "delete", uid: uidOf("tuid-u1") }], poisoned: false };
    replica.prepareRecovery = async () =>
      ({ token: "lease-1", batches: [pendingBatch] });
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    await act(async () => { lastWs().open(); });

    await act(async () => { await sync.resetReplica(true); });

    expect(opsPosts).toEqual([]); // discardPending skipped the flush entirely
    expect(sync.problem).toBeUndefined(); // reset succeeded, no blocked/failed problem
  });
});

describe("unmount cleanup", () => {
  test("provider unmount stops the replica sync's backoff retry timer", async () => {
    vi.useFakeTimers();
    try {
      const replica = fakeReplicaForProvider();
      let changesCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/sync/snapshot") return jsonResponse(SNAPSHOT);
        if (url.startsWith("/api/sync/changes")) {
          changesCalls += 1;
          return new Response("boom", { status: 500 });
        }
        return jsonResponse({ ok: true });
      }));
      const { unmount } = render(<SyncProvider replica={replica}><div /></SyncProvider>);
      await act(async () => { await Promise.resolve(); }); // pull 1 fails, schedules a retry
      const callsAtUnmount = changesCalls;
      expect(callsAtUnmount).toBeGreaterThan(0);

      unmount();
      await act(async () => { await Promise.resolve(); }); // let the deferred teardown run

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(changesCalls).toBe(callsAtUnmount); // no further retries after stop()
    } finally {
      vi.useRealTimers();
    }
  });

  test("provider cleanup disposes the queue and cancels its retry timer", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL) =>
        new Response(JSON.stringify({ detail: "busy" }), { status: 503 }));
      vi.stubGlobal("fetch", fetchMock);
      let sync!: Sync;
      function Grab() { sync = useSyncWhole(); return null; }
      const { unmount } = render(
        <SyncProvider replica={null}><Grab /></SyncProvider>);
      act(() => lastWs().open());
      act(() => { sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]); });
      await act(async () => { await Promise.resolve(); });
      unmount();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(fetchMock.mock.calls.filter(([url]) => url === "/api/ops"))
        .toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the unload guard", () => {
  // The guard is armed by the queue's atRisk(), never by `pending`. The unit
  // tests either side of this one prove atRisk() is right and the listener
  // obeys it; only these prove SyncProvider joins the two.

  function dispatchUnload(): Event {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event;
  }

  test("an op stranded in the in-memory lane arms the unload guard", async () => {
    const replica = {
      ...fakeReplicaForProvider(),
      // What a full disk reaches this layer as: the opfs-sahpool VFS reports it
      // as a bare I/O error, so it is retained like any other failure to
      // persist.
      enqueue: async () => { throw new Error("SQLITE_IOERR: disk I/O error"); },
    };
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    // The socket stays closed: a connected queue would deliver the lane entry
    // immediately and there would be nothing left to lose.
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    act(() => { sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]); });
    await act(async () => { await sync.settled(); });

    expect(sync.unsentInMemory).toBe(1);
    expect(dispatchUnload().defaultPrevented).toBe(true);
  });

  test("a batch the replica has not stored arms it, and storing it disarms it",
  async () => {
    let store = () => {};
    const stored = new Promise<void>((resolve) => { store = resolve; });
    const replica = {
      ...fakeReplicaForProvider(),
      enqueue: async (_ops: BlockOp[], batchId: BatchId) => {
        await stored;
        return { pending: 1, batchId };
      },
    };
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    expect(dispatchUnload().defaultPrevented).toBe(false);
    act(() => { sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]); });
    expect(dispatchUnload().defaultPrevented).toBe(true);
    expect(sync.storesAtOnce()).toBe(false);

    store();
    await act(async () => { await sync.settled(); });
    expect(dispatchUnload().defaultPrevented).toBe(false);
    expect(sync.unsentInMemory).toBe(0);
  });

  test("a durable pending row leaves the unload guard disarmed", async () => {
    const replica = {
      ...fakeReplicaForProvider(),
      enqueue: async (_ops: BlockOp[], batchId: BatchId) => ({ pending: 1, batchId }),
      pendingCount: async () => 1,
    };
    let sync!: Sync;
    function Grab() { sync = useSyncWhole(); return null; }
    render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
    act(() => { sync.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]); });
    await act(async () => { await sync.settled(); });

    // Undelivered, so it shows in the offline banner's count — but it is on
    // disk and a reload will still find it.
    expect(sync.pending).toBe(1);
    expect(sync.unsentInMemory).toBe(0);
    expect(dispatchUnload().defaultPrevented).toBe(false);
  });
});
