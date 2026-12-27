// pattern: Functional Core
// A reply is markdown, not a block: its quotes end where their `> ` lines do,
// and prose goes on after them. Cut there, each piece is a text tokenizeBlock
// reads as a block, so a reply that opens with a quote is not one whole quote.
import { quoteContent } from "../grammar/quote";
import { scanGrammar } from "../grammar/scan";

interface Run { quote: boolean; lines: string[] }
interface Span { start: number; end: number }

// `$$` to `$$`, as tokenizeInline pairs them, but within one paragraph: two
// prices with a quote between them are not a formula.
const FORMULA_RE = /\$\$(?!\s*\$\$)(?:(?!\$\$|\n[^\S\n]*\n)[^])+\$\$/g;

/** The code fences and formulas, in order: a `> ` in one is its own. */
function verbatimSpans(text: string): Span[] {
  const fences: Span[] = [];
  const prose: string[] = [];
  let last = 0;
  for (const { kind, start, end } of scanGrammar(text).tokens) {
    if (kind !== "code-fence" && kind !== "inline-code") continue;
    if (kind === "code-fence") fences.push({ start, end });
    // Same length, so offsets hold. No formula runs through a fence, and a
    // `$$` in inline code neither opens nor closes one.
    prose.push(text.slice(last, start),
               (kind === "code-fence" ? "\n" : "x").repeat(end - start));
    last = end;
  }
  prose.push(text.slice(last));
  const formulas = [...prose.join("").matchAll(FORMULA_RE)]
    .map((m) => ({ start: m.index, end: m.index + m[0].length }));
  return [...fences, ...formulas].sort((a, b) => a.start - b.start);
}

function runsOf(reply: string, streaming: boolean): Run[] {
  // A fence or formula still open gets its closer here; to one already
  // closed, a closer on its own adds nothing.
  const spans = verbatimSpans(streaming ? `${reply}\n\`\`\`\n$$` : reply);
  const runs: Run[] = [];
  let at = 0;
  let next = 0;
  let verbatimEnd = 0;
  for (const line of reply.split("\n")) {
    const last = runs.at(-1);
    const quoted = at < verbatimEnd ? null
      : last?.quote && line === ">" ? "" : quoteContent(line);
    const quote = quoted !== null;
    if (last?.quote === quote) last.lines.push(quoted ?? line);
    else runs.push({ quote, lines: [quoted ?? line] });
    at += line.length + 1;
    // Only prose's spans: one opened on a quoted line has a mark on each of
    // its lines, and they come off with the rest.
    for (; next < spans.length && spans[next]!.start < at; next += 1) {
      if (!quote) verbatimEnd = spans[next]!.end;
    }
  }
  return runs;
}

/** A quote is drawn as a box, so the newline after one needs no line break;
 * the newline before one still ends the prose's last line. While `streaming`,
 * a fence or formula without its closer is taken to be still arriving; in a
 * finished reply it is text, and the quotes after it are quotes. */
export function replyBlocks(reply: string, streaming: boolean): string[] {
  const runs = runsOf(reply.replaceAll("\r\n", "\n"), streaming);
  return runs.map(({ quote, lines }, i) =>
    (quote ? "> " : "") + lines.join("\n")
      + (!quote && i < runs.length - 1 ? "\n" : ""))
    .filter((text) => text !== "");
}
