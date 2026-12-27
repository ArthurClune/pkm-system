// pattern: Imperative Shell
// A block's stored text in a breadcrumb: markup left as written, but a quote
// drawn as one, since beside the trail's " › " a `>` reads as a separator.
import { quoteContent } from "../grammar/quote";

export function SourceText({ text }: { text: string }) {
  const quoted = quoteContent(text);
  return quoted === null ? <>{text}</> : <span className="quote">{quoted}</span>;
}
