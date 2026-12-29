import { expect, test } from "vitest";
import type { BatchId } from "../api/brands";
import type { BlockOp } from "../api/ops";
import { memReplica } from "./memReplica";
import { uidOf, batchIdOf, pendingRowIdOf, seqOf } from "../test-helpers";

const op = (tag: string): BlockOp =>
  ({ op: "delete", uid: uidOf(`tuid-${tag}`) });
// Every test here picks an arbitrary batch-id string, same shape as the
// production mint; this mints the brand once rather than at every call.
const bid = (s: string): BatchId => batchIdOf(s);

test("deleteBatch leaves the queue intact when the id is missing", async () => {
  const replica = memReplica();
  await replica.enqueue([op("first")], bid("batch-1"));
  await replica.enqueue([op("second")], bid("batch-2"));

  await expect(replica.deleteBatch(pendingRowIdOf(999), bid("batch-1"))).resolves.toEqual({ pending: 2 });
  expect(replica.rows).toEqual([
    { id: 1, batch_id: "batch-1", ops: [op("first")], poisoned: false },
    { id: 2, batch_id: "batch-2", ops: [op("second")], poisoned: false },
  ]);
});

test("deleteBatch leaves the queue intact when the batch id differs", async () => {
  const replica = memReplica();
  await replica.enqueue([op("first")], bid("batch-1"));

  await expect(replica.deleteBatch(pendingRowIdOf(1), bid("batch-other"))).resolves.toEqual({ pending: 1 });
  expect(replica.rows).toEqual([
    { id: 1, batch_id: "batch-1", ops: [op("first")], poisoned: false },
  ]);
});

test("enqueue ignores an empty ops array while returning its batch id", async () => {
  const replica = memReplica();
  await replica.enqueue([op("existing")], bid("batch-1"));

  await expect(replica.enqueue([], bid("empty-batch"))).resolves.toEqual({
    pending: 1,
    batchId: "empty-batch",
  });
  expect(replica.enqueued).toEqual(["batch-1"]);
  expect(replica.rows).toEqual([
    { id: 1, batch_id: "batch-1", ops: [op("existing")], poisoned: false },
  ]);
});

test("putBack puts a missing batch before the row that follows it, once", async () => {
  const replica = memReplica();
  await replica.enqueue([op("s0")], bid("s0"));
  await replica.enqueue([op("s1")], bid("s1"));
  const batches = [
    { batchId: bid("m"), ops: [op("m")], seen: { cursor: seqOf(4), generation: "gen-1" } },
    { batchId: bid("s1"), ops: [op("s1")], seen: null },
  ];

  await expect(replica.putBack(batches)).resolves.toEqual({ pending: 3 });
  await replica.putBack(batches);

  expect(replica.rows).toEqual([
    { id: 1, batch_id: "s0", ops: [op("s0")], poisoned: false },
    { id: 3, batch_id: "m", ops: [op("m")], poisoned: false, seen_seq: 4 },
    { id: 4, batch_id: "s1", ops: [op("s1")], poisoned: false },
  ]);
});

test("putBack leaves out a batch acked since the head window", async () => {
  const replica = memReplica();
  const both = [bid("m"), bid("n")].map((batchId) =>
    ({ batchId, ops: [op(batchId)], seen: null }));
  const ids = () => replica.rows.map((r) => r.batch_id);
  const window = (next_since: number) => replica.applyChanges({
    reset: false, generation: "gen-1", next_since: seqOf(next_since),
    latest_seq: seqOf(9), plain_space_title_canonicalization: false,
    pages: [], blocks: [], sidebar: [], tombstones: [], applied_batches: [] });
  await replica.enqueue([op("m")], bid("m"));
  await replica.deleteBatch(replica.rows[0].id, bid("m"));

  await window(8);
  await replica.putBack(both);
  expect(ids()).toEqual(["n"]);
  await window(9);
  await replica.putBack(both);
  expect(ids()).toEqual(["m", "n"]);
});

test("putBack stores a batch whose refusal was repaired", async () => {
  const replica = memReplica();
  await replica.enqueue([op("m")], bid("m"));
  const { id } = replica.rows[0];
  await replica.markPoisoned(id, "refused", bid("m"));
  await replica.deleteBatch(id, bid("m"));
  await replica.putBack([{ batchId: bid("m"), ops: [op("m")], seen: null }]);
  expect(replica.rows.map((r) => r.batch_id)).toEqual(["m"]);
});

test("putBack keeps no cursor of a generation other than its own", async () => {
  const replica = memReplica();
  await replica.putBack([{ batchId: bid("m"), ops: [op("m")],
                           seen: { cursor: seqOf(4), generation: "gen-0" } }]);
  expect(replica.rows).toEqual([
    { id: 1, batch_id: "m", ops: [op("m")], poisoned: false }]);
});
