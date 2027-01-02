// pattern: Functional Core
// Tokenizes Roam-flavoured block text into typed segments for rendering.
// Reference/TODO/code recognition comes from the shared grammar scanner
// (scan.ts, which follows server/src/pkm/refs.py semantics); this file owns
// only the rendering-side grammar the scanner does not model: markdown
// links and images, bare-URL autolinking (including bare /assets/<sha256>/
// filename URLs, e.g. mentioned by the assistant), emphasis,
// {{query}} blocks, {{pdf}} embed macros (Roam's PDF-embed spelling), $$
// math, and line breaks. Ref *extraction* lives in refs.ts on the same
// scanner.

import type {
  BlockUid, IsoDate, NormalizedTitle, Sha256Hex,
} from "../api/brands";
import { parseSha256Hex } from "../replica/sha256";
import {
  QUERY_OPENER, splitMacroOptions, type MacroOptions,
} from "./macroOptions";
import { markdownLinkScanner, type MarkdownSpan } from "./markdown";
import { quoteContent } from "./quote";
import {
  isRefTitle, normalizeRefTitle, scanGrammar, type GrammarToken, type TodoState,
} from "./scan";

export type EmphasisKind = "bold" | "italic" | "strike" | "highlight";

export type InlineSegment =
  | { kind: "text"; text: string }
  | { kind: "linebreak" }
  | { kind: "inline-code"; code: string }
  | { kind: "page-ref"; title: NormalizedTitle; tag: boolean }
  | { kind: "attribute"; name: NormalizedTitle }
  | { kind: "block-ref"; uid: BlockUid }
  | { kind: "image"; alt: string; src: string }
  | { kind: "link"; text: string; href: string }
  | { kind: "asset-link"; url: string; sha: Sha256Hex; filename: string }
  | { kind: "math"; tex: string; display: boolean }
  | { kind: EmphasisKind; children: InlineSegment[] };

/** What a block holds, its quote prefix aside. */
export type ContentSegment =
  | InlineSegment
  | { kind: "todo"; done: boolean }
  // Always last, and only for a todo with a status or date to show. It holds
  // the date as written: segments are cached by text, so nothing in one may
  // depend on today.
  | { kind: "todo-meta"; state: TodoState; due: IsoDate | null }
  | { kind: "code-block"; lang: string | null; code: string }
  // `expr` is the query without its options; `span` is the whole
  // `{{...}}` in the block text, for rewriteMacroOptions; `source` is that
  // text, which a plain-table cell shows (cellMediaCore.ts).
  | { kind: "query"; expr: string; options: MacroOptions;
      span: [number, number]; source: string }
  | { kind: "pdf-embed"; href: string };

/** A quoted block is one `quote` segment around all its content, so whatever
 * draws segments cannot show the `> ` or miss that the block is a quote. */
export type BlockSegment =
  | ContentSegment
  | { kind: "quote"; children: ContentSegment[] };

const QUERY_PREFIX = new RegExp(String.raw`^\{\{` + QUERY_OPENER.source.slice(1));
const PDF_PREFIX = /^\{\{(?:\[\[)?pdf(?:\]\])?:\s*/;
// A block whose ENTIRE trimmed text is one $$...$$ (no inner $$) renders in
// KaTeX display mode. Checked against raw text before any other grammar, so
// whole-block math is fully verbatim TeX.
const BLOCK_MATH_RE = /^\$\$([\s\S]+)\$\$$/;

// Bare (not already inside markdown [text](...) / ![alt](...) syntax, which
// the markdown link probe consumes whole before this rule ever sees it)
// asset URL, e.g. a chat reply mentioning "/assets/<sha256>/name.jpeg" as
// plain prose. The 64 hex chars are the uploader's sha256.
const ASSET_LINK_RE = /^\/assets\/([0-9a-f]{64})\/(\S+)/;

const URL_TRAILING_PUNCTUATION = new Set(".,;:!?'\")]}>");

/** `url` without its trailing punctuation, which is prose, not URL: "see
 * https://x.org/a." links "https://x.org/a". A loop, not a `[...]+$`
 * regex, which retries from every character of a run that stops short of
 * the end, the square of the run's length. */
export function trimUrlPunctuation(url: string): string {
  let end = url.length;
  while (end > 0 && URL_TRAILING_PUNCTUATION.has(url[end - 1])) end -= 1;
  return url.slice(0, end);
}

const EMPHASIS: [string, EmphasisKind][] = [
  ["**", "bold"], ["__", "italic"], ["~~", "strike"], ["^^", "highlight"],
];

/** Where each `{` of `text` closes: the index of its matching `}`, or -1.
 * One pass with a stack, so a block of unclosed macro openers costs its
 * length once rather than once per opener. */
function braceCloses(text: string): Int32Array {
  const closes = new Int32Array(text.length).fill(-1);
  const open: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "{") open.push(i);
    else if (text[i] === "}" && open.length > 0) closes[open.pop()!] = i;
  }
  return closes;
}

/** From i pointing at a "{{[[name]]:" / "{{name:" macro opener: [body, end]
 * where end is just past the `}` matching the opener's first `{` (a
 * query's body itself contains braces), or null. The body is untrimmed: a
 * query's goes to splitMacroOptions untrimmed, as the server's export does.
 * Shared by {{query}} and {{pdf}} (Roam's PDF-embed spelling). */
function scanMacro(
  text: string, i: number, prefix: RegExp, closeOf: (i: number) => number,
): [string, number] | null {
  const m = prefix.exec(text.slice(i));
  if (!m) return null;
  const close = closeOf(i);
  if (close === -1) return null;
  return [text.slice(i + m[0].length, close - 1), close + 1];
}

function parseFence(body: string): ContentSegment {
  const nl = body.indexOf("\n");
  if (nl === -1) return { kind: "code-block", lang: null, code: body };
  const lang = body.slice(0, nl).trim();
  return {
    kind: "code-block",
    lang: lang || null,
    code: body.slice(nl + 1).replace(/\n$/, ""),
  };
}

/** The InlineSegment for a scanner token, or null for kinds the inline
 * renderer does not consume (embed prefixes render as plain text; todo and
 * code-fence tokens are handled at the block level). */
function inlineSegment(text: string, tok: GrammarToken): InlineSegment | null {
  switch (tok.kind) {
    case "inline-code":
      return { kind: "inline-code", code: text.slice(tok.start + 1, tok.end - 1) };
    case "page-ref":
      // raw slice, not tok.title: the rendered title keeps code verbatim.
      // Still normalized — PageLink uses this one string for
      // both the label and the href, so a raw multi-line title would
      // render a link pointing at a page the API cannot address.
      return { kind: "page-ref",
               title: normalizeRefTitle(
                 text.slice(tok.content.start, tok.content.end)),
               tag: tok.tag };
    case "hashtag":
      return { kind: "page-ref", title: tok.title, tag: true };
    case "block-ref":
      return { kind: "block-ref", uid: tok.uid };
    case "attribute":
      return { kind: "attribute", name: tok.title };
    default:
      return null;
  }
}

/** A page-ref, hashtag or attribute token whose title extractRefs drops. */
function isDeadRef(tok: GrammarToken): boolean {
  return (tok.kind === "page-ref" || tok.kind === "hashtag"
    || tok.kind === "attribute") && !isRefTitle(tok.title);
}

/** What tokenizeInline reads of the whole block, built once per block:
 * the scanner's tokens by start, and the markdown link probe, which pairs
 * the block's brackets once rather than once per `[`. */
interface BlockScan {
  byStart: ReadonlyMap<number, GrammarToken>;
  linkAt: (start: number) => MarkdownSpan | null;
  /** The inline-code tokens of byStart, in source order: math may not
   * close inside one. */
  codeTokens: readonly GrammarToken[];
}

/** The token of `sorted` (source ordered, none overlapping) that holds
 * offset `at` strictly inside it, or undefined. */
function tokenAround(sorted: readonly GrammarToken[],
                     at: number): GrammarToken | undefined {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].start < at) lo = mid + 1;
    else hi = mid;
  }
  const before = sorted[lo - 1];
  return before !== undefined && at < before.end ? before : undefined;
}

/** Render [from, to) as inline segments, consuming scanner tokens that lie
 * fully inside the range. `from` is a chunk boundary for autolinking (the
 * old per-chunk scan treated chunk starts like whitespace). */
function tokenizeInline(
  text: string, scan: BlockScan, from: number, to: number,
): InlineSegment[] {
  const { byStart, linkAt, codeTokens } = scan;
  const out: InlineSegment[] = [];
  let buf = "";
  const flushText = () => {
    if (buf) { out.push({ kind: "text", text: buf }); buf = ""; }
  };
  let i = from;
  while (i < to) {
    const ch = text[i];
    if (ch === "\n") {
      flushText();
      out.push({ kind: "linebreak" });
      i += 1;
      continue;
    }
    const tok = byStart.get(i);
    if (tok && tok.end <= to) {
      // A ref token that names no page is not a ref: show its source. A
      // page ref's delimiters are text but its content is still tokenized,
      // since a ref nested in it is a ref of its own.
      if (isDeadRef(tok)) {
        if (tok.kind === "page-ref") {
          buf += text.slice(tok.start, tok.content.start);
          for (const seg of tokenizeInline(
            text, scan, tok.content.start, tok.content.end)) {
            if (seg.kind === "text") buf += seg.text;
            else { flushText(); out.push(seg); }
          }
          buf += text.slice(tok.content.end, tok.end);
        } else {
          buf += text.slice(tok.start, tok.end);
        }
        i = tok.end;
        continue;
      }
      const seg = inlineSegment(text, tok);
      if (seg) {
        flushText();
        out.push(seg);
        i = tok.end;
        continue;
      }
    }
    if (ch === "!" && text.startsWith("![", i)) {
      const link = linkAt(i);
      if (link?.kind === "image" && link.end <= to) {
        flushText();
        out.push({
          kind: "image",
          alt: text.slice(link.label.start, link.label.end),
          src: text.slice(link.destination.start, link.destination.end),
        });
        i = link.end;
        continue;
      }
    }
    if (ch === "[" && !text.startsWith("[[", i)) {
      const link = linkAt(i);
      if (link?.kind === "link" && link.end <= to) {
        flushText();
        out.push({
          kind: "link",
          text: text.slice(link.label.start, link.label.end),
          href: text.slice(link.destination.start, link.destination.end),
        });
        i = link.end;
        continue;
      }
    }
    if (ch === "h" && (i === from || /[\s([{]/.test(text[i - 1]))) {
      const m = /^https?:\/\/\S+/.exec(text.slice(i, to));
      if (m) {
        const url = trimUrlPunctuation(m[0]);
        if (!/^https?:\/\/$/.test(url)) {
          flushText();
          out.push({ kind: "link", text: url, href: url });
          i += url.length;
          continue;
        }
      }
    }
    if (ch === "/" && (i === from || /[\s([{]/.test(text[i - 1]))) {
      const m = ASSET_LINK_RE.exec(text.slice(i, to));
      if (m) {
        // trailing punctuation is prose, not filename: "see .../pic.jpg."
        const url = trimUrlPunctuation(m[0]);
        const parts = /^\/assets\/([0-9a-f]{64})\/(.+)$/.exec(url);
        const sha = parts ? parseSha256Hex(parts[1]) : null;
        if (parts && sha) {
          flushText();
          out.push({
            kind: "asset-link", url, sha,
            filename: parts[2],
          });
          i += url.length;
          continue;
        }
      }
    }
    if (ch === "$" && text.startsWith("$$", i)) {
      // Code wins: a "$$" that falls inside an inline-code scanner token
      // (e.g. the one in "`echo $$`") cannot close math, so skip past that
      // token's end and keep searching for a code-free close.
      let close = text.indexOf("$$", i + 2);
      while (close !== -1) {
        const codeTok = tokenAround(codeTokens, close);
        if (!codeTok) break;
        close = text.indexOf("$$", codeTok.end);
      }
      if (close !== -1 && close + 2 <= to
          && text.slice(i + 2, close).trim() !== "") {
        flushText();
        out.push({ kind: "math", tex: text.slice(i + 2, close), display: false });
        i = close + 2;
        continue;
      }
    }
    let matchedEmphasis = false;
    for (const [marker, kind] of EMPHASIS) {
      if (!text.startsWith(marker, i)) continue;
      const close = text.indexOf(marker, i + 2);
      if (close === -1 || close === i + 2 || close + 2 > to) continue;
      const inner = text.slice(i + 2, close);
      if (inner.includes("\n")) continue;
      flushText();
      out.push({ kind, children: tokenizeInline(text, scan, i + 2, close) });
      i = close + 2;
      matchedEmphasis = true;
      break;
    }
    if (matchedEmphasis) continue;
    buf += ch;
    i += 1;
  }
  flushText();
  return out;
}

// Module-level cache in front of tokenizeBlock, keyed on raw block text.
// tokenizeBlock is a pure function of its input (no scope/theme/context
// dependency), so memoizing it at module scope introduces no I/O and no
// external state dependency -- this file stays Functional Core. No caller
// may mutate the returned array: it is shared across callers and renders.
//
// Bounded by a whole-map clear rather than an LRU: an LRU only earns its
// complexity when eviction order matters, and it doesn't here -- once the
// working set of distinct block texts exceeds this size we'd be thrashing
// either way, so a full reset is the simplest thing that bounds memory.
export const TOKENIZE_CACHE_LIMIT = 2000;
const tokenizeCache = new Map<string, BlockSegment[]>();

/** A block's whole stored text as segments. */
export function tokenizeBlock(text: string): BlockSegment[] {
  const cached = tokenizeCache.get(text);
  if (cached) return cached;
  const quoted = quoteContent(text);
  const result: BlockSegment[] = quoted === null
    ? tokenizeContent(text)
    : [{ kind: "quote",
         children: tokenizeContent(quoted, text.length - quoted.length) }];
  if (tokenizeCache.size >= TOKENIZE_CACHE_LIMIT) tokenizeCache.clear();
  tokenizeCache.set(text, result);
  return result;
}

/** The segments of an attribute's value. Only the start of a block makes a
 * quote, so the `> ` of `Accuracy:: > 90%` is text here, as it is on the
 * page. */
export function tokenizeValue(value: string): BlockSegment[] {
  return quoteContent(value) === null
    ? tokenizeBlock(value) : tokenizeContent(value);
}

/** For a surface that styles its own container as the quote: whether the
 * block is one, and the content to draw inside. */
export function splitQuote(segments: BlockSegment[]):
    { quote: boolean; content: ContentSegment[] } {
  const content: ContentSegment[] = [];
  for (const seg of segments) {
    if (seg.kind === "quote") return { quote: true, content: seg.children };
    content.push(seg);
  }
  return { quote: false, content };
}

/** Whether the editor shows `text` in the code font: the block renders as
 * nothing but one code fence (mermaid excepted, which renders a diagram) or
 * one display-math block, so a column typed in the textarea is the column
 * that renders. Asks tokenizeBlock, so editor and renderer agree on what a
 * fence is; the prefix test keeps ordinary blocks from tokenizing on every
 * keystroke. */
export function editsAsCode(text: string): boolean {
  const head = text.trimStart();
  if (!head.startsWith("```") && !head.startsWith("$$")) return false;
  const segs = tokenizeBlock(text).filter((s) =>
    s.kind !== "linebreak" && !(s.kind === "text" && s.text.trim() === ""));
  if (segs.length !== 1) return false;
  const [seg] = segs;
  return (seg.kind === "code-block" && seg.lang !== "mermaid")
    || (seg.kind === "math" && seg.display);
}

/** `offset` is where `text` starts in the block, for a query's span: past
 * the prefix for a quote's content, where a leading `Key::` is text. */
function tokenizeContent(text: string, offset = 0): ContentSegment[] {
  const blockMath = BLOCK_MATH_RE.exec(text.trim());
  if (blockMath && !blockMath[1].includes("$$") && blockMath[1].trim() !== "") {
    return [{ kind: "math", tex: blockMath[1], display: true }];
  }

  const { tokens } = scanGrammar(text);
  // Tokens are sorted outer-before-inner, so on a shared start the wider
  // token wins the map slot (e.g. an attribute over a hashtag in "#x:: y").
  // A block stored before the write-time limit (or written out of band) may
  // nest links past it. scanGrammar reports no page refs for one, so
  // tokenizeInline, which recurses once per nesting level, never follows a
  // run and the brackets render as text.
  const byStart = new Map<number, GrammarToken>();
  for (const t of tokens) {
    if (t.kind === "attribute" && offset > 0) continue;
    if (!byStart.has(t.start)) byStart.set(t.start, t);
  }

  const scan: BlockScan = {
    byStart, linkAt: markdownLinkScanner(text),
    codeTokens: [...byStart.values()].filter((t) => t.kind === "inline-code"),
  };
  let braces: Int32Array | null = null;
  const closeOf = (at: number) => (braces ??= braceCloses(text))[at];

  const out: ContentSegment[] = [];
  const todo = tokens.find((t) => t.kind === "todo");
  const start = todo ? todo.suffixEnd : 0;
  if (todo) out.push({ kind: "todo", done: todo.state === "DONE" });

  // Block-level pass: closed fences and {{query}} blocks split the text into
  // inline chunks (queries are scanned locally and win over inline code at
  // the block level, as before).
  let i = start;
  let chunkStart = start;
  // A loop, not push(...segs): a chunk may hold hundreds of thousands of
  // segments, more than a call can take as arguments.
  const flush = (end: number) => {
    if (end <= chunkStart) return;
    for (const seg of tokenizeInline(text, scan, chunkStart, end)) out.push(seg);
  };
  while (i < text.length) {
    const tok = byStart.get(i);
    if (tok?.kind === "code-fence") {
      flush(i);
      out.push(parseFence(text.slice(i + 3, tok.end - 3)));
      i = tok.end;
      chunkStart = i;
      continue;
    }
    if (text.startsWith("{{", i)) {
      const q = scanMacro(text, i, QUERY_PREFIX, closeOf);
      if (q) {
        flush(i);
        const { head, options } = splitMacroOptions(q[0]);
        out.push({ kind: "query", expr: head, options,
                   span: [offset + i, offset + q[1]],
                   source: text.slice(i, q[1]) });
        i = q[1];
        chunkStart = i;
        continue;
      }
      const p = scanMacro(text, i, PDF_PREFIX, closeOf);
      if (p) {
        flush(i);
        out.push({ kind: "pdf-embed", href: p[0].trim() });
        i = p[1];
        chunkStart = i;
        continue;
      }
    }
    i += 1;
  }
  flush(text.length);
  if (todo && (todo.due !== null
      || todo.state === "DOING" || todo.state === "WAITING")) {
    out.push({ kind: "todo-meta", state: todo.state, due: todo.due });
  }
  return out;
}
