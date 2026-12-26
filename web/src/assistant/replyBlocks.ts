// pattern: Functional Core
// A reply is markdown, not a block: its quotes end where their `> ` lines do,
// and prose goes on after them. Cut there, each piece is a text tokenizeBlock
// reads as a block, so a reply that opens with a quote is not one whole quote.
import { quoteContent } from "../grammar/quote";
import { scanGrammar } from "../grammar/scan";

interface Run { quote: boolean; lines: string[] }

function runsOf(reply: string): Run[] {
  const fences = scanGrammar(reply).tokens
    .filter((t) => t.kind === "code-fence");
  const runs: Run[] = [];
  let at = 0;
  let fence = 0;
  let codeEnd = 0;
  for (const line of reply.split("\n")) {
    const last = runs.at(-1);
    const quoted = at < codeEnd ? null
      : last?.quote && line === ">" ? "" : quoteContent(line);
    const quote = quoted !== null;
    if (last?.quote === quote) last.lines.push(quoted ?? line);
    else runs.push({ quote, lines: [quoted ?? line] });
    at += line.length + 1;
    // Only prose's fences: one opened on a quoted line has a mark on each of
    // its lines, and they come off with the rest.
    for (; fence < fences.length && fences[fence]!.start < at; fence += 1) {
      if (!quote) codeEnd = fences[fence]!.end;
    }
  }
  return runs;
}

/** A quote is drawn as a box, so the newline after one needs no line break;
 * the newline before one still ends the prose's last line. */
export function replyBlocks(reply: string): string[] {
  const runs = runsOf(reply);
  return runs.map(({ quote, lines }, i) =>
    (quote ? "> " : "") + lines.join("\n")
      + (!quote && i < runs.length - 1 ? "\n" : ""))
    .filter((text) => text !== "");
}
