import { expect, it } from "vitest";
import { EMPTY_DRAFT, typeLine } from "./addDraft";
import { EMPTY_ADD_LINE, stepAddLine, type AddLine,
         type AddLineEvent } from "./addLine";

const edit = (line: string): AddLineEvent =>
  ({ type: "edit", draft: typeLine(EMPTY_DRAFT, line) });
const ENTER: AddLineEvent = { type: "enter" };
const run = (...events: AddLineEvent[]): AddLine =>
  events.reduce(stepAddLine, EMPTY_ADD_LINE);
const view = ({ draft, sent }: AddLine) =>
  [draft.line, sent.map((s) => [s.draft.line, s.failed])];

it("holds an entered line until it is added", () => {
  expect(view(run(edit("one"), ENTER))).toEqual(["", [["one", false]]]);
  expect(view(run(edit("one"), ENTER, { type: "added", id: 1 })))
    .toEqual(["", []]);
});

it("Enter again sends nothing more", () => {
  const once = run(edit("one"), ENTER);
  expect(stepAddLine(once, ENTER)).toBe(once);
});

it("a refused line goes back in the empty line, as it was typed", () => {
  const draft = { ...typeLine(EMPTY_DRAFT, "one"), picked: null };
  const state = run(
    { type: "edit", draft }, ENTER, { type: "refused", id: 1 });
  expect(state.draft).toEqual(draft);
  expect(state.sent).toEqual([]);
});

it("a refused line waits, marked, while another is typed", () => {
  const typing = run(
    edit("one"), ENTER, edit("two"), { type: "refused", id: 1 });
  expect(view(typing)).toEqual(["two", [["one", true]]]);
  expect(view(stepAddLine(typing, ENTER))).toEqual(["one", [["two", false]]]);
});

it("Enter on an emptied line brings a waiting one back", () => {
  expect(view(run(edit("one"), ENTER, edit("two"),
                  { type: "refused", id: 1 }, edit(""), ENTER)))
    .toEqual(["one", []]);
});

it("a day picked for the next line is not lost to a refused one", () => {
  const state = run(edit("one"), ENTER,
    { type: "edit", draft: { ...EMPTY_DRAFT, picked: null } },
    { type: "refused", id: 1 });
  expect(state.draft.picked).toBeNull();
  expect(view(state)).toEqual(["", [["one", true]]]);
});
