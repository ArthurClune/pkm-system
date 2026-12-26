// pattern: Functional Core
// What makes a block a quote: an exact `> ` at the start of its text.

/** The text after the quote prefix, or null for a text that is no quote. */
export function quoteContent(text: string): string | null {
  return text.startsWith("> ") ? text.slice(2) : null;
}
