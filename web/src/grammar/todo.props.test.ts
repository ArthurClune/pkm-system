import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isoDate } from "./isoDate";
import type { TodoState } from "./scan";
import { todoOf, withDue, withTodoState } from "./todo";

// The server's properties and alphabet (test_todo.py _texts). The pipes at a
// segment's edge sit against the " | " that separates segments.
const NOT_DUE = ["a: b", "colour: red", "note", "", "due", "x |", "| y", "|"];
const DUE = [
  "due: 2026-12-25", "DUE:2026-01-31  ", "due: 2026-02-30", "due: nope",
  "due:",
];
const TAILS = [
  "", " x", "x", "  two  spaces", " {{TODO}} later", " a | b }}",
  "\nsecond line",
];
const STATE: fc.Arbitrary<TodoState> = fc.constantFrom(
  "TODO", "DOING", "WAITING", "DONE");
const DAY = fc.date({
  min: new Date(1000, 0, 1), max: new Date(9999, 11, 31), noInvalidDate: true,
}).map(isoDate);

/** A marked text and its parts; an empty segment list draws a bare marker. */
const texts = (segments: readonly string[]) => fc.record({
  quote: fc.constantFrom("", "> "),
  brackets: fc.constantFrom<readonly [string, string]>(
    ["", ""], ["[[", "]]"], ["[[", ""], ["", "]]"]),
  state: STATE,
  lead: fc.constantFrom(" | ", "   |   "),
  chosen: fc.array(fc.constantFrom(...segments), { maxLength: 3 }),
  tail: fc.constantFrom(...TAILS),
}).map(({ quote, brackets: [open, close], state, lead, chosen, tail }) => {
  const options = chosen.length > 0 ? lead + chosen.join(" | ") : "";
  return {
    text: `${quote}{{${open}${state}${close}${options}}}${tail}`,
    quote, options, tail,
  };
});

const RUNS = { numRuns: 500 };

describe("todo marker", () => {
  it("setting the state changes nothing else", async () => {
    await fc.assert(fc.property(texts([...NOT_DUE, ...DUE]), STATE, (t, state) => {
      const before = todoOf(t.text);
      expect(before).not.toBeNull();
      const after = withTodoState(t.text, state);
      expect(todoOf(after)).toEqual({ state, due: before!.due });
      expect(after.startsWith(`${t.quote}{{`)).toBe(true);
      expect(after.endsWith(`${t.options}}}${t.tail}`)).toBe(true);
    }), RUNS);
  });

  it("setting or clearing the date changes only the date", async () => {
    await fc.assert(fc.property(
      texts([...NOT_DUE, ...DUE]), fc.option(DAY), (t, due) => {
        const before = todoOf(t.text);
        expect(before).not.toBeNull();
        const after = withDue(t.text, due);
        expect(todoOf(after)).toEqual({ state: before!.state, due });
        expect(after.startsWith(`${t.quote}{{`)).toBe(true);
        expect(after.endsWith(`}}${t.tail}`)).toBe(true);
      }), RUNS);
  });

  it("setting then clearing a date gives the text back", async () => {
    await fc.assert(fc.property(texts(NOT_DUE), DAY, (t, due) => {
      const marker = todoOf(t.text);
      expect(marker?.due).toBeNull();
      // The one exception: DOING and WAITING are rewritten without inner
      // brackets.
      const bare = marker?.state === "DOING" || marker?.state === "WAITING";
      expect(withDue(withDue(t.text, due), null)).toBe(
        bare ? t.text.replace("[[", "").replace("]]", "") : t.text);
    }), RUNS);
  });
});
