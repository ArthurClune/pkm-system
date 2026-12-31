import { describe, expect, test } from "vitest";
import type { ClientId } from "../../api/brands";
import { sha256Hex } from "../../replica/sha256";
import { batchIdOf, canonicalTitleOf, clientIdOf, seqOf } from "../../test-helpers";
import { type BlockWrite, ownCopies } from "./ownCopies";
import type { PageEvent } from "./pageEvents";

const [FIRST, SECOND] = ["load-1", "load-2"].map(clientIdOf);

/** An edit of `base` to `text` at the sync `seen`; hashless with no base. */
const edit = (seen: number | undefined, base: string | null, text: string,
              load: ClientId = FIRST): Omit<BlockWrite, "batch"> => ({
  load, text, ...(seen === undefined ? {} : { seen }),
  ...(base === null ? {} : { base: sha256Hex(base) }),
});
type Edit = ReturnType<typeof edit>;

/** A rename, or a delete with no `to`. Its seq is its place among the
 * example's events, times ten. */
type Change = [old: string, to?: string];

/** The places of the edits that leave a copy, in a run of `turns`. */
function copies(...turns: (Edit | Change)[]): number[] {
  const writes: BlockWrite[] = [];
  const events: PageEvent[] = [];
  for (const turn of turns) {
    if (Array.isArray(turn)) {
      const n = events.length + 1;
      events.push({ seq: seqOf(n * 10), ord: n, at: 0, old: canonicalTitleOf(turn[0]),
                    to: turn[1] === undefined ? null : canonicalTitleOf(turn[1]),
                    after_batch_id: writes.at(-1)?.batch ?? null });
    } else {
      writes.push({ ...turn, batch: batchIdOf(`b${writes.length}`) });
    }
  }
  const kept = ownCopies(writes, events, writes.map((w) => ({ batch_id: w.batch })));
  return writes.flatMap((w, i) => (kept.has(w.batch) ? [i] : []));
}

describe("a text an earlier page load sent", () => {
  const before: (Edit | Change)[] = [["Second", "Third"], edit(5, "seed", "[[Second]] one")];

  test("a link the next edit takes out leaves a copy", () => {
    expect(copies(...before, edit(5, "[[Second]] one", "one", SECOND))).toEqual([1]);
  });

  test("none where the same page load sends both", () => {
    expect(copies(...before, edit(5, "[[Second]] one", "one"))).toEqual([]);
  });

  test("none where the edit keeps the link", () => {
    expect(copies(...before, edit(5, "[[Second]] one", "[[Second]] two", SECOND))).toEqual([]);
  });

  test("none where the server stored the first text as sent", () => {
    expect(copies(["Third", "Fourth"], edit(5, "seed", "[[Second]] one"),
                  edit(5, "[[Second]] one", "one", SECOND))).toEqual([]);
  });

  test("none where the edit is on the text the server made", () => {
    expect(copies(...before, edit(10, "[[Third]] one", "one", SECOND))).toEqual([]);
  });

  test("one of two links to a title counts", () => {
    expect(copies(["Second", "Third"], edit(5, "seed", "[[Second]] #Second"),
                  edit(5, "[[Second]] #Second", "[[Second]]", SECOND))).toEqual([1]);
  });
});

describe("a title a page took between two syncs", () => {
  // Third has no page at 5, is Fourth's at 25 and is deleted.
  const taken: Change[] = [["Second", "Proptest"], ["Fourth", "Third"], ["Third"]];
  const first = edit(5, "seed", "[[Second]] [[Third]]");
  const then = (seen: number, text: string): Edit => edit(seen, "[[Second]] [[Third]]", text);

  test("a link taken out beside it leaves a copy", () => {
    expect(copies(...taken, first, then(25, "[[Third]]"))).toEqual([1]);
  });

  test("so does the link to it, read as of the sync", () => {
    // it goes plain in the edit, and the block has it still
    expect(copies(...taken, first, then(25, "[[Second]] [[Third]] x"))).toEqual([1]);
  });

  test("none where the edit has the same sync as the one before", () => {
    expect(copies(...taken, first, then(5, "[[Third]]"))).toEqual([]);
  });

  test("none where the edit has no such title", () => {
    expect(copies(...taken, first, then(25, "x"))).toEqual([]);
  });
});

describe("an edit stored as it was sent", () => {
  // Second has no page at 5, is Third's at 15 and becomes Fourth.
  const turns = (seen: number, text: string): (Edit | Change)[] => [
    ["Third", "Second"], ["Second", "Fourth"], edit(5, "seed", "[[Second]] one"),
    edit(seen, "[[Second]] one", text)];

  test("the next one's link, read as of a later sync, leaves a copy", () => {
    expect(copies(...turns(15, "[[Second]] two"))).toEqual([1]);
  });

  test("none from the same sync, or with the link taken out", () => {
    expect(copies(...turns(5, "[[Second]] two"))).toEqual([]);
    expect(copies(...turns(15, "two"))).toEqual([]);
  });
});

describe("the edit's walk", () => {
  test("a rename since the edit before is no reason for a copy", () => {
    expect(copies(edit(0, "seed", "[[Second]] one"), ["Second", "Third"],
                  edit(0, "[[Second]] one", "one", SECOND))).toEqual([]);
  });

  test("a page renamed away and back leaves the block at the text sent", () => {
    expect(copies(["Third", "Fourth"], edit(5, "seed", "Third:: one"),
                  ["Fourth", "Third"], edit(5, "Third:: one", "one", SECOND))).toEqual([]);
  });

  test("an edit on a text the block no longer leads to is an ordinary conflict", () => {
    expect(copies(["Second", "Third"], edit(5, "seed", "[[Second]] one"),
                  edit(5, "seed", "one", SECOND))).toEqual([]);
  });

  test("an edit with no hash overwrites what it finds", () => {
    expect(copies(["Third", "Fourth"], edit(undefined, null, "[[Third]] one"),
                  edit(5, null, "[[Third]] two"))).toEqual([]);
  });

  // In both, the last edit takes a link out of a text that an earlier page
  // load sent, so it leaves a copy just where the server moved that link.
  test("a text the block held is as old as the rename that rewrote it", () => {
    expect(copies(edit(0, null, "[[Second]] one"), ["Second", "Third"],
                  edit(15, "[[Second]] one", "[[Second]] two"),
                  edit(15, "[[Second]] two", "two", SECOND))).toEqual([2]);
  });

  test("or as its sync, where that is earlier", () => {
    expect(copies(["Fourth", "Proptest"], edit(5, null, "[[Second]] one"),
                  ["Second", "Third"], edit(5, "[[Second]] one", "[[Fourth]] two"),
                  edit(5, "[[Fourth]] two", "two", SECOND))).toEqual([2]);
  });

  test("a text sent again keeps the age that a rename gave it", () => {
    // The rename at 20 rewrote "#Third" as it stood just before. An edit with
    // no sync made on that text is as old, so it does not follow the rename at
    // 10. The last one had not seen that rename, and does.
    expect(copies(["Second", "Fourth"], edit(5, null, "#Third"), ["Third", "Second"],
                  edit(5, "#Third", "#Third"),
                  edit(undefined, "#Third", "[[Second]] [[Second]]"),
                  edit(5, "[[Second]] [[Second]]", "[[Second]]"))).toEqual([3]);
  });
});
