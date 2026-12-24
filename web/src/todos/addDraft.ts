// pattern: Functional Core
// The Todos page's add line while it is typed: what would be added, and what
// its date chip says.

import type { IsoDate } from "../api/brands";
import { todoOf, withDue } from "../grammar/todo";
import { planAdd } from "./todoWrites";
import { typedDue, type TypedDue } from "./typedDue";

/** Where date words the user wants as text stand in the line. A place, not
 * the words, so that the same word typed elsewhere is still a date. */
interface Span { start: number; end: number }

export interface Draft {
  line: string;
  /** Null is No date; undefined, nothing picked. */
  picked: IsoDate | null | undefined;
  kept: readonly Span[];
}

export const EMPTY_DRAFT: Draft =
  { line: "", picked: undefined, kept: [] };

export interface DraftReading {
  text: string;
  /** Undefined leaves it to the add's default. */
  due: IsoDate | null | undefined;
  /** The date it would have if added now. */
  shown: IsoDate | null;
  /** The words `due` was read from. */
  words: string | null;
  /** `words`, when they hold more than a date: the chip shows them, so that
   * no word goes from the text unseen. */
  chipWords: string | null;
}

function spanOf(line: string, { words }: TypedDue): Span {
  const end = line.trimEnd().length;
  return { start: end - words.length, end };
}

function readWords({ line, picked, kept }: Draft,
                   today: IsoDate): TypedDue | null {
  if (picked !== undefined) return null;
  const typed = typedDue(line, today);
  if (typed === null) return null;
  const at = spanOf(line, typed);
  return kept.some((k) => k.start === at.start && k.end === at.end)
    ? null : typed;
}

export function readDraft(draft: Draft, today: IsoDate): DraftReading {
  const typed = readWords(draft, today);
  const due = typed ? typed.due : draft.picked;
  const text = typed ? typed.text : draft.line.trim();
  // planAdd keeps the date of a line that is already a todo.
  const dated = due === undefined ? text : withDue(text, due);
  return {
    text: dated, due, words: typed?.words ?? null,
    chipWords: typed?.more ? typed.words : null,
    shown: todoOf(planAdd(dated, due, today))?.due ?? null,
  };
}

/** Where `kept` is after the line became `line` by one edit that left the
 * caret at `caret`; null when the edit touched it. What follows the caret was
 * not typed, which tells a new last word from the old one. */
function moved(kept: Span, old: string, line: string,
               caret: number): Span | null {
  const most = Math.min(old.length, line.length);
  let tail = 0;
  while (tail < Math.min(most, line.length - caret)
         && old.at(-1 - tail) === line.at(-1 - tail)) tail += 1;
  let head = 0;
  while (head < most - tail && old[head] === line[head]) head += 1;
  if (kept.end <= head) return kept;
  const by = line.length - old.length;
  return kept.start >= old.length - tail
    ? { start: kept.start + by, end: kept.end + by } : null;
}

export function typeLine(draft: Draft, line: string, caret: number): Draft {
  return { ...draft, line, kept: draft.kept.flatMap(
    (k) => moved(k, draft.line, line, caret) ?? []) };
}

/** Puts the date words back in the text. */
export function keepWords(draft: Draft, today: IsoDate): Draft {
  const typed = readWords(draft, today);
  return typed
    ? { ...draft, kept: [...draft.kept, spanOf(draft.line, typed)] } : draft;
}

/** The draft after Enter: `add` is told what to add, and a line it refuses
 * stays just as it is. */
export function submitDraft(
  draft: Draft, today: IsoDate,
  add: (text: string, due: IsoDate | null | undefined) => boolean,
): Draft {
  const { text, due } = readDraft(draft, today);
  return text !== "" && add(text, due) ? EMPTY_DRAFT : draft;
}
