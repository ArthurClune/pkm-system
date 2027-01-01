// pattern: Imperative Shell
// The caret of an outline that left because its page has another title, for
// the outline that shows the page next.
import type { CanonicalTitle } from "../api/brands";
import type { FocusTarget } from "./edits";

let kept: { title: CanonicalTitle; focus: FocusTarget } | null = null;

export function keepCaret(title: CanonicalTitle, focus: FocusTarget): void {
  kept = { title, focus };
}

/** Called as each outline mounts. What is meant for another page is dropped:
 * the user has gone on. */
export function takeCaret(title: CanonicalTitle): FocusTarget | null {
  const caret = kept?.title === title ? kept.focus : null;
  kept = null;
  return caret;
}
