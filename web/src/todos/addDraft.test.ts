import { describe, expect, it } from "vitest";
import { isoDateOf as iso } from "../test-mint";
import { EMPTY_DRAFT, keepWords, readDraft, typeLine,
         type Draft } from "./addDraft";

const today = iso("2026-12-23"); // a Wednesday
const MONDAY = iso("2026-12-28");

const typed = (line: string): Draft =>
  typeLine(EMPTY_DRAFT, line, line.length);
const kept = (line: string): Draft => keepWords(typed(line), today);
const read = (draft: Draft) => readDraft(draft, today);

describe("readDraft", () => {
  it("takes the date words off the text", () => {
    expect(read(typed("call the bank by fri"))).toEqual({
      text: "call the bank", due: "2026-12-25", shown: "2026-12-25",
      words: "by fri", chipWords: "by fri",
    });
  });

  it("names no words on the chip when only a date was taken", () => {
    expect(read(typed("turn the heating on tomorrow"))).toEqual({
      text: "turn the heating on", due: "2026-12-24", shown: "2026-12-24",
      words: "tomorrow", chipWords: null,
    });
  });

  it("leaves the date out, and shows today, with no date words", () => {
    expect(read(typed(" call the bank "))).toEqual({
      text: "call the bank", due: undefined, shown: today, words: null,
      chipWords: null,
    });
  });

  it.each([[MONDAY], [null]])(
    "a picked day (%s) wins over date words, which stay in the text",
    (picked) => {
      expect(read({ ...typed("call the bank fri"), picked })).toEqual({
        text: "call the bank fri", due: picked, shown: picked, words: null,
        chipWords: null,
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
  const SUN = "enjoy the sun";

  it("keeps the words as text, due today", () => {
    expect(read(kept(SUN))).toEqual({
      text: SUN, due: undefined, shown: today, words: null,
      chipWords: null,
    });
  });

  it.each([
    ["a space", "enjoy the sun ", 14],
    ["words after it", "enjoy the sun with Sam", 22],
    ["words before it", "really enjoy the sun", 7],
    ["the words before it replaced", "enjoy some sun", 10],
  ])("still text after %s", (_, line, caret) => {
    expect(words(typeLine(kept(SUN), line, caret))).toBeNull();
  });

  it("still text when what followed is deleted again", () => {
    const longer = typeLine(kept(SUN), "enjoy the sunny", 15);
    expect(words(typeLine(longer, SUN, 13))).toBeNull();
  });

  it("still text after other words were kept too", () => {
    const both = keepWords(typeLine(kept(SUN), "enjoy the sun fri", 17), today);
    expect(words(both)).toBeNull();
    expect(words(typeLine(both, SUN, 13))).toBeNull();
  });

  it.each([
    ["other date words", "enjoy the sun friday", 20, "friday"],
    ["the same word typed again", "enjoy the sun sun", 17, "sun"],
    ["a longer word", "enjoy the sunday", 16, "sunday"],
    // As a paste over the whole line does.
    ["another line that ends in the word", "call mum sun", 12, "sun"],
  ])("reads a date again from %s", (_, line, caret, expected) => {
    expect(words(typeLine(kept(SUN), line, caret))).toBe(expected);
  });

  it("reads a date again from the word deleted and typed again", () => {
    const less = typeLine(kept(SUN), "enjoy the su", 12);
    expect(words(typeLine(less, SUN, 13))).toBe("sun");
  });

  it("is forgotten once the line is emptied", () => {
    const next = typeLine(typeLine(kept("x sun"), "", 0), "x sun", 5);
    expect(words(next)).toBe("sun");
  });
});
