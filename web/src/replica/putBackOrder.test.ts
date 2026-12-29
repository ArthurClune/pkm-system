import { describe, expect, test } from "vitest";
import { batchIdOf } from "../test-helpers";
import { queueFromFirstMissing } from "./putBackOrder";

const rowsOf = (ids: string[]) => ids.map((id) => ({ batch_id: batchIdOf(id) }));
/** A name that starts with "draft" is a draft's. */
const kept = (ids: string[]) => ids.map((id) => ({
  batchId: batchIdOf(id), ops: [], seen: null,
  ...(id.startsWith("draft") ? { draft: true as const } : {}) }));
/** The whole queue afterwards, put-back batches in capitals. `follows` names
 * for a row the kept batch it was stored behind, and the server has `acked`. */
function queueAfter(rows: string[], batches: string[],
                    follows: Record<string, string> = {}, acked: string[] = []): string {
  const tail = queueFromFirstMissing(rowsOf(rows), kept(batches), new Map(
    Object.entries(follows).map(([row, after]) => [batchIdOf(row), batchIdOf(after)])),
    new Set(acked.map((id) => batchIdOf(id))));
  const moved = tail.flatMap((q) => "row" in q ? [q.row.batch_id] : []);
  const stay = rows.slice(0, rows.length - moved.length);
  expect([...stay, ...moved]).toEqual(rows);
  return [...stay, ...tail.map((q) => "row" in q ? q.row.batch_id
    : q.batch.batchId.toUpperCase())].join(" ");
}

describe("a missing batch goes", () => {
  test.each<[string, string[], string[], Record<string, string>, string]>([
    ["at the end, with nothing known to follow it", ["x"], ["a"], {}, "x A"],
    ["before the first kept batch after it that has a row",
     ["x", "b", "y"], ["a", "b"], {}, "x A b y"],
    ["before a row that was stored behind it with no copy",
     ["x", "c"], ["b"], { c: "b" }, "x B c"],
    ["before the first of two such rows",
     ["c", "d"], ["b"], { c: "b", d: "b" }, "B c d"],
    ["before a row stored behind a later missing one",
     ["x", "d"], ["b", "c"], { d: "c" }, "x B C d"],
    ["between two rows, each stored behind another missing one",
     ["d", "e"], ["b", "c"], { d: "b", e: "c" }, "B d C e"],
    ["before the earlier of a kept row and a row stored behind it",
     ["c", "y", "d"], ["b", "d"], { c: "b" }, "B c y d"],
    ["before the next kept batch, though the last, a draft, has an earlier row",
     ["draft", "x", "c"], ["b", "c", "draft"], {}, "draft x B c"],
    ["the same, with a row stored behind the draft",
     ["draft", "y", "x", "c"], ["b", "c", "draft"], { y: "draft" }, "draft y x B c"],
    ["at the end, though a draft has a row", ["draft", "newer"], ["b", "draft"], {},
     "draft newer B"],
    ["in the order made, when the rows are not in theirs",
     ["d", "y", "b"], ["a", "b", "c", "d"], {}, "A C d y b"],
    ["as if nothing were said, when the row names one that is gone",
     ["x", "c"], ["b"], { c: "gone" }, "x c B"],
  ])("%s", (_, rows, batches, follows, want) => {
    expect(queueAfter(rows, batches, follows)).toBe(want);
  });
});

describe("a batch the server has acked", () => {
  test("is not stored again, and a row behind it is still after those before it",
  () => {
    expect(queueAfter(["r"], ["m", "y"], { r: "y" }, ["y"])).toBe("M r");
  });

  test("says nothing by itself", () => {
    expect(queueAfter(["r"], ["m", "y"], {}, ["y"])).toBe("r M");
  });
});

test("nothing moves when every batch has a row", () => {
  expect(queueFromFirstMissing(rowsOf(["b", "a"]), kept(["a", "b"]),
    new Map([[batchIdOf("a"), batchIdOf("b")]]), new Set())).toEqual([]);
});
