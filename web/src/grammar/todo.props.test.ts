import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isoDate } from "./isoDate";
import type { TodoState } from "./scan";
import { todoOf, withDue, withTodoState } from "./todo";
import { topicOf, topicValue, withTopic } from "./todoTopic";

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
// These read as no topic, but a write of the topic replaces or drops them.
const EMPTY_TOPIC = ["topic:", "topic:  "];
const TOPIC = ["topic: A", "TOPIC : b c  ", "topic: x |"];
// What a caller may ask for; the last has nothing left, which clears.
const NAME = fc.constantFrom(
  "W", "Two words", "R&D [core] | ops", "a |", "[]");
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

/** The `topic` segments of a marked text, and its other segments. */
function topicApart(text: string): [string[], string[]] {
  const head = text.slice(0, text.indexOf("}}"));
  const segments = head.includes("| ")
    ? head.slice(head.indexOf("| ") + 2).split(" | ") : [];
  const named = (s: string) => s.includes(":")
    && s.slice(0, s.indexOf(":")).trim().toLowerCase() === "topic";
  return [segments.filter(named), segments.filter((s) => !named(s))];
}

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

  it("setting or clearing the topic changes only the topic", async () => {
    await fc.assert(fc.property(
      texts([...NOT_DUE, ...DUE, ...TOPIC, ...EMPTY_TOPIC]), fc.option(NAME),
      (t, name) => {
        const before = todoOf(t.text);
        expect(before).not.toBeNull();
        const after = withTopic(t.text, name);
        expect(todoOf(after)).toEqual(before);
        const wanted = name === null ? null : topicValue(name);
        expect(topicOf(after)).toBe(wanted);
        const [named, others] = topicApart(after);
        expect(named).toEqual(wanted === null ? [] : [`topic: ${wanted}`]);
        expect(others).toEqual(topicApart(t.text)[1]);
        expect(after.startsWith(`${t.quote}{{`)).toBe(true);
        expect(after.endsWith(`}}${t.tail}`)).toBe(true);
      }), RUNS);
  });

  it("setting then clearing a topic gives the text back", async () => {
    await fc.assert(fc.property(
      texts([...NOT_DUE, ...DUE]), NAME, (t, name) => {
        expect(topicOf(t.text)).toBeNull();
        const state = todoOf(t.text)?.state;
        const bare = state === "DOING" || state === "WAITING";
        expect(withTopic(withTopic(t.text, name), null)).toBe(
          bare ? t.text.replace("[[", "").replace("]]", "") : t.text);
      }), RUNS);
  });
});
