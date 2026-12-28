// @vitest-environment node
// Every way the queue moves to a new file, with each step failing, and with
// the worker dying there: whatever is left on disk, the next handler finds
// every row, under its own id and poison mark.
import { beforeEach, expect, test, vi } from "vitest";
import type { Snapshot } from "./apply";
import { type CarryFiles, createCarryStore } from "./carryStore";
import type { ReplicaDb } from "./db";
import { readPendingRows } from "./queue";
import { fakeCarryFiles, openRawTestDb, type TestDb, withDamagedFreelist,
         withUnreadableQueue } from "./testDb";
import { buildHandlers } from "./workerHandlers";
import { batchIdOf, canonicalTitleOf, orderIdxOf, pageIdOf, pendingRowIdOf,
         seqOf, uidOf } from "../test-helpers";

beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => undefined); });

const SNAP: Snapshot = {
  generation: "gen-1", plain_space_title_canonicalization: false, seq: seqOf(5),
  pages: [{ id: pageIdOf(1), title: canonicalTitleOf("AI"), created_at: 1, updated_at: 1 }],
  blocks: [{ uid: uidOf("uid_b1"), page_id: pageIdOf(1), parent_uid: null,
    order_idx: orderIdxOf(0), text: "hello", heading: null, view_type: null,
    collapsed: 0, created_at: 1, updated_at: 1, refs: [] }],
  sidebar: [],
};

const STEPS = [
  "carry write", "before the unlink", "after the unlink", "open",
  "base schema", "client tables", "schema version", "import",
  "before the carry goes", "after the carry goes",
] as const;
type Step = typeof STEPS[number];
type Path = "rebase" | "unreadable queue"
  | "adoption of a short carry" | "adoption into a torn file";
type How = "fails" | "dies";

/** The statement on the new file at which each step is met. */
const NEW_FILE_STEPS: [Step, RegExp][] = [
  ["base schema", /CREATE TABLE IF NOT EXISTS pages\(/],
  ["client tables", /CREATE TABLE IF NOT EXISTS sync_client_meta/],
  ["schema version", /^INSERT .*sync_client_meta/],
  ["import", /^INSERT OR IGNORE INTO pending_ops/],
];

/** `db` with `before` run ahead of every exec. */
const watched = (db: ReplicaDb, before: (sql: string) => void): ReplicaDb => ({
  ...db,
  exec(sql, params) { before(sql); db.exec(sql, params); },
  select: (sql, keys, params) => { before(""); return db.select(sql, keys, params); },
  transaction: (fn) => db.transaction(fn),
});

/** The replica file and the carry, which outlive a worker. */
async function disk() {
  let current: TestDb = await openRawTestDb();
  const old = current;
  const next = await openRawTestDb();
  const carryFiles = fakeCarryFiles(await openRawTestDb());
  return {
    old, carryFiles,
    current: () => current,
    unlink: () => { current = next; },
  };
}

/** A worker over `on`, whose damage follows `path` once `arm` is called and
 * whose move is stopped at `step`. A worker that died touches no file. */
function workerOver(on: Awaited<ReturnType<typeof disk>>, path: Path,
                    step: Step | null, how: How) {
  let armed = false;
  let stopped = false;
  let dead = false;
  const reach = (at: Step): void => {
    if (!armed || stopped || at !== step) return;
    stopped = true;
    dead = how === "dies";
    throw new Error(`stopped at ${at}`);
  };
  const alive = (): void => { if (dead) throw new Error("dead worker"); };
  const carryFiles: CarryFiles = {
    exists: () => { alive(); return on.carryFiles.exists(); },
    open() {
      alive();
      const handle = on.carryFiles.open();
      return {
        db: watched(handle.db, (sql) => {
          alive();
          if (/^INSERT/.test(sql)) reach("carry write");
        }),
        close: handle.close,
      };
    },
    unlink() {
      alive();
      reach("before the carry goes");
      on.carryFiles.unlink();
      reach("after the carry goes");
    },
  };
  const damaged = (db: ReplicaDb): ReplicaDb =>
    path === "rebase" ? withDamagedFreelist(db, /^DELETE /i, () => armed)
    : path === "unreadable queue"
      ? withUnreadableQueue(db, { isDamaged: () => armed, readableBelow: 99 })
    : watched(db, (sql) => {
      if (armed && /^INSERT OR IGNORE INTO pending_ops/.test(sql)) {
        throw new Error("the file takes no rows");
      }
    });
  const handlers = buildHandlers({
    openDb: async () => {
      alive();
      const file = on.current();
      if (file === on.old) return watched(damaged(file.db), alive);
      reach("open");
      return watched(file.db, (sql) => {
        alive();
        for (const [at, statement] of NEW_FILE_STEPS) if (statement.test(sql)) reach(at);
      });
    },
    discardDbFile: () => {
      alive();
      reach("before the unlink");
      on.unlink();
      reach("after the unlink");
    },
    carry: createCarryStore(carryFiles), nowMs: () => 10,
  });
  return { handlers, arm: () => { armed = true; }, stopped: () => stopped };
}

const bid = batchIdOf;
const editOf = (text: string) =>
  [{ op: "update_text" as const, uid: uidOf("uid_b1"), text }];
const ROWS = [
  { id: 1, batch_id: "refused", poisoned: true },
  { id: 2, batch_id: "second", poisoned: false },
  { id: 3, batch_id: "third", poisoned: false },
];

const PATHS: Path[] = ["rebase", "unreadable queue",
                       "adoption of a short carry", "adoption into a torn file"];
const CASES = PATHS.flatMap((path) =>
  (["fails", "dies"] as const).flatMap((how) =>
    STEPS.map((step) => ({ path, how, step }))));

test.each(CASES)("$path: every row survives when '$step' $how", async ({ path, how, step }) => {
  const on = await disk();
  const { handlers, arm, stopped } = workerOver(on, path, step, how);
  await handlers.init(undefined);
  await handlers.applySnapshot({ snapshot: SNAP, expectedPendingIds: [] });
  await handlers.enqueue({ ops: editOf("a"), batchId: bid("refused") });
  await handlers.enqueue({ ops: editOf("b"), batchId: bid("second") });
  await handlers.enqueue({ ops: editOf("c"), batchId: bid("third") });
  await handlers.markPoisoned({
    id: pendingRowIdOf(1), error: "HTTP 400", batchId: bid("refused"),
  });
  const token = path === "rebase"
    ? (await handlers.prepareRecovery(undefined)).token : "";
  // Each adoption has rows that only one of its two copies holds.
  if (path === "adoption of a short carry") {
    createCarryStore(on.carryFiles).write(readPendingRows(on.old.db).slice(1, 2));
  } else if (path === "adoption into a torn file") {
    createCarryStore(on.carryFiles).write(readPendingRows(on.old.db));
    on.old.db.exec("DELETE FROM pending_ops");
  }
  arm();
  await expect(path === "rebase"
    ? handlers.commitRecovery({ token, input: { kind: "rebase", snapshot: SNAP, acked: [] } })
    : handlers.pendingBatches(undefined)).rejects.toThrow();
  expect(stopped()).toBe(true);

  const next = how === "dies" ? workerOver(on, path, null, "fails").handlers : handlers;
  // a failed open is latched until close()
  if (step === "open" && how === "fails") await next.close(undefined);
  const init = await next.init(undefined);

  expect(init.pendingBatches.map(({ id, batch_id, poisoned }) => ({ id, batch_id, poisoned })))
    .toEqual(ROWS);
  expect(init.schemaMismatch).toBe(false);
  expect(on.carryFiles.exists()).toBe(false);
  await next.enqueue({ ops: editOf("d"), batchId: bid("next") });
  expect((await next.pendingBatches(undefined)).map((b) => b.id)).toEqual([1, 2, 3, 4]);
});

test("an acked seq does not outlive the file whose row it names", async () => {
  // The new file's ids restart above the highest row carried, so an acked id
  // is reused, and its old seq must not vouch for the batch that takes it.
  const on = await disk();
  const { handlers, arm } = workerOver(on, "unreadable queue", null, "fails");
  await handlers.init(undefined);
  await handlers.applySnapshot({ snapshot: SNAP, expectedPendingIds: [] });
  await handlers.enqueue({ ops: editOf("a"), batchId: bid("kept") });
  await handlers.enqueue({ ops: editOf("b"), batchId: bid("acked") });
  await handlers.deleteBatch({
    id: pendingRowIdOf(2), batchId: bid("acked"), ackedSeq: seqOf(6),
  });
  arm();
  await handlers.enqueue({ ops: editOf("c"), batchId: bid("reuses 2") });
  const now = on.current().db;
  expect(readPendingRows(now).map((r) => r.id)).toEqual([1, 2]);
  // the new row goes without an ack, so nothing says the window carries it
  now.exec("DELETE FROM pending_ops WHERE id = 2");
  await expect(handlers.applySnapshot({
    snapshot: { ...SNAP, seq: seqOf(6) },
    expectedPendingIds: [pendingRowIdOf(1), pendingRowIdOf(2)],
  })).resolves.toEqual({ status: "pending-changed" });
});
