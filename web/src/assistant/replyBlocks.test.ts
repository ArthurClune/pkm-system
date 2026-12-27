import { describe, expect, test } from "vitest";
import { replyBlocks } from "./replyBlocks";

describe("replyBlocks", () => {
  test.each([
    ["prose alone is one block", "a\n\nb", ["a\n\nb"]],
    ["a quote ends where its marked lines do",
     "> a\n> b\n\nprose", ["> a\nb", "\nprose"]],
    ["prose straight after a quote is not in it", "> a\nprose", ["> a", "prose"]],
    ["a quote after prose", "prose\n\n> a", ["prose\n\n", "> a"]],
    ["two quotes with a blank line between", "> a\n\n> b", ["> a", "\n", "> b"]],
    ["a bare mark is a blank line of the quote",
     "> a\n>\n> b", ["> a\n\nb"]],
    ["a bare mark alone is text", "a\n>\nb", ["a\n>\nb"]],
    ["a mark in a code fence is code",
     "see\n```\n> x\n```\n> q", ["see\n```\n> x\n```\n", "> q"]],
    ["a fence inside a quote stays in it",
     "> ```\n> x\n> ```\nafter", ["> ```\nx\n```", "after"]],
    ["a mark in a formula is the formula's",
     "So:\n\n$$\nx + 1\n> 0\n$$\n\n> q",
     ["So:\n\n$$\nx + 1\n> 0\n$$\n\n", "> q"]],
    ["a reply that is only a formula", "$$\nx\n> 0\n$$", ["$$\nx\n> 0\n$$"]],
    ["a formula that opens and closes mid-line",
     "so $$x\n> 0$$ holds\n> q", ["so $$x\n> 0$$ holds\n", "> q"]],
    ["a formula inside a quote stays in it",
     "> $$\n> x\n> > 0\n> $$\n> b\nafter", ["> $$\nx\n> 0\n$$\nb", "after"]],
    ["a price is no formula", "costs $$\n> q\n\n> r",
     ["costs $$\n", "> q", "\n", "> r"]],
    ["a stray opener is no formula", "$$\n> q", ["$$\n", "> q"]],
    ["two prices in two paragraphs are no formula",
     "A ($$)\n> q\n\nB ($$)", ["A ($$)\n", "> q", "\nB ($$)"]],
    ["dollars in code open nothing",
     "`$$`\n> q\n`$$`", ["`$$`\n", "> q", "`$$`"]],
    ["dollars either side of a code fence are no formula",
     "$$\n> q\n```\nx\n```\n$$", ["$$\n", "> q", "```\nx\n```\n$$"]],
    ["a fence that never closed is text", "```\n> q", ["```\n", "> q"]],
    ["\\r\\n ends a line as \\n does",
     "> a\r\n>\r\n> b\r\n\r\nprose", ["> a\n\nb", "\nprose"]],
    ["no text, no block", "", []],
  ])("%s", (_name, text, blocks) => {
    expect(replyBlocks(text, false)).toEqual(blocks);
  });

  test.each([
    ["an open fence", "see\n```\n> x\n\n> y"],
    ["an open formula", "see\n$$\nx\n> 0"],
  ])("%s keeps its marked lines while the reply streams", (_name, text) => {
    expect(replyBlocks(text, true)).toEqual([text]);
  });

  test.each([
    ["a price", "costs $$\n\n> q", ["costs $$\n\n", "> q"]],
    ["a closed fence", "```\nx\n```\n> q", ["```\nx\n```\n", "> q"]],
    ["a closed formula", "$$\nx\n$$\n> q", ["$$\nx\n$$\n", "> q"]],
    ["a fence opened in a quote",
     "> ```\n> x\n\nprose\n> q", ["> ```\nx", "\nprose\n", "> q"]],
  ])("%s leaves a later quote a quote while the reply streams",
     (_name, text, blocks) => {
       expect(replyBlocks(text, true)).toEqual(blocks);
     });
});
