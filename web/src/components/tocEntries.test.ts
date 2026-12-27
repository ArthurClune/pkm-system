import { describe, expect, test } from "vitest";
import { block, uidOf } from "../test-helpers";
import { firstTocUid, isTocMacro, tocEntries } from "./tocEntries";

describe("isTocMacro", () => {
  test("accepts both macro spellings, any case, with surrounding space", () => {
    expect(isTocMacro("{{toc}}")).toBe(true);
    expect(isTocMacro("{{[[toc]]}}")).toBe(true);
    expect(isTocMacro("  {{TOC}}  ")).toBe(true);
    expect(isTocMacro("{{[[TOC]]}}")).toBe(true);
  });

  test("rejects a macro that is only part of the block", () => {
    expect(isTocMacro("before {{toc}}")).toBe(false);
    expect(isTocMacro("{{toc}} after")).toBe(false);
    expect(isTocMacro("{{table}}")).toBe(false);
    expect(isTocMacro("")).toBe(false);
  });
});

describe("tocEntries heading text", () => {
  test("shows a page-ref heading as its title, not the bracketed source", () => {
    const entries = tocEntries([
      block("tuid-h", "[[Mathematics]]", { heading: 2 }),
    ], uidOf("tuid-self"));
    expect(entries.map((e) => e.text)).toEqual(["Mathematics"]);
  });

  test("lists a dated todo heading without its date or status", () => {
    const entries = tocEntries([
      block("tuid-h", "{{DOING | due: 2026-12-25}} Ship it", { heading: 2 }),
    ], uidOf("tuid-self"));
    expect(entries.map((e) => e.text)).toEqual(["Ship it"]);
  });

  test("strips refs inside a longer heading and keeps a hashtag's hash", () => {
    const entries = tocEntries([
      block("tuid-h", "Notes on [[AI in Research]] and #[[deep learning]] **today**",
            { heading: 1 }),
    ], uidOf("tuid-self"));
    expect(entries[0].text)
      .toBe("Notes on AI in Research and #deep learning today");
  });
});

describe("tocEntries", () => {
  test("is empty when the page has no headings", () => {
    expect(tocEntries([
      block("tuid-a", "plain", { children: [block("tuid-b", "also plain")] }),
    ], uidOf("tuid-self"))).toEqual([]);
  });

  test("lists headings in document order, children after their parent", () => {
    const entries = tocEntries([
      block("tuid-h1", "Intro", { heading: 1 }),
      block("tuid-h2", "Setup", {
        heading: 1,
        children: [block("tuid-h3", "Install", { heading: 2 })],
      }),
      block("tuid-h4", "Outro", { heading: 1 }),
    ], uidOf("tuid-self"));
    expect(entries.map((e) => e.text)).toEqual(["Intro", "Setup", "Outro"]);
    expect(entries[1].children.map((e) => e.text)).toEqual(["Install"]);
    expect(entries[1].children[0]).toMatchObject({ uid: "tuid-h3", level: 2 });
  });

  test("nests by nearest heading ancestor, not by heading level", () => {
    // An h3 buried under a plain block under an h1 still belongs to the h1.
    const entries = tocEntries([
      block("tuid-one", "One", {
        heading: 1,
        children: [
          block("tuid-plain", "notes", {
            children: [block("tuid-deep", "Deep", { heading: 3 })],
          }),
        ],
      }),
    ], uidOf("tuid-self"));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ uid: "tuid-one", level: 1 });
    expect(entries[0].children).toHaveLength(1);
    expect(entries[0].children[0]).toMatchObject({ uid: "tuid-deep", level: 3 });
    expect(entries[0].children[0].children).toEqual([]);
  });

  test("a heading with only plain ancestors is top level", () => {
    const entries = tocEntries([
      block("tuid-plain", "notes", {
        children: [block("tuid-h", "Buried", { heading: 2 })],
      }),
    ], uidOf("tuid-self"));
    expect(entries.map((e) => e.uid)).toEqual(["tuid-h"]);
    expect(entries[0].level).toBe(2);
  });

  test("skips the toc block itself but still lists its heading children", () => {
    const entries = tocEntries([
      block("tuid-toc", "{{toc}}", {
        heading: 1,
        children: [block("tuid-kid", "Child heading", { heading: 2 })],
      }),
    ], uidOf("tuid-toc"));
    expect(entries.map((e) => e.uid)).toEqual(["tuid-kid"]);
    expect(entries[0].children).toEqual([]);
  });

  test("lists headings inside collapsed subtrees", () => {
    const entries = tocEntries([
      block("tuid-one", "One", {
        heading: 1, collapsed: true,
        children: [block("tuid-two", "Two", { heading: 2 })],
      }),
    ], uidOf("tuid-self"));
    expect(entries[0].children.map((e) => e.uid)).toEqual(["tuid-two"]);
  });

  test.each([
    ["a code fence", "```\n/new  # wipe context window\n```"],
    ["nothing", ""],
    ["whitespace", "  "],
  ])("leaves out a heading that is only %s", (_what, text) => {
    const entries = tocEntries([
      block("tuid-one", "One", {
        heading: 2, children: [block("tuid-blank", text, { heading: 3 })],
      }),
    ], uidOf("tuid-self"));
    expect(entries.map((e) => e.uid)).toEqual(["tuid-one"]);
    expect(entries[0].children).toEqual([]);
  });

  test("lists headings under a left-out heading at its own place", () => {
    const entries = tocEntries([
      block("tuid-one", "One", {
        heading: 1,
        children: [
          block("tuid-blank", "", {
            heading: 2, children: [block("tuid-kid", "Kid", { heading: 3 })],
          }),
          block("tuid-next", "Next", { heading: 2 }),
        ],
      }),
    ], uidOf("tuid-self"));
    expect(entries.map((e) => e.uid)).toEqual(["tuid-one"]);
    expect(entries[0].children.map((e) => e.uid))
      .toEqual(["tuid-kid", "tuid-next"]);
  });
});

describe("firstTocUid", () => {
  test("is the first toc block in outline order, either spelling", () => {
    expect(firstTocUid([
      block("tuid-a", "x"), block("tuid-b", "{{toc}}"),
      block("tuid-c", "{{[[toc]]}}"),
    ])).toBe(uidOf("tuid-b"));
  });

  test("walks collapsed subtrees, depth first, before later siblings", () => {
    expect(firstTocUid([
      block("tuid-p", "parent", {
        collapsed: true, children: [block("tuid-n", "{{toc}}")] }),
      block("tuid-t", "{{toc}}"),
    ])).toBe(uidOf("tuid-n"));
  });

  test("is null when no block is only the macro", () => {
    expect(firstTocUid([block("tuid-a", "x")])).toBeNull();
    expect(firstTocUid([block("tuid-a", "see {{toc}}")])).toBeNull();
    expect(firstTocUid([])).toBeNull();
  });
});

describe("a quoted heading", () => {
  test("lists its words without the mark, and says it is a quote", () => {
    const entries = tocEntries([
      block("tuid-q", "> On [[Glaze]] and **heat**", { heading: 2 }),
      block("tuid-p", "Plain", { heading: 2 }),
      block("tuid-e", "> ", { heading: 2 }),
    ], uidOf("tuid-self"));
    expect(entries.map((e) => [e.text, e.quote]))
      .toEqual([["On Glaze and heat", true], ["Plain", false]]);
  });
});
