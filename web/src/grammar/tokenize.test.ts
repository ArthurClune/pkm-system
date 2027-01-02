import { describe, expect, it } from "vitest";
import { MAX_BLOCK_TEXT_CHARS } from "./textLimits";
import { editsAsCode, splitQuote, TOKENIZE_CACHE_LIMIT, tokenizeBlock, tokenizeValue } from "./tokenize";

describe("tokenizeBlock", () => {
  it("parses page refs, tags and block refs around plain text", () => {
    expect(tokenizeBlock("read [[Machine Learning]] #AI ((abc123XYZ))")).toEqual([
      { kind: "text", text: "read " },
      { kind: "page-ref", title: "Machine Learning", tag: false },
      { kind: "text", text: " " },
      { kind: "page-ref", title: "AI", tag: true },
      { kind: "text", text: " " },
      { kind: "block-ref", uid: "abc123XYZ" },
    ]);
  });

  it("renders a link holding a backtick as text, its code span as code", () => {
    expect(tokenizeBlock("[[the `foo` function]]")).toEqual([
      { kind: "text", text: "[[the " },
      { kind: "inline-code", code: "foo" },
      { kind: "text", text: " function]]" },
    ]);
    expect(tokenizeBlock("see [[a`b]] and [[ok]]")).toEqual([
      { kind: "text", text: "see [[a`b]] and " },
      { kind: "page-ref", title: "ok", tag: false },
    ]);
  });

  it("keeps the full outer title for nested page refs", () => {
    expect(tokenizeBlock("see [[AI [[GPT-3]] notes]]")).toEqual([
      { kind: "text", text: "see " },
      { kind: "page-ref", title: "AI [[GPT-3]] notes", tag: false },
    ]);
  });

  it("parses #[[long tags]] and requires whitespace/( before #", () => {
    expect(tokenizeBlock("#[[Generative Models]]")).toEqual([
      { kind: "page-ref", title: "Generative Models", tag: true },
    ]);
    expect(tokenizeBlock("https://example.com/#anchor")).toEqual([
      { kind: "link", text: "https://example.com/#anchor", href: "https://example.com/#anchor" },
    ]);
  });

  it("autolinks bare http(s) URLs at word boundaries", () => {
    const url = "https://bsky.app/profile/cpaxton.bsky.social/post/3mp4jonwrfk2h";
    expect(tokenizeBlock(url)).toEqual([
      { kind: "link", text: url, href: url },
    ]);
    expect(tokenizeBlock(`see ${url} today`)).toEqual([
      { kind: "text", text: "see " },
      { kind: "link", text: url, href: url },
      { kind: "text", text: " today" },
    ]);
    expect(tokenizeBlock("plain http://x.org here")).toEqual([
      { kind: "text", text: "plain " },
      { kind: "link", text: "http://x.org", href: "http://x.org" },
      { kind: "text", text: " here" },
    ]);
  });

  it("excludes trailing punctuation and wrappers from autolinked URLs", () => {
    expect(tokenizeBlock("read https://example.com/page.")).toEqual([
      { kind: "text", text: "read " },
      { kind: "link", text: "https://example.com/page", href: "https://example.com/page" },
      { kind: "text", text: "." },
    ]);
    expect(tokenizeBlock("(https://example.com/x)")).toEqual([
      { kind: "text", text: "(" },
      { kind: "link", text: "https://example.com/x", href: "https://example.com/x" },
      { kind: "text", text: ")" },
    ]);
  });

  it("does not autolink mid-word, scheme-only, or inside code/links", () => {
    expect(tokenizeBlock("foohttps://example.com")).toEqual([
      { kind: "text", text: "foohttps://example.com" },
    ]);
    expect(tokenizeBlock("empty https:// scheme")).toEqual([
      { kind: "text", text: "empty https:// scheme" },
    ]);
    expect(tokenizeBlock("run `https://example.com` now")).toEqual([
      { kind: "text", text: "run " },
      { kind: "inline-code", code: "https://example.com" },
      { kind: "text", text: " now" },
    ]);
    expect(tokenizeBlock("[paper](https://x.org/a.pdf)")).toEqual([
      { kind: "link", text: "paper", href: "https://x.org/a.pdf" },
    ]);
  });

  it("parses an attribute only at the start of the block", () => {
    expect(tokenizeBlock("Tags:: #AI")).toEqual([
      { kind: "attribute", name: "Tags" },
      { kind: "text", text: " " },
      { kind: "page-ref", title: "AI", tag: true },
    ]);
    // brackets in the prefix disqualify it, matching the Python char class
    expect(tokenizeBlock("a [[B]] c:: d")).toEqual([
      { kind: "text", text: "a " },
      { kind: "page-ref", title: "B", tag: false },
      { kind: "text", text: " c:: d" },
    ]);
  });

  it("does not scan inside inline code", () => {
    expect(tokenizeBlock("run `[[not a ref]]` now")).toEqual([
      { kind: "text", text: "run " },
      { kind: "inline-code", code: "[[not a ref]]" },
      { kind: "text", text: " now" },
    ]);
  });

  it("parses code fences with an optional language tag", () => {
    expect(tokenizeBlock("```python\nx = 1\n```")).toEqual([
      { kind: "code-block", lang: "python", code: "x = 1" },
    ]);
    expect(tokenizeBlock("```\nplain\n```")).toEqual([
      { kind: "code-block", lang: null, code: "plain" },
    ]);
  });

  it("parses emphasis with nested inline constructs", () => {
    expect(tokenizeBlock("**very [[Deep]]** __it__ ~~st~~ ^^hl^^")).toEqual([
      { kind: "bold", children: [
        { kind: "text", text: "very " },
        { kind: "page-ref", title: "Deep", tag: false },
      ] },
      { kind: "text", text: " " },
      { kind: "italic", children: [{ kind: "text", text: "it" }] },
      { kind: "text", text: " " },
      { kind: "strike", children: [{ kind: "text", text: "st" }] },
      { kind: "text", text: " " },
      { kind: "highlight", children: [{ kind: "text", text: "hl" }] },
    ]);
  });

  it("parses images and markdown links", () => {
    expect(tokenizeBlock("![shot](/assets/ab12/pic.png) [paper](https://x.org/a.pdf)")).toEqual([
      { kind: "image", alt: "shot", src: "/assets/ab12/pic.png" },
      { kind: "text", text: " " },
      { kind: "link", text: "paper", href: "https://x.org/a.pdf" },
    ]);
  });

  it("keeps a balanced paren in an uploaded filename inside the link destination", () => {
    const href =
      "/assets/be57c0b41cdc99c9ee257037ab4caa043bef7ed6926b6aac2f7233f388f0c3e9/" +
      "AI for Research Day 2026 - Programme (Public) - Schedule.pdf";
    const text = `[AI for Research Day 2026 - Programme (Public) - Schedule.pdf](${href})`;
    expect(tokenizeBlock(text)).toEqual([
      {
        kind: "link",
        text: "AI for Research Day 2026 - Programme (Public) - Schedule.pdf",
        href,
      },
    ]);
  });

  it("parses TODO/DONE prefixes as read-only checkboxes", () => {
    expect(tokenizeBlock("{{[[TODO]]}} buy milk")).toEqual([
      { kind: "todo", done: false },
      { kind: "text", text: "buy milk" },
    ]);
    expect(tokenizeBlock("{{[[DONE]]}} shipped")).toEqual([
      { kind: "todo", done: true },
      { kind: "text", text: "shipped" },
    ]);
    expect(tokenizeBlock("{{TODO}} short form")).toEqual([
      { kind: "todo", done: false },
      { kind: "text", text: "short form" },
    ]);
  });

  it.each([
    "[docs](https://example.com)",
    "```sh\nls\n```",
    "{{query: {and: [[a]]}}}",
  ])("puts a dated todo's meta last, after %j", (tail) => {
    const plain = tokenizeBlock(`{{TODO}} see ${tail}`);
    expect(tokenizeBlock(`{{TODO | due: 2026-12-25}} see ${tail}`)
      .map((s) => s.kind)).toEqual([...plain.map((s) => s.kind), "todo-meta"]);
  });

  it.each([
    ["{{TODO | due: 2026-12-25}} x", false, "TODO", "2026-12-25"],
    ["{{DONE | due: 2026-12-25}} x", true, "DONE", "2026-12-25"],
    ["{{DOING}} x", false, "DOING", null],
    ["{{WAITING | due: 2026-02-30}} x", false, "WAITING", null],
  ])("gives %j a meta segment", (text, done, state, due) => {
    expect(tokenizeBlock(text)).toEqual([
      { kind: "todo", done },
      { kind: "text", text: "x" },
      { kind: "todo-meta", state, due },
    ]);
  });

  it.each(["{{TODO}} x", "{{DONE}} x", "{{TODO | due: 2026-02-30}} x"])(
    "adds no meta to the undated %j", (text) => {
      expect(tokenizeBlock(text).map((s) => s.kind))
        .toEqual(["todo", "text"]);
    });

  it("grabs query expressions with a balanced-brace scan", () => {
    expect(tokenizeBlock("{{[[query]]: {and: [[Paper]] [[Link]]}}}")).toEqual([
      { kind: "query", expr: "{and: [[Paper]] [[Link]]}", options: {},
        span: [0, 40], source: "{{[[query]]: {and: [[Paper]] [[Link]]}}}" },
    ]);
    expect(tokenizeBlock("{{query: {and: [[A]] {or: [[B]] [[C]]}}}}")).toEqual([
      { kind: "query", expr: "{and: [[A]] {or: [[B]] [[C]]}}", options: {},
        span: [0, 41], source: "{{query: {and: [[A]] {or: [[B]] [[C]]}}}}" },
    ]);
    expect(tokenizeBlock("before {{[[query]]: {and: [[A]]}}} after")).toEqual([
      { kind: "text", text: "before " },
      { kind: "query", expr: "{and: [[A]]}", options: {}, span: [7, 34],
        source: "{{[[query]]: {and: [[A]]}}}" },
      { kind: "text", text: " after" },
    ]);
  });

  it("splits a query's options off its expression", () => {
    const text = "{{query: {and: [[A]]} | sort: X asc}}";
    expect(tokenizeBlock(text)).toStrictEqual([
      { kind: "query", expr: "{and: [[A]]}",
        options: { sort: { col: "X", dir: "asc" } }, span: [0, text.length],
        source: text },
    ]);
  });

  it("keeps a ` | ` inside a ref in the expression", () => {
    const text = "{{[[query]]: {and: [[A | B]]} | view: cards}} x";
    expect(tokenizeBlock(text)[0]).toStrictEqual(
      { kind: "query", expr: "{and: [[A | B]]}", options: { view: "cards" },
        span: [0, text.length - 2], source: text.slice(0, -2) });
  });

  it("preserves newlines as line breaks outside code fences", () => {
    expect(tokenizeBlock("line one\nline two")).toEqual([
      { kind: "text", text: "line one" },
      { kind: "linebreak" },
      { kind: "text", text: "line two" },
    ]);
  });

  it("keeps an unclosed outer [[ as text while the balanced inner ref links", () => {
    expect(tokenizeBlock("see [[a [[b]] c")).toEqual([
      { kind: "text", text: "see [[a " },
      { kind: "page-ref", title: "b", tag: false },
      { kind: "text", text: " c" },
    ]);
  });

  it("parses Unicode hashtags like the server grammar", () => {
    expect(tokenizeBlock("see #héllo now")).toEqual([
      { kind: "text", text: "see " },
      { kind: "page-ref", title: "héllo", tag: true },
      { kind: "text", text: " now" },
    ]);
  });

  it("renders embed prefixes as plain text with a live block ref", () => {
    expect(tokenizeBlock("{{embed: ((abcdef123))}}")).toEqual([
      { kind: "text", text: "{{embed: " },
      { kind: "block-ref", uid: "abcdef123" },
      { kind: "text", text: "}}" },
    ]);
  });

  it("treats blanked code as a tag boundary, matching refs.py", () => {
    // Canonical scanner rule: code is blanked before hashtag recognition,
    // so a # immediately after inline code starts a tag.
    expect(tokenizeBlock("`x`#tag")).toEqual([
      { kind: "inline-code", code: "x" },
      { kind: "page-ref", title: "tag", tag: true },
    ]);
  });

  it("grabs {{[[pdf]]: url}} embed macros in both spellings", () => {
    const href = `/assets/${"ab".repeat(32)}/JLnhu4GhbD-SITS%20Readiness%20Assessment.pdf`;
    expect(tokenizeBlock(`{{[[pdf]]: ${href}}}`)).toEqual([
      { kind: "pdf-embed", href },
    ]);
    expect(tokenizeBlock(`{{pdf: ${href}}}`)).toEqual([
      { kind: "pdf-embed", href },
    ]);
  });

  it("keeps text around a pdf macro as inline chunks", () => {
    expect(tokenizeBlock("see {{[[pdf]]: /assets/x/a.pdf}} end")).toEqual([
      { kind: "text", text: "see " },
      { kind: "pdf-embed", href: "/assets/x/a.pdf" },
      { kind: "text", text: " end" },
    ]);
  });

  it("trims whitespace around the macro href and keeps an empty body inert", () => {
    expect(tokenizeBlock("{{[[pdf]]:   /assets/x/a.pdf  }}")).toEqual([
      { kind: "pdf-embed", href: "/assets/x/a.pdf" },
    ]);
    // empty body still tokenizes; the renderer's href guards make it inert
    expect(tokenizeBlock("{{[[pdf]]: }}")).toEqual([
      { kind: "pdf-embed", href: "" },
    ]);
  });

  it("does not treat unterminated or colon-less pdf macros as embeds", () => {
    expect(tokenizeBlock("{{[[pdf]]: /assets/x/a.pdf")
      .some((s) => s.kind === "pdf-embed")).toBe(false);
    expect(tokenizeBlock("{{[[pdf]]}}")
      .some((s) => s.kind === "pdf-embed")).toBe(false);
  });

  it("renders $$...$$ mid-text as inline math", () => {
    expect(tokenizeBlock("some text $$x^2$$ more text")).toEqual([
      { kind: "text", text: "some text " },
      { kind: "math", tex: "x^2", display: false },
      { kind: "text", text: " more text" },
    ]);
  });

  it("renders a whole-block $$...$$ as display math, tolerating surrounding whitespace", () => {
    expect(tokenizeBlock("$$\\sum_{i=1}^n i$$")).toEqual([
      { kind: "math", tex: "\\sum_{i=1}^n i", display: true },
    ]);
    expect(tokenizeBlock("  $$e^{i\\pi} = -1$$ \n")).toEqual([
      { kind: "math", tex: "e^{i\\pi} = -1", display: true },
    ]);
  });

  it("renders two $$...$$ in one block as two inline maths, not one display", () => {
    expect(tokenizeBlock("$$a$$ and $$b$$")).toEqual([
      { kind: "math", tex: "a", display: false },
      { kind: "text", text: " and " },
      { kind: "math", tex: "b", display: false },
    ]);
  });

  it("keeps unclosed $$ and empty/whitespace-only $$$$ as plain text", () => {
    expect(tokenizeBlock("cost is $$5 total")).toEqual([
      { kind: "text", text: "cost is $$5 total" },
    ]);
    expect(tokenizeBlock("$$$$")).toEqual([{ kind: "text", text: "$$$$" }]);
    expect(tokenizeBlock("a $$  $$ b")).toEqual([{ kind: "text", text: "a $$  $$ b" }]);
  });

  it("autolinks bare /assets/<sha256>/<filename> URLs as asset-link segments", () => {
    const sha = "492d80a8b6a72a7c4615c69a9a7def6fac0e019d452f9c88bb61ca8a671dbfd7";
    const url = `/assets/${sha}/IMG_0868.jpeg`;
    expect(tokenizeBlock(url)).toEqual([
      { kind: "asset-link", url, sha, filename: "IMG_0868.jpeg" },
    ]);
    expect(tokenizeBlock(`here it is ${url} nice`)).toEqual([
      { kind: "text", text: "here it is " },
      { kind: "asset-link", url, sha, filename: "IMG_0868.jpeg" },
      { kind: "text", text: " nice" },
    ]);
  });

  it("excludes trailing punctuation and wrappers from autolinked asset URLs", () => {
    const sha = "ab".repeat(32);
    const url = `/assets/${sha}/pic.jpeg`;
    expect(tokenizeBlock(`see ${url}.`)).toEqual([
      { kind: "text", text: "see " },
      { kind: "asset-link", url, sha, filename: "pic.jpeg" },
      { kind: "text", text: "." },
    ]);
    expect(tokenizeBlock(`(${url})`)).toEqual([
      { kind: "text", text: "(" },
      { kind: "asset-link", url, sha, filename: "pic.jpeg" },
      { kind: "text", text: ")" },
    ]);
  });

  it("treats an external URL that merely contains /assets/ as a plain link, not an asset-link", () => {
    const url = "https://www.ofcom.org.uk/__data/assets/pdf_file/0022/12345/report.pdf";
    expect(tokenizeBlock(`see ${url} for the data`)).toEqual([
      { kind: "text", text: "see " },
      { kind: "link", text: url, href: url },
      { kind: "text", text: " for the data" },
    ]);
  });

  it("does not autolink mid-word, short hashes, or asset URLs already inside markdown links/images", () => {
    const sha = "cd".repeat(32);
    expect(tokenizeBlock(`x/assets/${sha}/pic.jpeg`)).toEqual([
      { kind: "text", text: `x/assets/${sha}/pic.jpeg` },
    ]);
    // not a 64-char hex sha: stays plain text
    expect(tokenizeBlock("see /assets/short/pic.png here")).toEqual([
      { kind: "text", text: "see /assets/short/pic.png here" },
    ]);
    expect(tokenizeBlock(`![shot](/assets/${sha}/pic.jpeg)`)).toEqual([
      { kind: "image", alt: "shot", src: `/assets/${sha}/pic.jpeg` },
    ]);
    expect(tokenizeBlock(`[label](/assets/${sha}/pic.jpeg)`)).toEqual([
      { kind: "link", text: "label", href: `/assets/${sha}/pic.jpeg` },
    ]);
    expect(tokenizeBlock(`run \`/assets/${sha}/pic.jpeg\` now`)).toEqual([
      { kind: "text", text: "run " },
      { kind: "inline-code", code: `/assets/${sha}/pic.jpeg` },
      { kind: "text", text: " now" },
    ]);
  });

  it("code wins over math: $$ inside inline code and fences stays literal", () => {
    expect(tokenizeBlock("`$$x$$`")).toEqual([
      { kind: "inline-code", code: "$$x$$" },
    ]);
    expect(tokenizeBlock("```\n$$x$$\n```")).toEqual([
      { kind: "code-block", lang: null, code: "$$x$$" },
    ]);
  });

  it("does not close math with a $$ inside a later inline code span", () => {
    expect(tokenizeBlock("cost is $$5 and pid via `echo $$`")).toEqual([
      { kind: "text", text: "cost is $$5 and pid via " },
      { kind: "inline-code", code: "echo $$" },
    ]);
  });

  // PageLink renders this title AND uses it for the href, so a
  // multi-line link must render as a link to the one-line page rather than
  // to a title the API cannot address.
  it("normalizes a multi-line page-ref title", () => {
    expect(tokenizeBlock("see [[Levels of AGI:\nthe Path]] now")).toEqual([
      { kind: "text", text: "see " },
      { kind: "page-ref", title: "Levels of AGI: the Path", tag: false },
      { kind: "text", text: " now" },
    ]);
    expect(tokenizeBlock("#[[Generative\nModels]]")).toEqual([
      { kind: "page-ref", title: "Generative Models", tag: true },
    ]);
  });

  it("folds a run of plain spaces in a title to one", () => {
    expect(tokenizeBlock("[[Two  Spaces]]")).toEqual([
      { kind: "page-ref", title: "Two Spaces", tag: false },
    ]);
  });

  it("math interior is verbatim TeX: no emphasis or refs parsed inside", () => {
    expect(tokenizeBlock("see $$a **b** c$$")).toEqual([
      { kind: "text", text: "see " },
      { kind: "math", tex: "a **b** c", display: false },
    ]);
    expect(tokenizeBlock("$$[[Page]]$$")).toEqual([
      { kind: "math", tex: "[[Page]]", display: true },
    ]);
  });
});

describe("tokenizeBlock caching", () => {
  it("a cache hit is deep-equal to a fresh tokenize of the same text", () => {
    const text = "cache me [[Machine Learning]] #AI ((abc123XYZ))";
    const first = tokenizeBlock(text);
    const second = tokenizeBlock(text);
    expect(second).toEqual(first);
    // Same array instance on a hit -- callers only ever read segments (they
    // pass them straight into <InlineSegments> as a prop), so sharing the
    // cached array is safe and proves the second call skipped re-parsing.
    expect(second).toBe(first);
  });

  it("does not confuse distinct texts sharing a cache (no key collisions)", () => {
    const a = tokenizeBlock("distinct text A with #tag");
    const b = tokenizeBlock("distinct text B with [[Page]]");
    expect(a).not.toEqual(b);
    expect(tokenizeBlock("distinct text A with #tag")).toBe(a);
    expect(tokenizeBlock("distinct text B with [[Page]]")).toBe(b);
  });

  it("bounds the cache: exceeding the limit clears old entries", () => {
    const first = "bound-test-entry-0";
    const firstResult = tokenizeBlock(first);
    // Fill the cache past its limit with distinct texts -- this triggers the
    // whole-map clear once TOKENIZE_CACHE_LIMIT is exceeded.
    for (let i = 1; i <= TOKENIZE_CACHE_LIMIT; i++) {
      tokenizeBlock(`bound-test-entry-${i}`);
    }
    // The clear evicted the original entry, so it's recomputed now: a new
    // array instance, but still the same (observably identical) content.
    const afterBound = tokenizeBlock(first);
    expect(afterBound).not.toBe(firstResult);
    expect(afterBound).toEqual(firstResult);
  });
});

describe("tokenizeBlock past the link nesting limit", () => {
  const nest = (n: number) => "[[a//".repeat(n) + "[[Deep]]" + "]]".repeat(n);

  it("never recurses on a legacy block nested thousands deep", () => {
    const segs = tokenizeBlock(nest(6000));
    expect(segs.some((s) => s.kind === "page-ref")).toBe(false);
  });

  it("still yields the inner page-ref of a 32-deep nest", () => {
    const segs = tokenizeBlock(nest(31));
    expect(segs.some((s) => s.kind === "page-ref")).toBe(true);
  });
});

// Texts every write path accepts that make one token, segment or line break
// per few characters. None may throw: a spread of this many tokens as call
// arguments overflows the stack. The legacy nest, which also threw, is in
// the lone-[ cases below.
const CAP_TEXTS: [string, string, number][] = [
  ["#a ×150,000", "#a ".repeat(150_000), 150_000],
  ["[[x]] ×100,000", "[[x]] ".repeat(100_000), 100_000],
  ["`x` ×333,333", "`x`".repeat(333_333), 333_333],
  ["a\\n ×500,000", "a\n".repeat(500_000), 500_000],
];

describe("tokenizeBlock at the block length cap", () => {
  it.each(CAP_TEXTS)("renders %s without throwing", (_name, text, count) => {
    const segs = tokenizeBlock(text);
    const kinds = segs.filter((s) => s.kind !== "text").length;
    expect(kinds).toBe(count);
  }, 30_000);
});

describe("tokenizeBlock on a long line of lone [", () => {
  // Every `[` that does not open `[[` is probed as a markdown link, the
  // second `[` of each `[[` in a nest too. A generous bound: the per-[ walk
  // to the end of the line took 17.8 s on 200,000 characters, and minutes
  // on the 1,000,000-character legacy nest, a block no write may store any
  // more whose stored row must still render, its brackets as text.
  it.each([
    ["[a ×100,000", "[a".repeat(100_000)],
    ["[a ×500,000", "[a".repeat(500_000)],
    ["[a]( ×250,000", "[a](".repeat(250_000)],
    ["a legacy nest", "[[a//".repeat(142_857) + "]]".repeat(142_857)],
  ])("renders %s as text in linear time", (_name, text) => {
    const started = performance.now();
    expect(tokenizeBlock(text)).toEqual([{ kind: "text", text }]);
    expect(performance.now() - started).toBeLessThan(3000);
  }, 30_000);
});

describe("tokenizeBlock on long runs of math and macro openers", () => {
  // Each `$$` used to list every token of the block to find the code spans
  // it may not close in, and each `{{query:` walked its braces to the end
  // of the text: 25.7 s and about 80 s at the length cap. A generous bound.
  it("renders `$$ #a ` ×166,666 in linear time", () => {
    const text = "$$ #a ".repeat(166_666);
    const started = performance.now();
    const segs = tokenizeBlock(text);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(segs.filter((s) => s.kind === "math")).toHaveLength(83_333);
  }, 60_000);

  it("renders `{{query: ` ×111,111 in linear time", () => {
    const text = "{{query: ".repeat(111_111);
    const started = performance.now();
    const segs = tokenizeBlock(text);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(segs).toEqual([{ kind: "text", text }]);
  }, 300_000);

  it("renders a block of unclosed `{` at the length cap in linear time", () => {
    const text = "{".repeat(MAX_BLOCK_TEXT_CHARS);
    const started = performance.now();
    const segs = tokenizeBlock(text);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(segs).toEqual([{ kind: "text", text }]);
  }, 60_000);

  it("renders unclosed `{{[[query]]: ` ×76,923 in linear time", () => {
    const text = "{{[[query]]: ".repeat(76_923);
    const started = performance.now();
    const segs = tokenizeBlock(text);
    expect(performance.now() - started).toBeLessThan(3000);
    // No macro closes, so each `[[query]]` renders as the page ref it is,
    // between runs of text.
    const ref = { kind: "page-ref", title: "query", tag: false };
    const between = { kind: "text", text: ": {{" };
    expect(segs).toEqual([
      { kind: "text", text: "{{" },
      ...Array.from({ length: 76_922 }, () => [ref, between]).flat(),
      ref,
      { kind: "text", text: ": " },
    ]);
  }, 300_000);

  it("skips a $$ inside inline code when closing math", () => {
    expect(tokenizeBlock("$$a `$$` b$$ c")).toEqual([
      { kind: "math", tex: "a `$$` b", display: false },
      { kind: "text", text: " c" },
    ]);
  });

  it("closes a query at the brace matching its opener", () => {
    expect(tokenizeBlock("{{query: {and: [[a]] {x}}}} tail")).toEqual([
      { kind: "query", expr: "{and: [[a]] {x}}", options: {}, span: [0, 27],
        source: "{{query: {and: [[a]] {x}}}}" },
      { kind: "text", text: " tail" },
    ]);
  });
});

describe("tokenizeBlock on a long run of punctuation in a URL", () => {
  // Trailing punctuation was trimmed with a regex that retries from every
  // character of an inner run: 0.6 s at 40,000 characters, minutes at the
  // cap. A generous bound.
  const run = ".".repeat(999_000);
  it.each([
    ["a bare URL", `https://x${run}a`, "link"],
    ["an asset URL", `/assets/${"ab".repeat(32)}/f${run}a`, "asset-link"],
  ])("autolinks %s in linear time", (_name, text, kind) => {
    const started = performance.now();
    const segs = tokenizeBlock(text);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(segs.map((s) => s.kind)).toEqual([kind]);
  }, 300_000);

  it("still trims trailing punctuation off a URL", () => {
    expect(tokenizeBlock("see https://x.org/a).")).toEqual([
      { kind: "text", text: "see " },
      { kind: "link", text: "https://x.org/a", href: "https://x.org/a" },
      { kind: "text", text: ")." },
    ]);
  });
});

describe("editsAsCode", () => {
  it("is true for a block that is wholly one code fence", () => {
    expect(editsAsCode("```\nx  = 1\nyy = 2\n```")).toBe(true);
    expect(editsAsCode("```python\nx = 1\n```")).toBe(true);
  });

  it("is true for a block that is wholly display math", () => {
    expect(editsAsCode("$$\na &= b \\\\\nc &= d\n$$")).toBe(true);
  });

  it("ignores whitespace around the fence, as the renderer does", () => {
    expect(editsAsCode("\n```\nx\n```\n")).toBe(true);
  });

  it("is false for a mermaid fence, which renders as a diagram", () => {
    expect(editsAsCode("```mermaid\ngraph TD\n  A --> B\n```")).toBe(false);
  });

  it("is false when prose or a TODO shares the block with the fence", () => {
    expect(editsAsCode("see this:\n```\nx\n```")).toBe(false);
    expect(editsAsCode("```\nx\n```\nand after")).toBe(false);
    expect(editsAsCode("{{[[TODO]]}} ```\nx\n```")).toBe(false);
    expect(editsAsCode("```\na\n```\n```\nb\n```")).toBe(false);
  });

  it("is false for plain text and an unclosed fence", () => {
    expect(editsAsCode("plain text")).toBe(false);
    expect(editsAsCode("```\nstill typing")).toBe(false);
    expect(editsAsCode("")).toBe(false);
  });
});

describe("quotes", () => {
  it("wraps the text after an exact `> ` in one quote segment", () => {
    expect(tokenizeBlock("> see [[Glaze]]")).toEqual([
      { kind: "quote", children: tokenizeBlock("see [[Glaze]]") }]);
    expect(tokenizeBlock("> ")).toEqual([{ kind: "quote", children: [] }]);
    expect(tokenizeBlock("> a\n> b")).toEqual([
      { kind: "quote", children: tokenizeBlock("a\n> b") }]);
  });

  it.each([[">no space"], ["a > b"], [">"], [" > indented"], ["a\n> b"]])(
    "%j is no quote", (text) => {
      expect(tokenizeBlock(text).some((s) => s.kind === "quote")).toBe(false);
    });

  it("reads a todo marker inside the quote", () => {
    expect(tokenizeBlock("> {{TODO}} x")).toEqual([{ kind: "quote", children: [
      { kind: "todo", done: false }, { kind: "text", text: "x" }] }]);
  });

  it("draws a quoted `Key::` as text, and the refs around it as links", () => {
    expect(tokenizeBlock("> Key:: see [[Glaze]]")).toEqual([
      { kind: "quote", children: [
        { kind: "text", text: "Key:: see " },
        { kind: "page-ref", title: "Glaze", tag: false }] }]);
    expect(tokenizeBlock("> #a b:: v")).toEqual([
      { kind: "quote", children: [
        { kind: "page-ref", title: "a", tag: true },
        { kind: "text", text: " b:: v" }] }]);
  });

  it("gives a quoted query's span in the whole text", () => {
    const text = "> see {{query: {and: [[Book]]}}}";
    const { quote, content } = splitQuote(tokenizeBlock(text));
    expect(quote).toBe(true);
    const query = content.find((s) => s.kind === "query");
    expect(query?.kind === "query" && text.slice(...query.span))
      .toBe("{{query: {and: [[Book]]}}}");
  });

  it("splitQuote leaves other text whole", () => {
    expect(splitQuote(tokenizeBlock("plain")))
      .toEqual({ quote: false, content: [{ kind: "text", text: "plain" }] });
  });

  it("keeps a leading `> ` in an attribute's value", () => {
    expect(tokenizeValue("> 90% of [[Glaze]]")).toEqual([
      { kind: "text", text: "> 90% of " },
      { kind: "page-ref", title: "Glaze", tag: false }]);
    expect(tokenizeValue("**b**")).toEqual(tokenizeBlock("**b**"));
  });
});
