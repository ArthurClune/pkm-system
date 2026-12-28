import { describe, expect, it } from "vitest";
import { carryEdit } from "./carryEdit";

const text = (from: string, to: string, live: string) =>
  carryEdit(from, to, live)?.text ?? null;

describe("carryEdit", () => {
  it("gives the edit's own text when nothing else changed", () => {
    expect(text("oat milk", "milk", "oat milk")).toBe("milk");
    expect(text("a  b\n", "\n", "a  b\n")).toBe("\n");
  });

  it("leaves a text that already reads as the edit would have it", () => {
    expect(text("oat milk", "milk", "milk")).toBe("milk");
  });

  it.each([
    ["a tick", "{{TODO}} oat milk", "{{TODO}} milk", "{{DONE}} oat milk",
     "{{DONE}} milk"],
    ["a bracketed tick", "{{[[TODO]]}} oat milk", "{{[[TODO]]}} milk",
     "{{[[DONE]]}} oat milk", "{{[[DONE]]}} milk"],
    ["a date added", "{{TODO}} oat milk", "{{TODO}} milk",
     "{{TODO | due: 2026-12-28}} oat milk", "{{TODO | due: 2026-12-28}} milk"],
    ["words added after", "oat milk", "milk", "oat milk and tea",
     "milk and tea"],
    ["words added before", "oat milk", "milk", "buy oat milk", "buy milk"],
    ["changes on both sides", "buy oat milk today", "buy milk today",
     "get oat milk now", "get milk now"],
    ["the next word deleted", "a b c", "a c", "a b", "a"],
    ["the word before deleted", "a b c", "a b", "b c", "b"],
    ["words put back at the end of a text whose start changed", "left",
     "left right", "LEFT", "LEFT right"],
  ])("keeps %s", (_, from, to, live, want) => {
    expect(text(from, to, live)).toBe(want);
  });

  it("has nothing to do for a part that is already as it would have it", () => {
    expect(text("oat milk", "milk", "milk now")).toBe("milk now");
    expect(text("milk", "oat milk", "oat milk now")).toBe("oat milk now");
    expect(text("a X c Z", "a Y c W", "a Y d Z")).toBe("a Y d W");
  });

  it("puts words in beside others where the order is plain", () => {
    expect(text("milk", "oat milk", "milk now")).toBe("oat milk now");
    expect(text("buy milk", "buy oat milk", "please buy milk now"))
      .toBe("please buy oat milk now");
  });

  it.each([
    ["a space went that a later word needs",
     "buy milk ", "buy mil", "buy milk today"],
    ["a space is to go that another word was put after",
     "[[Milk]] ", "[[Milk]]", "[[Milk]] today"],
    ["a comma went that a later word was put after",
     "[[Milk]], ", "[[Milk]]", "[[Milk]], tea"],
  ])("gives nothing where %s", (_, from, to, live) => {
    expect(text(from, to, live)).toBeNull();
  });

  it("puts a word back beside one that it was beside, when the other is not "
    + "where it was", () => {
    expect(text("one three", "one two three", "x three one"))
      .toBe("x two three one");
  });

  it("does not take a word for gone that is there in another place", () => {
    expect(text("one two new", "one two", "new two")).toBeNull();
    expect(text("one two new", "one two", "two")).toBe("two");
  });

  it("keeps what was put right after a word with it", () => {
    expect(text("[[Milk]]", "[[Oat milk]]", "[[Milk]], tea"))
      .toBe("[[Oat milk]], tea");
  });

  it("takes a link in a link as one word", () => {
    expect(text("[[project [[x]] plan]]", "[[work [[x]] plan]]",
                "[[project [[x]] idea]]")).toBeNull();
  });

  it("takes back two parts of one edit", () => {
    expect(text("one X three Y five", "one two three four five",
                "one X THREE Y five")).toBe("one two THREE four five");
  });

  it.each([
    ["the same word", "buy oat milk", "buy milk", "buy goat milk"],
    ["part of the same word", "cut", "cat", "but"],
    ["a word typed where words are to come back", "a c", "a b c", "a x c"],
    ["the same date", "due: 2026-12-28", "due: 2026-12-27",
     "due: 2026-11-28"],
    ["another word of the same link", "[[new name]]", "[[old name]]",
     "[[new title]]"],
    ["all of it", "oat milk", "milk", "tea"],
    ["another part of a sentence without spaces", "\u660e\u65e5\u725b\u4e73\u3092\u8cb7\u3046",
     "\u725b\u4e73\u3092\u8cb7\u3046", "\u660e\u65e5\u725b\u4e73\u3092\u98f2\u3080"],
    // "the" may be the old one, now first, or a new one in place of "a".
    ["what may be the word, which is there twice", "a the c", "a this c",
     "the that c"],
    ["which of two equal words both took out", "a b b d", "c b d", "c b d a"],
    ["what tells which of two places a word goes to", "b c ", "b b c ",
     "a a"],
  ])("gives nothing when something else changed %s", (_, from, to, live) => {
    expect(text(from, to, live)).toBeNull();
  });

  it("keeps a caret by the words it was at", () => {
    const back = carryEdit("{{TODO}} oat milk", "{{TODO}} milk",
                           "{{TODO | due: 2026-12-28}} oat milk now")!;
    expect(back.text).toBe("{{TODO | due: 2026-12-28}} milk now");
    const at = (offset: number) =>
      `${back.text.slice(0, back.at(offset))}|`;
    expect(at("{{TODO}} ".length)).toBe("{{TODO | due: 2026-12-28}} |");
    expect(at("{{TODO}} mi".length)).toBe("{{TODO | due: 2026-12-28}} mi|");
    expect(at("{{TODO}} milk".length))
      .toBe("{{TODO | due: 2026-12-28}} milk|");
    expect(back.at(0)).toBe(0);
  });

  it("keeps a caret after a part that both changed alike", () => {
    const back = carryEdit("a X c Z", "a Yes c W", "a Yes dd Z")!;
    expect(back.text).toBe("a Yes dd W");
    expect(back.text.slice(0, back.at("a Yes c W".length))).toBe(back.text);
    expect(back.at("a Yes".length)).toBe("a Yes".length);
  });

  it("keeps every caret when nothing else changed", () => {
    const back = carryEdit("oat milk", "milk", "oat milk")!;
    expect([0, 2, 4].map(back.at)).toEqual([0, 2, 4]);
  });

  it("takes a very long rewritten text for one change", () => {
    const words = (w: string) => Array.from({ length: 30_000 },
      (_, i) => `${w}${i}`).join(" ");
    const [from, to] = [`x ${words("a")}`, `x ${words("b")}`];
    const started = performance.now();
    expect(text(from, to, `y ${words("a")}`)).toBe(`y ${words("b")}`);
    expect(text(from, to, `x ${words("a")}!`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
