import { describe, expect, test } from "vitest";
import { orderIdxOf, uidOf } from "../../test-mint";
import { pageOrder, todoNesting, type BlockPosition } from "./pageOrder";

const ordered = (rows: [string, string | null, number][]): string[] => {
  const tree = new Map(rows.map(([uid, parent, idx]) => {
    const position: BlockPosition =
      [parent === null ? null : uidOf(parent), orderIdxOf(idx), ""];
    return [uidOf(uid), position];
  }));
  return [...pageOrder(tree)].sort((a, b) => a[1] - b[1]).map(([uid]) => uid);
};

describe("pageOrder", () => {
  test("is depth first, siblings by position then uid", () => {
    expect(ordered([
      ["tuid-a", null, 2], ["tuid-b", "tuid-d", 1], ["tuid-c", "tuid-d", 1],
      ["tuid-d", null, 0], ["tuid-e", "tuid-b", 0], ["tuid-f", "tuid-d", 0],
    ])).toEqual(["tuid-d", "tuid-f", "tuid-b", "tuid-e", "tuid-c", "tuid-a"]);
  });

  test("places the blocks of a parent cycle after the rest, once each", () => {
    expect(ordered([
      ["tuid-a", "tuid-b", 0], ["tuid-b", "tuid-a", 0],
      ["tuid-c", "tuid-b", 0], ["tuid-d", null, 1],
    ])).toEqual(["tuid-d", "tuid-a", "tuid-b", "tuid-c"]);
  });

  test("takes a chain deeper than the call stack", () => {
    const rows: [string, string | null, number][] = Array.from(
      { length: 20000 },
      (_, i) => [`tuid-${i}`, i === 0 ? null : `tuid-${i - 1}`, 0]);
    expect(ordered(rows.reverse()).slice(0, 2)).toEqual(["tuid-0", "tuid-1"]);
  });
});

describe("todoNesting", () => {
  const under = (rows: [string, string | null, string][]) => {
    const tree = new Map(rows.map(([uid, parent, text], i) => {
      const position: BlockPosition =
        [parent === null ? null : uidOf(parent), orderIdxOf(i), text];
      return [uidOf(uid), position];
    }));
    return Object.fromEntries(
      [...todoNesting(tree, pageOrder(tree).keys())]
        .map(([uid, { parent, section }]) =>
          [uid, `${parent}, ${section?.uid}: ${section?.text}`]));
  };

  test("names the nearest todo and the line above the outermost", () => {
    expect(under([
      ["tuid-w", null, "wrapper"], ["tuid-l", "tuid-w", "Line"],
      ["tuid-a", "tuid-l", "{{DONE}} a"], ["tuid-n", "tuid-a", "note"],
      ["tuid-b", "tuid-n", "{{TODO}} b"], ["tuid-c", "tuid-b", "{{TODO}} c"],
      ["tuid-t", null, "{{TODO}} t"], ["tuid-k", "tuid-t", "{{TODO}} k"],
    ])).toMatchObject({
      "tuid-a": "undefined, tuid-l: Line",
      "tuid-b": "tuid-a, tuid-l: Line", "tuid-c": "tuid-b, tuid-l: Line",
      "tuid-t": "undefined, undefined: undefined",
      "tuid-k": "tuid-t, undefined: undefined",
    });
  });

  test("ends on a parent cycle, and at a parent that is missing", () => {
    expect(under([
      ["tuid-a", "tuid-n", "{{TODO}} a"], ["tuid-n", "tuid-b", "note"],
      ["tuid-b", "tuid-a", "{{TODO}} b"], ["tuid-o", "tuid-gone", "o"],
    ])).toMatchObject({
      "tuid-a": "undefined, tuid-n: note", "tuid-b": "tuid-a, tuid-n: note",
      "tuid-o": "undefined, undefined: undefined",
    });
  });
});
