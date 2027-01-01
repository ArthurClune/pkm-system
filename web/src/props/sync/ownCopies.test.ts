import { describe, expect, test } from "vitest";
import type { ClientId } from "../../api/brands";
import { sha256Hex } from "../../replica/sha256";
import { batchIdOf, canonicalTitleOf, clientIdOf, seqOf } from "../../test-helpers";
import { type BlockWrite, ownCopies } from "./ownCopies";
import type { PageEvent } from "./pageEvents";

const [FIRST, SECOND, THIRD] = ["load-1", "load-2", "load-3"].map(clientIdOf);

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

describe("a text the block held, or was sent, more than once", () => {
  const [text, more] = ["[[Second]] one", "[[Second]] one x"];
  const typed = edit(0, null, text);
  const undone = (seen: number): Edit[] => [edit(seen, text, more), edit(seen, more, text)];
  const backAndOn: Change[] = [["Second", "Third"], ["Third", "Second"], ["Second", "Fourth"]];

  test("an undo's own age is the next edit's, though the block held its text later", () => {
    // so the server moves the link of that edit, and the last takes it out
    expect(copies(typed, ...backAndOn, ...undone(0), edit(15, text, more),
                  edit(15, more, "one", SECOND))).toEqual([4]);
  });

  test("the age the block gave it counts too, where that is lower", () => {
    // Second is Fourth's page until 40, then another one that takes its name.
    expect(copies(typed, ["Second", "Fourth"], ["Beta", "Third"], ...undone(0),
                  edit(15, text, "two"), ["Fourth", "Proptest"], ["Second", "Fourth"],
                  edit(15, "two", text), edit(45, text, more),
                  edit(45, more, "[[Fourth]]", SECOND))).toEqual([6]);
  });

  // In the next two, a link read as of the last edit's sync would open a new
  // page, and take out Fourth's.
  test("another page load's edit is as old as the block's text, sent again since", () => {
    expect(copies(typed, ...backAndOn, ...undone(0), edit(35, text, more, SECOND))).toEqual([]);
  });

  test("so it is where the text sent again went elsewhere than the block's", () => {
    expect(copies(typed, ["Second", "Third"], ["Third", "Fourth"], ...undone(0),
                  edit(20, text, more, SECOND))).toEqual([]);
  });

  test("but not where only page loads sent that text", () => {
    expect(copies(["Second", "Fourth"], edit(0, "seed", text), ...undone(0),
                  edit(15, text, more, SECOND))).toEqual([3]);
  });

  test("nor where it was sent after the rename that rewrote the block's", () => {
    // Second is another page from 20. The third edit is read as of its sync,
    // so it leaves no step, and the last has nothing of the server's to keep.
    expect(copies(typed, ["Second", "Fourth"], ["Fourth", "Proptest"],
                  edit(25, "[[Proptest]] one", "two"), ["Second", "Beta"],
                  edit(25, "two", text), edit(35, text, more, SECOND),
                  edit(35, more, "x", THIRD))).toEqual([3]);
  });

  test("a text sent after that rename keeps its own age", () => {
    expect(copies(typed, ["Second", "Fourth"], ["Fourth", "Proptest"],
                  edit(25, "[[Proptest]] one", "two"), ["Second", "Fourth"],
                  edit(25, "two", text), edit(25, text, more),
                  edit(35, more, "[[Fourth]]", SECOND))).toEqual([]);
  });

  test("a text the block came back to is walked from the last time", () => {
    expect(copies(typed, ["Second", "Fourth"], ["Fourth", "Third"], ["Third", "Fourth"],
                  edit(undefined, "[[Third]] one", "[[Third]] two"),
                  edit(35, "[[Third]] two", "two", SECOND))).toEqual([2]);
  });
});
