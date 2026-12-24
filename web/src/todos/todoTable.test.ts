import { describe, expect, it } from "vitest";
import { canonicalTitleOf, isoDateOf, uidOf } from "../test-mint";
import type { TodoEntry } from "./sections";
import { listedTopics, pickFromList, pickTyped, placeTopic, todoGroups,
         type TodoSort } from "./todoTable";

const today = isoDateOf("2026-12-23");
const NOW = new Date(2026, 11, 23, 12).getTime();

/** A todo under the line `line`, and under the todo `parent` if given. */
function entry(tag: string, more: {
  line?: string; parent?: string; due?: string; topic?: string;
  state?: string; page?: string; updated?: number; text?: string;
} = {}): TodoEntry {
  const options = [more.due && `due: ${more.due}`,
                   more.topic && `topic: ${more.topic}`]
    .filter(Boolean).map((o) => ` | ${o}`).join("");
  return {
    uid: uidOf(`tuid-${tag}`),
    text: `{{${more.state ?? "TODO"}${options}}} ${more.text ?? tag}`,
    page_title: canonicalTitleOf(more.page ?? "TODO"),
    created_at: null, updated_at: more.updated ?? null,
    ...(more.line === undefined ? {} : {
      section: { uid: uidOf(`tuid-line-${tag}`), text: more.line } }),
    ...(more.parent === undefined ? {} : {
      parent: uidOf(`tuid-${more.parent}`) }),
  };
}

const groupsOf = (entries: readonly TodoEntry[], sort: TodoSort) =>
  todoGroups(entries, sort, today, NOW);

const tag = (e: TodoEntry) => e.uid.slice("tuid-".length);

/** Each group's name and rows, a row indented by two spaces a level. */
const shape = (entries: readonly TodoEntry[], sort: TodoSort) =>
  groupsOf(entries, sort).map((g) => [
    g.name, ...g.rows.map((r) => "  ".repeat(r.depth) + tag(r.entry))]);

describe("sorted by topic", () => {
  it("has a group for each topic, alphabetical without case, none last", () => {
    const groups = groupsOf([
      entry("a"), entry("b", { line: "Work" }), entry("c", { line: "garden" }),
      entry("d", { line: "[[Alpha Project]]" }), entry("e", { line: "work" }),
    ], "topic");
    expect(groups.map((g) => [g.kind, g.name, g.rows.map((r) => tag(r.entry))]))
      .toEqual([
        ["topic", "Alpha Project", ["d"]], ["topic", "garden", ["c"]],
        ["topic", "Work", ["b", "e"]], ["topic", "No topic", ["a"]],
      ]);
    expect(new Set(groups.map((g) => g.id)).size).toBe(4);
  });

  it("a topic named as the last groups are is a group of its own", () => {
    const groups = groupsOf([
      entry("a"), entry("b", { line: "No topic" }),
      entry("c", { line: "none" }), entry("d", { line: "done" }),
      entry("e", { state: "DONE", updated: NOW }),
    ], "topic");
    expect(groups.map((g) => g.name)).toEqual(
      ["done", "No topic", "none", "No topic", "Done this week"]);
    expect(new Set(groups.map((g) => g.id)).size).toBe(5);
  });

  it("goes by due date in a topic, undated last, then page order", () => {
    expect(shape([
      entry("undated", { line: "Work" }),
      entry("later", { line: "Work", due: "2027-02-01" }),
      entry("late", { line: "Work", due: "2026-12-01" }),
      entry("also-undated", { line: "Work" }),
      entry("beta", { topic: "Work", page: "Beta" }),
      entry("alpha", { topic: "Work", page: "Alpha", due: "2027-02-01" }),
    ], "topic")).toEqual([
      ["Work", "late", "alpha", "later", "beta", "undated", "also-undated"]]);
  });

  it("places a parent and those under it as one, by the parent's date", () => {
    expect(shape([
      entry("parent", { line: "Work", due: "2027-01-10" }),
      entry("child", { line: "Work", parent: "parent" }),
      entry("grandchild", { line: "Work", parent: "child", due: "2026-12-01" }),
      entry("early-child", { line: "Work", parent: "parent",
                             due: "2026-12-02" }),
      entry("other", { line: "Work", due: "2027-01-01" }),
      entry("last", { line: "Work", due: "2027-01-20" }),
    ], "topic")).toEqual([[
      "Work", "other", "parent", "  early-child", "  child", "    grandchild",
      "last"]]);
  });

  it("does not nest a todo of another topic than its parent's", () => {
    expect(shape([
      entry("parent", { line: "Work" }),
      entry("child", { line: "Work", parent: "parent", topic: "Home" }),
    ], "topic")).toEqual([["Home", "child"], ["Work", "parent"]]);
  });

  it("nests under the nearest todo above it that is in the topic", () => {
    expect(shape([
      entry("top", { line: "Work" }),
      entry("away", { line: "Work", parent: "top", topic: "Home" }),
      entry("back", { line: "Work", parent: "away", topic: "Work" }),
      entry("finished", { line: "Work", parent: "top", state: "DONE" }),
      entry("below", { line: "Work", parent: "finished" }),
    ], "topic")).toEqual([
      ["Home", "away"], ["Work", "top", "  back", "  below"]]);
  });

  it("a todo under a finished one keeps its topic, at the left", () => {
    expect(shape([
      entry("finished", { line: "Work", state: "DONE", updated: NOW }),
      entry("child", { line: "Work", parent: "finished" }),
    ], "topic")).toEqual([["Work", "child"], ["Done this week", "finished"]]);
  });

  it("lists every todo of a parent loop, from the first", () => {
    expect(shape([
      entry("a", { parent: "b", topic: "Work" }),
      entry("b", { parent: "a", topic: "Work" }),
      entry("self", { parent: "self", topic: "Work" }),
    ], "topic")).toEqual([["Work", "self", "a", "  b"]]);
  });

  it("says nothing of the parent", () => {
    const [{ rows }] = groupsOf([
      entry("parent", { line: "Work" }),
      entry("child", { line: "Work", parent: "parent" })], "topic");
    expect(rows.map((r) => r.under)).toEqual([null, null]);
  });
});

describe("sorted by due date", () => {
  const entries = [
    entry("parent", { line: "Work", due: "2027-01-10",
                      text: "read [[Some Book]]" }),
    entry("child", { line: "Work", parent: "parent", due: "2026-12-23" }),
    entry("late", { due: "2026-12-01" }),
    entry("soon", { due: "2026-12-30" }),
    entry("undated"),
    entry("finished", { state: "DONE", updated: NOW, parent: "parent" }),
  ];

  it("has the groups of the days, each todo where its date puts it", () => {
    expect(shape(entries, "due")).toEqual([
      ["Overdue", "late"], ["Today", "child"], ["Next 7 days", "soon"],
      ["Later", "parent"], ["No date", "undated"],
      ["Done this week", "finished"],
    ]);
    expect(groupsOf(entries, "due").map((g) => g.kind)).toEqual(
      ["due", "due", "due", "due", "due", "done"]);
  });

  it("gives a nested todo its parent's text, without the marker", () => {
    const under = new Map(groupsOf(entries, "due").flatMap((g) => g.rows)
      .map((r) => [tag(r.entry), r.under]));
    expect(under.get("child")).toBe("read [[Some Book]]");
    expect(under.get("finished")).toBe("read [[Some Book]]");
    expect(under.get("parent")).toBeNull();
  });

  it("says nothing of a parent it does not know", () => {
    const [{ rows }] = groupsOf([entry("child", { parent: "gone" })], "due");
    expect(rows[0].under).toBeNull();
  });
});

it.each(["topic", "due"] as const)(
  "%s: ends with what was done this week, newest first and flat", (sort) => {
    const groups = groupsOf([
      entry("a", { line: "Work", state: "DONE", updated: NOW - 2 }),
      entry("b", { line: "Home", state: "DONE", updated: NOW - 1 }),
      entry("c", { line: "Home", state: "DONE", updated: NOW - 3,
                   parent: "b" }),
      entry("d", { line: "Work" }),
    ], sort);
    const last = groups[groups.length - 1];
    expect([last.id, last.kind, last.name])
      .toEqual(["done", "done", "Done this week"]);
    expect(last.rows.map((r) => [tag(r.entry), r.depth, r.topic]))
      .toEqual([["b", 0, "Home"], ["a", 0, "Work"], ["c", 0, "Home"]]);
  });

it("says whether a todo has a topic of its own", () => {
  const rows = groupsOf([
    entry("own", { line: "Work", topic: "Work" }),
    entry("line", { line: "Work" }),
    entry("inherits", { line: "Work", parent: "own" }),
  ], "due").flatMap((g) => g.rows);
  expect(rows.map((r) => [tag(r.entry), r.topic, r.ownTopic])).toEqual([
    ["own", "Work", true], ["line", "Work", false],
    ["inherits", "Work", false]]);
});

it("lists each topic once, in alphabetical order", () => {
  const groups = groupsOf([
    entry("a", { line: "work" }), entry("b", { line: "Garden" }),
    entry("c"), entry("d", { topic: "WORK" }),
    entry("e", { line: "Attic", state: "DONE", updated: NOW }),
  ], "due");
  expect(listedTopics(groups)).toEqual(["Attic", "Garden", "work"]);
});

describe("placeTopic", () => {
  const entries = [
    entry("own", { line: "Work", topic: "Home" }),
    entry("child", { line: "Work", parent: "own", topic: "Garden" }),
    entry("bare", { topic: "Home" }),
    entry("page", { topic: "Home", page: "Some Project" }),
  ];
  it.each([
    ["own", "Work"], ["child", "Home"], ["bare", null],
    ["page", "Some Project"],
  ])("%s would have %s without its own", (name, topic) => {
    expect(placeTopic(entries, uidOf(`tuid-${name}`))).toBe(topic);
  });
});

describe("what a pick in the topic picker asks for", () => {
  const topics = ["Home", "Work"];
  const fromLine = { topic: "Work", ownTopic: false };
  const own = { topic: "Work", ownTopic: true };
  const none = { topic: null, ownTopic: false };

  it("a listed topic is asked for unless the todo has it", () => {
    expect(pickFromList("Home", fromLine)).toEqual({ kind: "ask", topic: "Home" });
    expect(pickFromList("Work", fromLine)).toEqual({ kind: "keep" });
    expect(pickFromList("Work", own)).toEqual({ kind: "keep" });
    // The name of a line, which a typed "none" is not.
    expect(pickFromList("None", own)).toEqual({ kind: "ask", topic: "None" });
  });

  it.each([
    ["Garden", "Garden"], ["  Garden  shed ", "Garden shed"],
    ["R&D [core] | ops", "R&D core ops"], ["#Garden", "Garden"],
    // As the others spell it
    ["home", "Home"], ["[[HOME]]", "Home"],
  ])("typed %j asks for %s", (typed, topic) => {
    expect(pickTyped(typed, fromLine, topics)).toEqual({ kind: "ask", topic });
  });

  it("the topic it has, typed in any case, writes nothing", () => {
    expect(pickTyped("wORK", fromLine, topics)).toEqual({ kind: "keep" });
    expect(pickTyped("work", own, topics)).toEqual({ kind: "keep" });
  });

  it.each(["none", "None", " NONE ", "[[none]]"])(
    "typed %j clears the todo's own topic", (typed) => {
      expect(pickTyped(typed, own, topics)).toEqual({ kind: "ask", topic: null });
      expect(pickTyped(typed, none, topics)).toEqual({ kind: "keep" });
      expect(pickTyped(typed, fromLine, topics)).toEqual({
        kind: "refuse",
        why: "It has no topic of its own: Work comes from where it is written.",
      });
    });

  it("a name that comes to nothing is refused, and says why", () => {
    expect(pickTyped("  ", own, topics))
      .toEqual({ kind: "refuse", why: "Type a name for the topic." });
    expect(pickTyped("[] |", own, topics)).toEqual({
      kind: "refuse", why: "A topic can't hold { } [ ] | ` or a reference.",
    });
  });
});
