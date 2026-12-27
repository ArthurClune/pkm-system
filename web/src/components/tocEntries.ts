// pattern: Functional Core
// Derive a page's table of contents from its block tree. Nothing
// is stored: the {{toc}} block holds only the macro text, and this walk runs
// on every render of an unfocused toc block, so a heading edit shows up in
// the list immediately.
import type { BlockUid } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import {
  splitQuote, tokenizeBlock, type ContentSegment,
} from "../grammar/tokenize";

export interface TocEntry {
  uid: BlockUid;
  /** The heading as plain text: refs reduced to their titles, emphasis
   * unwrapped, so a `## [[Mathematics]]` heading lists as "Mathematics". */
  text: string;
  /** Whether the heading is a quoted block. */
  quote: boolean;
  level: 1 | 2 | 3;
  children: TocEntry[];
}

/** The two spellings of the macro, as {{table}} has (tableMacroOptions). */
const TOC_MACRO = /^(?:\{\{toc\}\}|\{\{\[\[toc\]\]\}\})$/i;

export function isTocMacro(text: string): boolean {
  return TOC_MACRO.test(text.trim());
}

/** Plain-text reading of a heading, on the same tokenizer InlineSegments
 * renders from, so the toc lists what the heading says minus its markup.
 * Block-level segments (todo marker and chip, code fence, query, pdf) add
 * nothing: none of them is heading prose. */
function headingText(content: ContentSegment[]): string {
  const flat = (seg: ContentSegment): string => {
    switch (seg.kind) {
      case "text": return seg.text;
      case "linebreak": return " ";
      case "inline-code": return seg.code;
      case "page-ref": return seg.tag ? `#${seg.title}` : seg.title;
      case "attribute": return seg.name;
      case "block-ref": return `((${seg.uid}))`;
      case "image": return seg.alt;
      case "link": return seg.text;
      case "asset-link": return seg.filename;
      case "math": return seg.tex;
      case "bold": case "italic": case "strike": case "highlight":
        return seg.children.map(flat).join("");
      case "todo": case "todo-meta": case "code-block": case "query":
      case "pdf-embed":
        return "";
    }
  };
  return content.map(flat).join("").trim();
}

function isHeading(node: BlockNode): node is BlockNode & { heading: 1 | 2 | 3 } {
  return node.heading === 1 || node.heading === 2 || node.heading === 3;
}

/** The page's headings, nested by OUTLINE depth rather than heading level:
 * an entry's parent is its nearest heading ancestor, so an h3 indented under
 * an h1 (however many plain blocks sit between them) is a child of that h1,
 * and a heading with no heading ancestor is top level.
 *
 * A heading block with no heading prose (empty, or only a code fence) would
 * list as a bare number, so it is walked through like a plain block.
 *
 * `selfUid` is the toc block, skipped as an entry -- but its subtree is still
 * walked, so a heading indented under the toc block gets listed. Collapsed
 * subtrees are walked too: the contents page describes the page, not the
 * currently visible part of it.
 */
export function tocEntries(blocks: BlockNode[], selfUid: BlockUid): TocEntry[] {
  const top: TocEntry[] = [];
  const walk = (nodes: BlockNode[], into: TocEntry[]) => {
    for (const node of nodes) {
      const { quote, content } = isHeading(node)
        ? splitQuote(tokenizeBlock(node.text)) : { quote: false, content: [] };
      const text = headingText(content);
      if (node.uid !== selfUid && isHeading(node) && text !== "") {
        const entry: TocEntry = {
          uid: node.uid, text, quote, level: node.heading, children: [],
        };
        into.push(entry);
        walk(node.children, entry.children);
      } else {
        walk(node.children, into);
      }
    }
  };
  walk(blocks, top);
  return top;
}

/** The toc block that floats beside a main-pane page: the first in
 * pre-order, collapsed subtrees included, as `tocEntries` walks them. */
export function firstTocUid(blocks: BlockNode[]): BlockUid | null {
  for (const node of blocks) {
    if (isTocMacro(node.text)) return node.uid;
    const nested = firstTocUid(node.children);
    if (nested !== null) return nested;
  }
  return null;
}
