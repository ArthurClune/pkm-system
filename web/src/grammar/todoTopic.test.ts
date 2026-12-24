import { describe, expect, test } from "vitest";
// The server writes it (pkm.todo_parity_dump) from pkm.todo.
import fixture from "../../../shared/fixtures/todo_parity.json";
import { isoDateOf } from "../test-mint";
import { todoOf, withDue, withTodoState } from "./todo";
import { topicOf, topicValue, withTopic } from "./todoTopic";

test.each(fixture.cases)("reads and writes $text's topic as the server does",
  (c) => {
    expect(topicOf(c.text)).toBe(c.topic);
    expect(withTopic(c.text, "Work")).toBe(c.with_topic);
    expect(withTopic(c.text, null)).toBe(c.without_topic);
  });

test.each(fixture.topic_values)("cleans $name as the server does", (c) => {
  expect(topicValue(c.name)).toBe(c.value);
});

describe("withTopic", () => {
  test.each([
    ["{{TODO}} x", "Work", "{{TODO | topic: Work}} x"],
    ["{{TODO | due: 2026-12-25}} x", "Work",
     "{{TODO | due: 2026-12-25 | topic: Work}} x"],
    ["> {{[[TODO]] | topic: A | x: 1}} y", "B",
     "> {{[[TODO]] | topic: B | x: 1}} y"],
    ["{{TODO | topic: }} x", "Work", "{{TODO | topic: Work}} x"],
    ["{{TODO | topic: | topic: A}} x", "B", "{{TODO | topic: B}} x"],
    ["{{TODO | x |}} y", "W", "{{TODO | topic: W | x |}} y"],
    ["{{TODO}} x", "R&D [core] | ops", "{{TODO | topic: R&D core ops}} x"],
    ["plain", "W", "plain"],
  ])("sets a topic on %s", (text, topic, after) => {
    expect(withTopic(text, topic)).toBe(after);
  });

  test("clearing gives back the text from before", () => {
    const text = "> {{[[TODO]] | due: 2026-12-25}} x";
    expect(withTopic(withTopic(text, "W"), null)).toBe(text);
  });

  test("a topic with nothing after it is none, and clearing drops it", () => {
    const text = "{{TODO | topic: }} x";
    expect(topicOf(text)).toBeNull();
    expect(withTopic(text, null)).toBe("{{TODO}} x");
    expect(withTopic("{{TODO | topic: | topic: A}} x", null))
      .toBe("{{TODO}} x");
  });

  test("the other writes keep a topic", () => {
    const text = "{{TODO | topic: W}} x";
    expect(withDue(text, isoDateOf("2026-12-25")))
      .toBe("{{TODO | due: 2026-12-25 | topic: W}} x");
    expect(withTodoState(text, "DONE")).toBe("{{DONE | topic: W}} x");
    expect(todoOf(text)).toEqual({ state: "TODO", due: null });
    const empty = "{{TODO | topic: }} x";
    expect(withDue(empty, isoDateOf("2026-12-25")))
      .toBe("{{TODO | due: 2026-12-25 | topic: }} x");
    expect(withTodoState(empty, "DONE")).toBe("{{DONE | topic: }} x");
  });
});
