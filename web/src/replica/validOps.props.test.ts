// @vitest-environment node
// Valid ops never dangle: over a sound replica, no op the wire can carry
// leaves a row whose foreign key points at nothing, whatever the ops before
// it did. replayPending's foreign-key guard is the net under this rule
// (apply.ts); replayFkCheck.test.ts checks the net, with data no wire op can
// carry, and this checks that such a net is never needed.
import * as fc from "fast-check";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import type { BlockUid } from "../api/brands";
import type { BlockOp } from "../api/ops";
import { applySnapshot } from "./apply";
import { foreignKeyViolations, type ReplicaDb } from "./db";
import { applyLocalOps } from "./localOps";
import { batchesArb, type DrawnBatch, replicaStateArb, snapshotOf } from "./replayArbs";
import { openTestDb, type TestDb } from "./testDb";

let t: TestDb;
beforeAll(async () => { t = await openTestDb(); });
afterAll(() => { t.close(); });
afterEach(() => { vi.restoreAllMocks(); });

const tally = new Map<string, number>();
const count = (label: string): void => { tally.set(label, (tally.get(label) ?? 0) + 1); };

const has = (db: ReplicaDb, sql: string, uid: BlockUid): boolean =>
  db.select(sql, ["n"], [uid]).length > 0;
const exists = (db: ReplicaDb, uid: BlockUid): boolean =>
  has(db, "SELECT 1 AS n FROM blocks WHERE uid = ?", uid);

/** The cases that would dangle if the apply forgot them, counted as they
 * are met. */
const label = (db: ReplicaDb, op: BlockOp, fksOn: boolean): void => {
  if (op.op === "create_page") return;
  const parent = op.op === "create" || op.op === "move" ? op.parent_uid ?? null : null;
  if (parent !== null && !exists(db, parent)) {
    if (op.op === "create" && !exists(db, op.uid)) count("create under a missing parent");
    if (op.op === "move" && exists(db, op.uid)) count("move under a missing parent");
  }
  if (op.op !== "delete") return;
  const keys = fksOn ? "foreign keys on" : "foreign keys off";
  if (has(db, "SELECT 1 AS n FROM refs WHERE src_block_uid = ?", op.uid)) {
    count(`delete of a block with refs, ${keys}`);
  }
  if (has(db, "SELECT 1 AS n FROM blocks WHERE parent_uid = ?", op.uid)) {
    count(`delete of a parent, ${keys}`);
  }
};

class Undo extends Error {}

const scenarioArb = replicaStateArb.chain((state) => fc.record({
  // off, as a reset's rebuild replays, nothing cascades
  fksOn: fc.boolean(), state: fc.constant(state), batches: batchesArb(state),
}));

/** Each op as the replay applies it, checked before the next. */
const applyAndCheck = (db: ReplicaDb, batches: DrawnBatch[], fksOn: boolean): void => {
  for (const { batchId, ops } of batches) {
    for (const op of ops) {
      label(db, op, fksOn);
      db.exec("SAVEPOINT one_op");
      try {
        applyLocalOps(db, [op], 5, { batchId });
      } catch {
        db.exec("ROLLBACK TO one_op");
      }
      db.exec("RELEASE one_op");
      expect(foreignKeyViolations(db), JSON.stringify(op)).toEqual([]);
    }
  }
};

test("a valid op over a sound replica never leaves a dangling row", async () => {
  // the engine logs the create onto an existing uid that some draws make
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const { db } = t;
  await fc.assert(fc.property(scenarioArb, ({ fksOn, state, batches }) => {
    db.exec(`PRAGMA foreign_keys=${fksOn ? "ON" : "OFF"}`);
    try {
      db.transaction(() => {
        // deferred, so a violation shows in the check and not as a throw
        db.exec("PRAGMA defer_foreign_keys = ON");
        applySnapshot(db, snapshotOf(state, 1), 1);
        expect(foreignKeyViolations(db)).toEqual([]);
        applyAndCheck(db, batches, fksOn);
        throw new Undo();
      });
    } catch (error: unknown) {
      if (!(error instanceof Undo)) throw error;
    } finally {
      db.exec("PRAGMA foreign_keys=ON");
    }
  }), { numRuns: 1000 });
  console.log(`valid-ops property tally:\n${[...tally].sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `  ${k}  ${n}`).join("\n")}`);
  for (const reached of [
    "create under a missing parent", "move under a missing parent",
    "delete of a block with refs, foreign keys on",
    "delete of a block with refs, foreign keys off",
    "delete of a parent, foreign keys on", "delete of a parent, foreign keys off",
  ]) {
    expect(tally.get(reached) ?? 0, reached).toBeGreaterThan(10);
  }
}, 30_000);
