import { describe, expect, test } from "vitest";
// The server writes it (pkm.test_data.todo_topics_dump) from pkm.todo_topics.
import fixture from "../../../shared/fixtures/todo_topics.json";
import { canonicalTitleOf, uidOf } from "../test-mint";
import type { TodoEntry } from "./sections";
import { lineTopic, topicKey, topicsOf } from "./topics";

type FixtureEntry = (typeof fixture.lists)[number]["entries"][number];

function entryOf(e: FixtureEntry): TodoEntry {
  return {
    uid: uidOf(e.uid), text: e.text, created_at: null, updated_at: null,
    page_title: canonicalTitleOf(e.page_title),
    ...("section" in e && e.section
      && { section: { uid: uidOf(e.section.uid), text: e.section.text } }),
    ...("parent" in e && e.parent && { parent: uidOf(e.parent) }),
  };
}

test.each(fixture.lines)("the topic of the line $text is the server's",
  (c) => {
    expect(lineTopic(c.text)).toBe(c.topic);
  });

test.each(fixture.keys)("$name compares as it does on the server", (c) => {
  expect(topicKey(c.name)).toBe(c.key);
});

test.each(fixture.lists)("$rule, as on the server", (c) => {
  const entries = c.entries.map(entryOf);
  const topics = topicsOf(entries);
  expect(entries.map((e) => topics.get(e.uid))).toEqual(c.topics);
});

describe("topicsOf", () => {
  const todo = (tag: string, rest: Partial<TodoEntry> = {}): TodoEntry => ({
    uid: uidOf(tag), text: "{{TODO}} x", page_title: canonicalTitleOf("TODO"),
    created_at: null, updated_at: null, ...rest,
  });
  const line = (text: string) => ({ uid: uidOf("tuid-line"), text });

  test("a tag on a parent reaches its child, and the child's own wins", () => {
    const topics = topicsOf([
      todo("tuid-a", { text: "{{TODO | topic: Home}} x",
                       section: line("[[Work]]") }),
      todo("tuid-b", { section: line("[[Work]]"), parent: uidOf("tuid-a") }),
      todo("tuid-c", { text: "{{TODO | topic: Garden}} x",
                       parent: uidOf("tuid-a") }),
      todo("tuid-d", { section: line("work:") }),
      todo("tuid-e"),
    ]);
    expect([...topics.values()])
      .toEqual(["Home", "Home", "Garden", "work", null]);
  });

  test("a long chain is worked out without recursion", () => {
    const tag = (n: number) => `tuid-c${n}`;
    const chain = Array.from({ length: 5000 }, (_, n) => todo(tag(n),
      n === 0 ? { text: "{{TODO | topic: Home}} x" }
        : { parent: uidOf(tag(n - 1)) }));
    expect(new Set(topicsOf(chain.reverse()).values()))
      .toEqual(new Set(["Home"]));
  });
});
