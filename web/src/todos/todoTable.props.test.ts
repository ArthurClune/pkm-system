// The table over any todos at all, corrupt ones included: a parent that is
// itself, in a loop, on another page, of another topic or nowhere.
import * as fc from "fast-check";
import { expect, it } from "vitest";
import { canonicalTitleOf, isoDateOf, uidOf } from "../test-mint";
import { todoSections, type TodoEntry } from "./sections";
import { heldGroups, todoGroups, type TodoTableGroup } from "./todoTable";
import { topicKey } from "./topics";

const today = isoDateOf("2026-12-23");
const NOW = new Date(2026, 11, 23, 12).getTime();
const DAY_MS = 24 * 60 * 60 * 1000;
const MOST = 9;

const uid = (n: number) => uidOf(`tuid-${n}`);

const PART = fc.record({
  state: fc.constantFrom("TODO", "TODO", "TODO", "DOING", "WAITING", "DONE"),
  due: fc.constantFrom("", "", " | due: 2026-12-01", " | due: 2026-12-23",
                       " | due: 2026-12-28", " | due: 2027-03-01"),
  topic: fc.constantFrom("", "", "", " | topic: Work", " | topic: work",
                         " | topic: Home"),
  line: fc.constantFrom(null, "Work", "[[Home]]", "**work**:", "{{query: x}}"),
  // One past the last is a todo that is not there.
  parent: fc.option(fc.nat({ max: MOST }), { freq: 4 }),
  page: fc.constantFrom("TODO", "Alpha", "December 1st, 2026"),
  age: fc.constantFrom(0, 3, 7, 8),
});

const ENTRIES: fc.Arbitrary<TodoEntry[]> =
  fc.array(PART, { maxLength: MOST }).map((parts) => parts.map((p, n) => ({
    uid: uid(n), text: `{{${p.state}${p.due}${p.topic}}} todo ${n}`,
    page_title: canonicalTitleOf(p.page),
    created_at: null, updated_at: NOW - p.age * DAY_MS,
    ...(p.line === null ? {}
      : { section: { uid: uidOf(`tuid-line-${n}`), text: p.line } }),
    ...(p.parent === null ? {} : { parent: uid(p.parent) }),
  })));

const uids = (groups: readonly TodoTableGroup[]) =>
  groups.flatMap((g) => g.rows.map((r) => r.entry.uid));

it("lists every todo once in either sort, and the same ones", async () => {
  await fc.assert(fc.property(ENTRIES, (entries) => {
    const listed = todoSections(entries, today, NOW)
      .flatMap((s) => s.entries.map((e) => e.uid)).sort();
    for (const sort of ["topic", "due"] as const) {
      const groups = todoGroups(entries, sort, today, NOW);
      expect([...uids(groups)].sort()).toEqual(listed);
      expect(groups.every((g) => g.rows.length > 0)).toBe(true);
      expect(new Set(groups.map((g) => g.id)).size).toBe(groups.length);
    }
  }), { numRuns: 500 });
});

it("a topic's rows all have it, and a row is one level under one above", async () => {
  let nested = 0;
  await fc.assert(fc.property(ENTRIES, (entries) => {
    const groups = todoGroups(entries, "topic", today, NOW);
    const topics = groups.filter((g) => g.kind === "topic").map(({ rows }) => {
      expect(new Set(rows.map((r) => r.topic)).size).toBe(1);
      rows.forEach((row, i) => {
        if (i === 0) expect(row.depth).toBe(0);
        else expect(row.depth).toBeLessThanOrEqual(rows[i - 1].depth + 1);
        if (row.depth > 0) nested += 1;
      });
      return rows[0].topic;
    });
    const named = topics.filter((t) => t !== null);
    expect(new Set(named.map(topicKey)).size).toBe(named.length);
    // Those with none are last, and once.
    expect(topics.indexOf(null)).toBe(
      named.length < topics.length ? topics.length - 1 : -1);
  }), { numRuns: 500 });
  // Or the rows were never nested, and this checked little.
  expect(nested).toBeGreaterThan(50);
});

const places = (groups: readonly TodoTableGroup[]) => groups.map((g) =>
  [g.id, g.name, g.rows.map((r) => [r.entry.uid, r.depth])]);

/** The list changes, and a popover may open or close, in any order. */
const STEPS = fc.array(
  fc.record({ entries: ENTRIES, held: fc.boolean() }),
  { minLength: 1, maxLength: 6 });

it("held, no row moves, comes or goes, and each is as it now reads", async () => {
  let [differed, left] = [0, 0];
  await fc.assert(fc.property(
    fc.constantFrom("topic" as const, "due" as const), STEPS, (sort, steps) => {
      let shown: readonly TodoTableGroup[] = [];
      for (const { entries, held } of steps) {
        const now = todoGroups(entries, sort, today, NOW);
        const next = heldGroups({ held, shown, now });
        const live = new Map(now.flatMap((g) => g.rows)
          .map((r) => [r.entry.uid, r]));
        const was = new Map(shown.flatMap((g) => g.rows)
          .map((r) => [r.entry.uid, r]));
        expect(places(next)).toEqual(places(held ? shown : now));
        for (const r of next.flatMap((g) => g.rows)) {
          const { uid: id } = r.entry;
          expect({ ...r, depth: 0 })
            .toEqual({ ...(live.get(id) ?? was.get(id)), depth: 0 });
          if (!live.has(id)) left += 1;
        }
        if (held && JSON.stringify(places(shown)) !== JSON.stringify(places(now))) {
          differed += 1;
        }
        shown = next;
      }
    }), { numRuns: 300 });
  // Or holding made no difference, and this checked little.
  expect(differed).toBeGreaterThan(100);
  expect(left).toBeGreaterThan(100);
});
