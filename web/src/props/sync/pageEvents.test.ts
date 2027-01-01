import { describe, expect, test } from "vitest";
import { eventsAfter, follow, type PageEvent, pageEvents, standingAt } from "./pageEvents";
import { batchIdOf, canonicalTitleOf, seqOf } from "../../test-helpers";

const DAY = 24 * 60 * 60 * 1000;

const event = (n: number, old: string, to: string | null,
               over: Partial<PageEvent> = {}): PageEvent => ({
  seq: seqOf(n), ord: n, at: 0, after_batch_id: null, old: canonicalTitleOf(old),
  to: to === null ? null : canonicalTitleOf(to), ...over,
});

const fate = (named: string, ...events: PageEvent[]): unknown[] => {
  const f = follow(canonicalTitleOf(named), events);
  return [f.kind, f.title, f.seqs];
};

describe("follow", () => {
  test("a title no event names is the same", () => {
    expect(fate("A", event(1, "B", "C"))).toEqual(["same", "A", []]);
  });

  test("a title is followed through each rename", () => {
    expect(fate("A", event(1, "A", "B"), event(2, "X", "Y"), event(3, "B", "C")))
      .toEqual(["moved", "C", [1, 3]]);
  });

  test("one deleted is gone under its last name, whatever comes later", () => {
    expect(fate("A", event(1, "A", "B"), event(2, "B", null), event(3, "C", "B")))
      .toEqual(["gone", "B", [1, 2]]);
  });

  test("one a page is renamed to first is unnamed, whatever comes later", () => {
    expect(fate("A", event(1, "B", "A"), event(2, "A", null))).toEqual(["unnamed", "A", []]);
  });

  test("one a page is renamed to after it moved is not", () => {
    expect(fate("A", event(1, "A", "B"), event(2, "C", "A"))).toEqual(["moved", "B", [1]]);
  });

  test("a page renamed away and back has moved", () => {
    expect(fate("A", event(1, "A", "B"), event(2, "B", "A"))).toEqual(["moved", "A", [1, 2]]);
  });
});

test("pageEvents puts both logs in commit order", () => {
  const at = { at: 0, after_batch_id: null };
  const [a, b, c] = ["A", "B", "C"].map(canonicalTitleOf);
  expect(pageEvents([{ ...at, old_title: a, new_title: b, seq: seqOf(5), ord: 2 }],
                    [{ ...at, title: c, seq: seqOf(3), ord: 1, uids: [] },
                     { ...at, title: b, seq: seqOf(9), ord: 3, uids: [] }]))
    .toEqual([event(3, "C", null, { ord: 1 }), event(5, "A", "B", { ord: 2 }),
              event(9, "B", null, { ord: 3 })]);
});

test("eventsAfter leaves out those the batch had seen", () => {
  const events = [event(3, "A", "B"), event(5, "B", "C")];
  expect(eventsAfter(events, 3)).toEqual([events[1]]);
  expect(eventsAfter(events, 2)).toEqual(events);
});

describe("standingAt", () => {
  const applied = ["b1", "b2"].map((b) => ({ batch_id: batchIdOf(b) }));
  const after = batchIdOf("b1");
  const seqs = (at: number, ...events: PageEvent[]): number[] =>
    standingAt(events, applied, at).map((e) => e.seq);

  test("holds the events ahead of the batch", () => {
    const events = [event(1, "A", "B"), event(2, "B", "C", { after_batch_id: after })];
    expect(seqs(0, ...events)).toEqual([1]);
    expect(seqs(1, ...events)).toEqual([1, 2]);
  });

  test("a rename past the retention forgets older renames, and no delete", () => {
    expect(seqs(1, event(1, "A", "B"), event(2, "X", null),
                event(3, "C", "D", { at: 30 * DAY + 1 }))).toEqual([2, 3]);
  });

  test("a delete past the retention forgets older deletes, and no rename", () => {
    expect(seqs(1, event(1, "A", "B"), event(2, "X", null),
                event(3, "C", null, { at: 30 * DAY + 1 }))).toEqual([1, 3]);
  });

  test("nothing is forgotten at the retention, nor by what follows the batch", () => {
    expect(seqs(1, event(1, "A", "B"), event(3, "C", "D", { at: 30 * DAY }))).toEqual([1, 3]);
    expect(seqs(0, event(1, "A", "B"),
                event(3, "C", "D", { at: 31 * DAY, after_batch_id: after }))).toEqual([1]);
  });
});
