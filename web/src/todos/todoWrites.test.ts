import { describe, expect, it } from "vitest";
import { sha256Hex } from "../replica/sha256";
import { canonicalTitleOf, isoDateOf as iso, uidOf } from "../test-mint";
import { changeMessage, editOps, failureMessage, planChange, planUndo,
         reversed, type TodoChange } from "./todoWrites";

const A = uidOf("tuid-a");
const ALPHA = canonicalTitleOf("Alpha");
const TODAY = iso("2026-12-23");
const TOGGLE: TodoChange = { kind: "toggle" };
const due = (day: string | null): TodoChange =>
  ({ kind: "due", due: day === null ? null : iso(day) });
const topic = (name: string | null): TodoChange =>
  ({ kind: "topic", topic: name });

/** Every overdue todo to today. */
const OVERDUE: TodoChange = { kind: "due", due: TODAY, dueBefore: TODAY };

const plan = (live: string, change: TodoChange) =>
  planChange(A, ALPHA, live, change);
const edit = (before: string, after: string) =>
  ({ uid: A, title: ALPHA, before, after });

describe("planChange", () => {
  it.each([
    ["{{TODO}} milk", TOGGLE, "{{DONE}} milk"],
    ["> {{[[TODO]] | due: 2026-12-25}} **milk** ", TOGGLE,
     "> {{[[DONE]] | due: 2026-12-25}} **milk** "],
    ["{{DOING}} milk", TOGGLE, "{{DONE}} milk"],
    ["{{DONE}} milk", TOGGLE, "{{TODO}} milk"],
    ["{{TODO}} milk", due("2026-12-25"), "{{TODO | due: 2026-12-25}} milk"],
    ["> {{[[TODO]] | due: 2026-12-25}} milk", due(null),
     "> {{[[TODO]]}} milk"],
    ["{{TODO | due: 2026-12-25}} milk", due("2026-12-25"), null],
    ["{{TODO}} milk", due(null), null],
    ["{{TODO | due: 2026-12-20}} milk", OVERDUE,
     "{{TODO | due: 2026-12-23}} milk"],
    ["{{DONE | due: 2026-12-20}} milk", OVERDUE, null],
    ["{{TODO | due: 2026-12-25}} milk", OVERDUE, null],
    ["{{TODO}} milk", OVERDUE, null],
    ["> {{[[TODO]] | due: 2026-12-25}} **milk** ", topic("Work"),
     "> {{[[TODO]] | due: 2026-12-25 | topic: Work}} **milk** "],
    ["{{TODO | topic: Work}} milk", topic("Home [a]"),
     "{{TODO | topic: Home a}} milk"],
    ["{{DONE | topic: Work | x}} milk", topic(null), "{{DONE | x}} milk"],
    ["{{TODO | topic: Work}} milk", topic(" Work "), null],
    ["{{TODO}} milk", topic(null), null],
    ["{{TODO}} milk", topic("[]"), null],
    ["milk", TOGGLE, null],
    ["milk", due("2026-12-25"), null],
    ["milk", topic("Work"), null],
  ])("%j %j gives %j", (live, change, after) => {
    expect(plan(live, change)).toEqual(
      after === null ? null : edit(live, after));
  });
});

describe("planUndo", () => {
  it.each([
    ["{{DOING | due: 2026-12-25}} milk", TOGGLE],
    ["{{TODO | due: friday}} milk", due("2026-12-25")],
    ["{{TODO | a | due: 2026-12-20}} milk", due(null)],
    ["{{TODO | topic: a | b | topic: c}} milk", topic("Work")],
    ["{{TODO | topic: }} milk", topic("Work")],
    ["{{TODO | topic:Work | due: 2026-12-20}} milk", topic(null)],
  ])("gives back %j exactly", (before, change) => {
    const made = plan(before, change)!;
    const undone = planUndo(made, made.after)!;
    expect(undone.after).toBe(before);
    expect(planUndo(reversed(made), before)?.after).toBe(made.after);
  });

  it.each([
    ["words added since a tick",
     edit("{{DOING}} milk", "{{DONE}} milk"),
     "{{DONE}} milk and bread", "{{DOING}} milk and bread"],
    ["words added since a date",
     edit("{{TODO | due: 2026-12-20}} milk", "{{TODO | due: 2026-12-23}} milk"),
     "> {{TODO | due: 2026-12-23}} oat milk",
     "> {{TODO | due: 2026-12-20}} oat milk"],
    ["words added since a first date",
     edit("{{TODO}} milk", "{{TODO | due: 2026-12-23}} milk"),
     "{{TODO | due: 2026-12-23}} oat milk", "{{TODO}} oat milk"],
    ["a new date since a tick, which stays",
     edit("{{TODO | due: 2026-12-20}} milk", "{{DONE | due: 2026-12-20}} milk"),
     "{{DONE | due: 2026-12-28}} milk", "{{TODO | due: 2026-12-28}} milk"],
    ["words and a date added since a topic",
     edit("{{TODO | topic: Home}} milk", "{{TODO | topic: Work}} milk"),
     "> {{TODO | due: 2026-12-23 | topic: Work}} oat milk",
     "> {{TODO | due: 2026-12-23 | topic: Home}} oat milk"],
    ["a tick since a first topic",
     edit("{{TODO}} milk", "{{TODO | topic: Work}} milk"),
     "{{DONE | topic: Work}} milk", "{{DONE}} milk"],
    ["words added since a topic was cleared",
     edit("{{TODO | topic: Work}} milk", "{{TODO}} milk"),
     "{{TODO}} oat milk", "{{TODO | topic: Work}} oat milk"],
    ["a topic since a tick, which stays",
     edit("{{TODO}} milk", "{{DONE}} milk"),
     "{{DONE | topic: Work}} milk", "{{TODO | topic: Work}} milk"],
  ])("puts back only the marker: %s", (_, made, live, after) => {
    expect(planUndo(made, live)).toEqual(edit(live, after));
  });

  it.each([
    ["the block is unknown", null],
    ["the marker is gone", "milk"],
    ["the date was changed again", "{{TODO | due: 2026-12-28}} milk"],
    ["the write never landed", "{{TODO}} milk"],
  ])("is null when %s", (_, live) => {
    const made = edit("{{TODO}} milk", "{{TODO | due: 2026-12-23}} milk");
    expect(planUndo(made, live)).toBeNull();
  });

  it("leaves a topic that was changed again", () => {
    const made = edit("{{TODO}} milk", "{{TODO | topic: Work}} milk");
    expect(planUndo(made, "{{TODO | topic: Home}} milk")).toBeNull();
    expect(planUndo(made, "{{TODO}} oat milk")).toBeNull();
  });
});

it("editOps stamps the text each edit was made from, and its page", () => {
  expect(editOps([edit("{{TODO}} a", "{{DONE}} a")])).toEqual([{
    op: "update_text", uid: A, text: "{{DONE}} a",
    base_text_hash: sha256Hex("{{TODO}} a"), page_title: ALPHA,
  }]);
});

describe("messages", () => {
  const say = (live: string, change: TodoChange) =>
    changeMessage([plan(live, change)!], change, TODAY);

  it.each([
    ["{{TODO | due: 2026-12-25}} ring the plumber", TOGGLE,
     'Done: "ring the plumber"'],
    ["> {{DONE}} ring the plumber", TOGGLE, 'Reopened: "ring the plumber"'],
    ["{{TODO}} ring the plumber", due("2026-12-25"),
     'Due Fri 25 Dec: "ring the plumber"'],
    ["{{TODO}} ring the plumber", due("2026-12-23"),
     'Due today: "ring the plumber"'],
    ["{{TODO | due: 2026-12-25}} ring the plumber", due(null),
     'No date: "ring the plumber"'],
    ["{{TODO}} ring the plumber", topic("Work"),
     'Topic Work: "ring the plumber"'],
    ["{{TODO}} ring the plumber", topic(" R&D [core] | ops "),
     'Topic R&D core ops: "ring the plumber"'],
    ["{{TODO | topic: Work}} ring the plumber", topic(null),
     'No topic of its own: "ring the plumber"'],
    ["{{TODO | topic: Work}} ring the plumber", topic("[]"),
     'No topic of its own: "ring the plumber"'],
  ])("%j %j says %j", (live, change, message) => {
    expect(say(live, change)).toBe(message);
  });

  it("shortens past 60 characters, never inside one", () => {
    const sixty = "🙂".repeat(60);
    expect(say(`{{TODO}} ${sixty}`, TOGGLE)).toBe(`Done: "${sixty}"`);
    expect(say(`{{TODO}} ${sixty}x`, TOGGLE)).toBe(`Done: "${sixty}…"`);
  });

  it.each([
    [due("2026-12-23"), "3 todos due today"],
    [due("2026-12-25"), "3 todos due Fri 25 Dec"],
    [due(null), "3 todos with no date"],
    [topic("[[Work]]"), "3 todos, topic Work"],
    [topic(null), "3 todos with no topic of their own"],
    [TOGGLE, "3 todos changed"],
  ])("counts several: %j", (change, message) => {
    const one = edit("{{TODO}} a", "{{DONE}} a");
    expect(changeMessage([one, one, one], change, TODAY)).toBe(message);
  });

  it("names what failed", () => {
    const one = edit("{{TODO}} milk", "{{DONE}} milk");
    expect(failureMessage([one], "offline"))
      .toBe('The change to "milk" failed: offline');
    expect(failureMessage([one, one], "offline"))
      .toBe("The change to 2 todos failed: offline");
  });
});
