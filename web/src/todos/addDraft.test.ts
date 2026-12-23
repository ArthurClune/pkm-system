import { describe, expect, it } from "vitest";
import { isoDateOf as iso } from "../test-mint";
import { EMPTY_DRAFT, keepWords, readDraft, typeLine,
         type Draft } from "./addDraft";

const today = iso("2026-12-23"); // a Wednesday
const MONDAY = iso("2026-12-28");

const typed = (line: string): Draft => typeLine(EMPTY_DRAFT, line);
const kept = (line: string): Draft => keepWords(typed(line), today);
const read = (draft: Draft) => readDraft(draft, today);

describe("readDraft", () => {
  it("takes the date words off the text", () => {
    expect(read(typed("call the bank by fri"))).toEqual({
      text: "call the bank", due: "2026-12-25", shown: "2026-12-25",
      words: "by fri",
    });
  });

  it("leaves the date out, and shows today, with no date words", () => {
    expect(read(typed(" call the bank "))).toEqual({
      text: "call the bank", due: undefined, shown: today, words: null,
    });
  });

  it.each([[MONDAY], [null]])(
    "a picked day (%s) wins over date words, which stay in the text",
    (picked) => {
      expect(read({ ...typed("call the bank fri"), picked })).toEqual({
        text: "call the bank fri", due: picked, shown: picked, words: null,
      });
    });

  // The add itself leaves a line that is already a todo as it is.
  it.each([
    ["{{TODO}} milk", undefined, "{{TODO}} milk", null],
    ["{{TODO}} milk fri", undefined,
     "{{TODO | due: 2026-12-25}} milk", "2026-12-25"],
    ["{{WAITING | due: 2027-01-01}} milk", undefined,
     "{{WAITING | due: 2027-01-01}} milk", "2027-01-01"],
    ["{{TODO | due: 2027-01-01}} milk", null, "{{TODO}} milk", null],
  ])("a line that is already a todo: %j, picked %j", (line, picked, text,
                                                      shown) => {
    expect(read({ ...typed(line), picked })).toMatchObject({ text, shown });
  });
});

describe("keepWords", () => {
  const words = (draft: Draft) => read(draft).words;

  it("keeps the words as text, due today", () => {
    expect(read(kept("enjoy the sun"))).toEqual({
      text: "enjoy the sun", due: undefined, shown: today, words: null,
    });
  });

  it.each([
    ["a space", "enjoy the sun "],
    ["words after it", "enjoy the sun with Sam"],
    ["words before it", "really enjoy the sun"],
  ])("still text after %s", (_, line) => {
    expect(words(typeLine(kept("enjoy the sun"), line))).toBeNull();
  });

  it("still text when what followed is deleted again", () => {
    const longer = typeLine(kept("enjoy the sun"), "enjoy the sun with");
    expect(words(typeLine(longer, "enjoy the sun"))).toBeNull();
  });

  it.each([
    ["other date words", "enjoy the sun friday", "friday"],
    ["the same word typed again", "enjoy the sun sun", "sun"],
    ["a longer word", "enjoy the sunday", "sunday"],
  ])("reads a date again from %s", (_, line, expected) => {
    expect(words(typeLine(kept("enjoy the sun"), line))).toBe(expected);
  });

  it("is forgotten once the line is emptied", () => {
    const next = typeLine(typeLine(kept("enjoy the sun"), ""), "x sun");
    expect(words(next)).toBe("sun");
  });
});
