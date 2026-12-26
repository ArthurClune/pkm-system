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
    ["no text, no block", "", []],
  ])("%s", (_name, text, blocks) => {
    expect(replyBlocks(text)).toEqual(blocks);
  });
});
