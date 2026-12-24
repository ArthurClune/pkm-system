// pattern: Functional Core
// The Todos page's table: its groups and their rows, in either sort, and what
// a pick in a row's topic picker asks for. Every todo that sections.ts lists
// is in it once, even when the parents given are corrupt.

import type { BlockUid, IsoDate } from "../api/brands";
import { strip } from "../grammar/macroOptions";
import { withTodoState } from "../grammar/todo";
import { topicOf, topicValue, withTopic } from "../grammar/todoTopic";
import { todoSections, type SectionId, type TodoEntry } from "./sections";
import { topicKey, topicsOf } from "./topics";

export type TodoSort = "topic" | "due";

export interface TodoTableRow {
  entry: TodoEntry;
  topic: string | null;
  /** Its marker has a `topic:`, rather than its place giving it one. */
  ownTopic: boolean;
  /** How many of the rows above it in its group it is nested under. */
  depth: number;
  /** The text of the todo it is nested under, in the due sort only: there
   * the two can be far apart. */
  under: string | null;
}

export interface TodoTableGroup {
  id: string;
  name: string;
  kind: "topic" | "due" | "done";
  rows: TodoTableRow[];
}

const SECTION_NAMES: Record<SectionId, string> = {
  overdue: "Overdue", today: "Today", next7: "Next 7 days", later: "Later",
  none: "No date", done: "Done this week",
};

const NO_TOPIC = "No topic";

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item); else groups.set(key, [item]);
  }
  return groups;
}

type ByUid = ReadonlyMap<BlockUid, TodoEntry>;

/** The nearest todo above `entry` that is in `group`. */
function aboveIn(
  group: ReadonlySet<BlockUid>, entry: TodoEntry, all: ByUid,
): BlockUid | null {
  const seen = new Set([entry.uid]);
  let above = entry.parent;
  // One met before is a corrupt loop.
  while (above !== undefined && !seen.has(above)) {
    if (group.has(above)) return above;
    seen.add(above);
    above = all.get(above)?.parent;
  }
  return null;
}

/** `entries` in their order, but each followed by those nested under it. */
function nested(
  entries: readonly TodoEntry[], all: ByUid,
): { entry: TodoEntry; depth: number }[] {
  const group = new Set(entries.map((e) => e.uid));
  const under = groupBy(entries, (e) => aboveIn(group, e, all));
  const placed = new Set<BlockUid>();
  const rows: { entry: TodoEntry; depth: number }[] = [];
  const place = (entry: TodoEntry, depth: number) => {
    if (placed.has(entry.uid)) return;
    placed.add(entry.uid);
    rows.push({ entry, depth });
    for (const child of under.get(entry.uid) ?? []) place(child, depth + 1);
  };
  for (const entry of under.get(null) ?? []) place(entry, 0);
  // A loop has no top, so what is left starts at its first.
  for (const entry of entries) place(entry, 0);
  return rows;
}

const byName = (a: string, b: string): number =>
  topicKey(a).localeCompare(topicKey(b));

export function todoGroups(
  entries: readonly TodoEntry[], sort: TodoSort, today: IsoDate,
  nowMs: number,
): TodoTableGroup[] {
  const all: ByUid = new Map(entries.map((e) => [e.uid, e]));
  const topics = topicsOf(entries);
  const topicFor = (entry: TodoEntry) => topics.get(entry.uid) ?? null;
  const row = (entry: TodoEntry, depth = 0): TodoTableRow => {
    const parent = sort === "due" && entry.parent !== undefined
      ? all.get(entry.parent) : undefined;
    return {
      entry, depth, topic: topicFor(entry),
      ownTopic: topicValue(topicOf(entry.text) ?? "") !== null,
      under: parent ? withTodoState(parent.text, null) : null,
    };
  };

  const bySection = todoSections(entries, today, nowMs).map(
    (section): TodoTableGroup => ({
      id: section.id, name: SECTION_NAMES[section.id],
      kind: section.id === "done" ? "done" : "due",
      rows: section.entries.map((e) => row(e)),
    }));
  if (sort === "due") return bySection;

  // The sections one after the other are in the order a topic has: by due
  // date, undated last.
  const open = bySection.filter((g) => g.kind === "due")
    .flatMap((g) => g.rows.map((r) => r.entry));
  const byTopic = [...groupBy(open, topicFor)].sort(([a], [b]) =>
    a === null ? 1 : b === null ? -1 : byName(a, b));
  return [
    ...byTopic.map(([topic, some]): TodoTableGroup => ({
      id: topic === null ? "no-topic" : `topic:${topicKey(topic)}`,
      name: topic ?? NO_TOPIC, kind: "topic",
      rows: nested(some, all).map(({ entry, depth }) => row(entry, depth)),
    })),
    ...bySection.filter((g) => g.kind === "done"),
  ];
}

/** What the table shows: `now`, or while `held` the groups and rows of
 * `shown` in their places, each todo as `now` has it. One that is gone stays,
 * as it last was. */
export function heldGroups({ held, shown, now }: {
  held: boolean;
  shown: readonly TodoTableGroup[]; now: readonly TodoTableGroup[];
}): readonly TodoTableGroup[] {
  if (!held) return now;
  const rows = new Map(
    now.flatMap((g) => g.rows).map((r) => [r.entry.uid, r]));
  return shown.map((group) => ({
    ...group,
    rows: group.rows.map((r) =>
      ({ ...rows.get(r.entry.uid) ?? r, depth: r.depth })),
  }));
}

/** The topics of the listed todos, in alphabetical order. */
export const listedTopics = (groups: readonly TodoTableGroup[]): string[] =>
  [...new Set(groups.flatMap((g) => g.rows.flatMap((r) => r.topic ?? [])))]
    .sort(byName);

/** The topic a todo would have without a `topic:` of its own. */
export const placeTopic = (
  entries: readonly TodoEntry[], uid: BlockUid,
): string | null =>
  topicsOf(entries.map((e) => e.uid === uid
    ? { ...e, text: withTopic(e.text, null) } : e)).get(uid) ?? null;

export type TopicPick =
  | { kind: "ask"; topic: string | null }
  /** Nothing to write. */
  | { kind: "keep" }
  | { kind: "refuse"; why: string };

type Has = Pick<TodoTableRow, "topic" | "ownTopic">;

export const pickFromList = (topic: string, has: Has): TopicPick =>
  topic === has.topic ? { kind: "keep" } : { kind: "ask", topic };

/** "none" clears the todo's own topic, as `pkm update --topic none` does. */
export function pickTyped(
  typed: string, has: Has, topics: readonly string[],
): TopicPick {
  const name = topicValue(typed);
  if (name === null) {
    return { kind: "refuse", why: strip(typed) === ""
      ? "Type a name for the topic." : "A topic can't hold { } [ ] | ` or a reference." };
  }
  const key = topicKey(name);
  if (key === "none") {
    if (has.ownTopic) return { kind: "ask", topic: null };
    return has.topic === null ? { kind: "keep" } : {
      kind: "refuse", why: "It has no topic of its own:"
        + ` ${has.topic} comes from where it is written.`,
    };
  }
  return pickFromList(topics.find((t) => topicKey(t) === key) ?? name, has);
}
