import { describe, expect, it } from "vitest";
import type { BlockUid } from "../api/brands";
import { canonicalTitleOf, isoDateOf, uidOf } from "../test-mint";
import {
  holdEdited, overdueCount, stripEntries, stripNote, stripSummary,
  todoSections, type TodoEntry,
} from "./sections";

const today = isoDateOf("2026-12-23");
const NOW = new Date(2026, 11, 23, 12).getTime();
const DAY_MS = 24 * 60 * 60 * 1000;

function entry(
  tag: string, text: string,
  more: { page?: string; updated?: number | null } = {},
): TodoEntry {
  return {
    uid: uidOf(`tuid-${tag}`),
    text,
    page_title: canonicalTitleOf(more.page ?? "Alpha"),
    created_at: null,
    updated_at: more.updated ?? null,
  };
}

const due = (tag: string, day: string, page = "Alpha") =>
  entry(tag, `{{TODO | due: ${day}}} ${tag}`, { page });

const done = (tag: string, updated: number | null) =>
  entry(tag, `{{DONE}} ${tag}`, { updated });

const tags = (entries: readonly TodoEntry[]) =>
  entries.map((e) => e.uid.slice("tuid-".length));

const shape = (entries: readonly TodoEntry[]) =>
  todoSections(entries, today, NOW).map((s) => [s.id, tags(s.entries)]);

describe("todoSections", () => {
  it("files each todo by due date, in section order", () => {
    expect(shape([
      done("finished", NOW),
      entry("undated", "{{TODO}} undated"),
      due("later", "2026-12-31"),
      due("week", "2026-12-30"),
      due("tomorrow", "2026-12-24"),
      due("now", "2026-12-23"),
      due("late", "2026-12-22"),
      entry("prose", "not a todo"),
    ])).toEqual([
      ["overdue", ["late"]],
      ["today", ["now"]],
      ["next7", ["tomorrow", "week"]],
      ["later", ["later"]],
      ["none", ["undated"]],
      ["done", ["finished"]],
    ]);
  });

  it("leaves empty sections out", () => {
    expect(shape([])).toEqual([]);
    expect(shape([due("now", "2026-12-23")])).toEqual([["today", ["now"]]]);
  });

  it("counts DOING and WAITING as open", () => {
    expect(shape([
      entry("doing", "{{DOING | due: 2026-12-22}} x"),
      entry("waiting", "{{WAITING}} y"),
    ])).toEqual([["overdue", ["doing"]], ["none", ["waiting"]]]);
  });

  it("orders by due date, then page, then the order given", () => {
    expect(shape([
      due("b2", "2026-12-22", "Beta"),
      due("a2", "2026-12-22", "Alpha"),
      due("z1", "2026-12-21", "Zed"),
      due("a1", "2026-12-22", "Alpha"),
    ])).toEqual([["overdue", ["z1", "a2", "a1", "b2"]]]);
  });

  it("keeps a week of finished todos, newest change first", () => {
    expect(shape([
      done("week", NOW - 7 * DAY_MS),
      done("older", NOW - 7 * DAY_MS - 1),
      done("unstamped", null),
      done("fresh", NOW - 1),
    ])).toEqual([["done", ["fresh", "week"]]]);
  });
});

describe("overdueCount", () => {
  it("counts the open todos due before today", () => {
    expect(overdueCount([
      due("a", "2026-12-22"),
      entry("b", "{{WAITING | due: 2026-01-01}} b"),
      due("c", "2026-12-23"),
      entry("d", "{{DONE | due: 2026-12-01}} d", { updated: NOW }),
      entry("e", "{{TODO}} e"),
    ], today)).toBe(2);
  });
});

describe("stripEntries", () => {
  const entries = [
    due("now", "2026-12-23"),
    due("late", "2026-12-20"),
    due("friday", "2026-12-25"),
    entry("undated", "{{TODO}} undated"),
    entry("finished", "{{DONE | due: 2026-12-23}} x", { updated: NOW }),
    entry("finished2", "{{DONE | due: 2026-12-25}} x", { updated: NOW }),
  ];

  it("lists everything open and due by today on today's note", () => {
    expect(tags(stripEntries(entries, "today", today)))
      .toEqual(["late", "now"]);
    expect(tags(stripEntries(entries, today, today))).toEqual(["late", "now"]);
  });

  it("lists what is due that day on a later note", () => {
    expect(tags(stripEntries(entries, isoDateOf("2026-12-25"), today)))
      .toEqual(["friday"]);
  });

  it("is empty for a day before today", () => {
    expect(stripEntries(entries, isoDateOf("2026-12-20"), today)).toEqual([]);
  });
});

describe("stripNote", () => {
  it.each([
    ["December 23rd, 2026", "today"],
    ["December 24th, 2026", "2026-12-24"],
    ["December 22nd, 2026", null],
    ["Reading List", null],
    // Not a day, though a Date takes it for March 2nd.
    ["February 30th, 2027", null],
  ])("%s has the strip of %s", (page, note) => {
    expect(stripNote(canonicalTitleOf(page), today)).toBe(note);
  });
});

describe("stripSummary", () => {
  const late = due("late", "2026-12-20");
  const now = due("now", "2026-12-23");
  const friday = due("friday", "2026-12-25");
  const finished = entry("finished", "{{DONE | due: 2026-12-23}} x");

  it("counts today's note by overdue and today", () => {
    expect(stripSummary([late, late, now], "today", today))
      .toBe("2 overdue, 1 today");
    expect(stripSummary([late], "today", today)).toBe("1 overdue");
    expect(stripSummary([now, finished], "today", today)).toBe("1 today");
    expect(stripSummary([finished], "today", today))
      .toBe("Nothing left for today");
  });

  it("counts a later day as one", () => {
    const day = isoDateOf("2026-12-25");
    expect(stripSummary([friday, friday, friday], day, today)).toBe("3 due");
    expect(stripSummary([], day, today)).toBe("Nothing left for this day");
  });
});

describe("holdEdited", () => {
  const [a, b, c] = ["a", "b", "c"].map((tag) => due(tag, "2026-12-23"));
  const all = [a, b, c];
  const hold = (shown: TodoEntry[] | null, next: TodoEntry[],
                entries: TodoEntry[], uid: BlockUid | null = b.uid) =>
    holdEdited({ shown, next, entries, edited: uid });

  it("changes nothing with no block edited, or nothing shown yet", () => {
    expect(hold([a], all, all, null)).toEqual(all);
    expect(hold(null, all, all)).toEqual(all);
  });

  it("keeps a new row out", () => {
    expect(hold([a, c], all, all)).toEqual([a, c]);
  });

  it("keeps a row in its place while its marker is half typed", () => {
    expect(hold(all, [a, c], [a, c])).toEqual(all);
  });

  it("shows a kept row as it now reads", () => {
    const ticked = entry("b", "{{DONE | due: 2026-12-23}} b");
    expect(hold(all, [a, c], [a, ticked, c])).toEqual([a, ticked, c]);
  });

  it("lets the words of a listed row, and every other row, change", () => {
    const longer = due("b", "2026-12-23");
    longer.text += " and more";
    expect(hold(all, [longer, c], [longer, c])).toEqual([longer, c]);
  });
});
