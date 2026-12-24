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

// Drawn twice, so that a run reaches them often enough for a floor.
const ANY_TOPIC = [...TOPIC, ...EMPTY_TOPIC, ...TOPIC, ...EMPTY_TOPIC];

/** Counts the drawn texts that had a topic, or only an empty one. */
function topicReach() {
  const reached = { topic: 0, emptyOnly: 0 };
  return {
    count: (text: string) => {
      if (topicOf(text) !== null) reached.topic += 1;
      else if (topicApart(text)[0].length > 0) reached.emptyOnly += 1;
    },
    check: () => {
      expect(reached.topic).toBeGreaterThan(RUNS.numRuns / 10);
      expect(reached.emptyOnly).toBeGreaterThan(RUNS.numRuns / 20);
    },
  };
}

describe("todo marker", () => {
  it("setting the state changes nothing else", async () => {
    const reach = topicReach();
    await fc.assert(fc.property(
      texts([...NOT_DUE, ...DUE, ...ANY_TOPIC]), STATE, (t, state) => {
        const before = todoOf(t.text);
        expect(before).not.toBeNull();
        reach.count(t.text);
        const after = withTodoState(t.text, state);
        expect(todoOf(after)).toEqual({ state, due: before!.due });
        expect(topicApart(after)).toEqual(topicApart(t.text));
        expect(after.startsWith(`${t.quote}{{`)).toBe(true);
        expect(after.endsWith(`${t.options}}}${t.tail}`)).toBe(true);
      }), RUNS);
    reach.check();
  });

  it("setting or clearing the date changes only the date", async () => {
    const reach = topicReach();
    await fc.assert(fc.property(
      texts([...NOT_DUE, ...DUE, ...ANY_TOPIC]), fc.option(DAY), (t, due) => {
        const before = todoOf(t.text);
        expect(before).not.toBeNull();
        reach.count(t.text);
        const after = withDue(t.text, due);
        expect(todoOf(after)).toEqual({ state: before!.state, due });
        expect(topicOf(after)).toBe(topicOf(t.text));
        expect(topicApart(after)[0]).toEqual(topicApart(t.text)[0]);
        expect(after.startsWith(`${t.quote}{{`)).toBe(true);
        expect(after.endsWith(`}}${t.tail}`)).toBe(true);
      }), RUNS);
    reach.check();
  });

  it("setting then clearing a date gives the text back", async () => {
    const reach = topicReach();
    await fc.assert(fc.property(texts([...NOT_DUE, ...ANY_TOPIC]), DAY, (t, due) => {
      const marker = todoOf(t.text);
      expect(marker?.due).toBeNull();
      reach.count(t.text);
      // The one exception: DOING and WAITING are rewritten without inner
      // brackets.
      const bare = marker?.state === "DOING" || marker?.state === "WAITING";
      expect(withDue(withDue(t.text, due), null)).toBe(
        bare ? t.text.replace("[[", "").replace("]]", "") : t.text);
    }), RUNS);
    reach.check();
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

  // The pieces a block reference is made of, and what can stand between them.
  it("a cleaned topic holds no block reference", async () => {
    const pieces = fc.array(fc.constantFrom(
      "((abcdef01))", "((#abcdef01))", "(#(abcdef01))", "(", ")", "abcdef01",
      "#", " ", "|", "a"), { maxLength: 8 });
    const reached = { dropped: 0, onlyTagged: 0 };
    await fc.assert(fc.property(pieces, (chosen) => {
      const name = chosen.join("");
      const cleaned = topicValue(name) ?? "";
      expect(cleaned).not.toMatch(/\(\([a-zA-Z0-9_-]{6,32}\)\)/);
      expect(topicValue(cleaned) ?? "").toBe(cleaned);
      if (name.includes("((abcdef01))")) reached.dropped += 1;
      else if (name.replaceAll("#", "").includes("((abcdef01))")) {
        reached.onlyTagged += 1;
      }
    }), RUNS);
    expect(reached.dropped).toBeGreaterThan(RUNS.numRuns / 10);
    expect(reached.onlyTagged).toBeGreaterThan(RUNS.numRuns / 10);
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
