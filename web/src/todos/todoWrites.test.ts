import { describe, expect, it } from "vitest";
import { sha256Hex } from "../replica/sha256";
import { subtreeHash } from "../replica/subtreeHash";
import { canonicalTitleOf, isoDateOf as iso, orderIdxOf,
         uidOf } from "../test-mint";
import { addFailedMessage, addMessage, addOp, changeMessage, deleteAddedOp, editOps,
         failureMessage, nextAddKey, planAdd, planChange, planUndo,
         type TodoChange } from "./todoWrites";

const A = uidOf("tuid-a");
const ALPHA = canonicalTitleOf("Alpha");
const TODAY = iso("2026-12-23");
const FRIDAY = iso("2026-12-25");
const TOGGLE: TodoChange = { kind: "toggle" };
const due = (day: string | null): TodoChange =>
  ({ kind: "due", due: day === null ? null : iso(day) });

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
    ["milk", TOGGLE, null],
    ["milk", due("2026-12-25"), null],
  ])("%j %j gives %j", (live, change, after) => {
    expect(plan(live, change)).toEqual(
      after === null ? null : edit(live, after));
  });
});

describe("addFailedMessage", () => {
  it.each([
    ["{{TODO}} " + "a long line ".repeat(20) + "end",
     `"${"a long line ".repeat(20)}end" was not added: no room`],
    ["{{TODO | due: 2026-12-25}} milk",
     '"milk", due Fri 25 Dec, was not added: no room'],
    ["> {{TODO}} milk", '"> milk" was not added: no room'],
  ])("has every word of %j", (text, message) => {
    expect(addFailedMessage(text, TODAY, "no room")).toBe(message);
  });
});

describe("planUndo", () => {
  it.each([
    ["{{DOING | due: 2026-12-25}} milk", TOGGLE],
    ["{{TODO | due: friday}} milk", due("2026-12-25")],
    ["{{TODO | a | due: 2026-12-20}} milk", due(null)],
  ])("gives back %j exactly", (before, change) => {
    const made = plan(before, change);
    expect(planUndo(made!, made!.after)?.after).toBe(before);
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

  it("says where an added todo went, and its date", () => {
    expect(addMessage("{{TODO | due: 2026-12-23}} milk", TODAY))
      .toBe('Added to TODO, due today: "milk"');
    expect(addMessage("{{TODO}} milk", TODAY)).toBe('Added to TODO: "milk"');
  });
});

describe("planAdd", () => {
  it.each([
    ["milk", FRIDAY, "{{TODO | due: 2026-12-25}} milk"],
    ["milk", undefined, "{{TODO | due: 2026-12-23}} milk"],
    ["milk", null, "{{TODO}} milk"],
    ["  milk ", undefined, "{{TODO | due: 2026-12-23}} milk"],
    ["{{WAITING}} milk", FRIDAY, "{{WAITING}} milk"],
    ["{{TODO | due: 2027-01-01}} milk", null, "{{TODO | due: 2027-01-01}} milk"],
  ])("%j due %j is stored as %j", (line, day, text) => {
    expect(planAdd(line, day, TODAY)).toBe(text);
  });
});

describe("an added todo's place", () => {
  const at = (n: number) => ({ order_idx: orderIdxOf(n) });

  it.each([
    ["the clock", [], null, 1000],
    ["the clock, past the lines held", [at(0), at(7)], null, 1000],
    ["after a line from a clock that is ahead", [at(0), at(1020)], null, 1021],
    ["after an add of the same moment", [], orderIdxOf(1000), 1001],
    ["after both", [at(1020)], orderIdxOf(1008), 1021],
  ])("is %s", (_, siblings, last, key) => {
    expect(nextAddKey(siblings, last, 1000)).toBe(key);
  });

  it("is a valid key when the clock is before 1970", () => {
    expect(nextAddKey([], null, -5000)).toBe(0);
    expect(nextAddKey([], orderIdxOf(0), -5000)).toBe(1);
  });

  it("is the top level of TODO", () => {
    expect(addOp(A, "{{TODO}} milk", orderIdxOf(4))).toEqual({
      op: "create", uid: A, page_title: "TODO", parent_uid: null,
      order_idx: 4, text: "{{TODO}} milk",
    });
  });

  it("is given up by a delete guarded by the text that was added", () => {
    expect(deleteAddedOp(A, "{{TODO}} milk")).toEqual({
      op: "delete", uid: A,
      base_subtree_hash: subtreeHash([[A, "{{TODO}} milk"]]),
    });
  });
});
