// pattern: Functional Core
// The Todos page's add line while it is typed: what would be added, and what
// its date chip says.

import type { IsoDate } from "../api/brands";
import { todoOf, withDue } from "../grammar/todo";
import { planAdd } from "./todoWrites";
import { typedDue, type TypedDue } from "./typedDue";

/** Date words the user wants as text. `before` counts how often their last
 * word came earlier in the line, so the same word typed again is a date. */
interface KeptWords { words: string; before: number }

export interface Draft {
  line: string;
  /** Null is No date; undefined, nothing picked. */
  picked: IsoDate | null | undefined;
  kept: KeptWords | null;
}

export const EMPTY_DRAFT: Draft =
  { line: "", picked: undefined, kept: null };

export interface DraftReading {
  text: string;
  /** Undefined leaves it to the add's default. */
  due: IsoDate | null | undefined;
  /** The date it would have if added now. */
  shown: IsoDate | null;
  /** The words `due` was read from. */
  words: string | null;
}

function asKept({ text, words }: TypedDue): KeptWords {
  const last = words.split(/\s+/).at(-1);
  return { words, before: text.split(/\s+/).filter((w) => w === last).length };
}

function readWords({ line, picked, kept }: Draft,
                   today: IsoDate): TypedDue | null {
  if (picked !== undefined) return null;
  const typed = typedDue(line, today);
  if (typed === null || kept === null) return typed;
  const { words, before } = asKept(typed);
  return words === kept.words && before <= kept.before ? null : typed;
}

export function readDraft(draft: Draft, today: IsoDate): DraftReading {
  const typed = readWords(draft, today);
  const due = typed ? typed.due : draft.picked;
  const text = typed ? typed.text : draft.line.trim();
  // planAdd keeps the date of a line that is already a todo.
  const dated = due === undefined ? text : withDue(text, due);
  return {
    text: dated, due, words: typed?.words ?? null,
    shown: todoOf(planAdd(dated, due, today))?.due ?? null,
  };
}

export function typeLine(draft: Draft, line: string): Draft {
  return { ...draft, line, kept: line.trim() === "" ? null : draft.kept };
}

/** Puts the date words back in the text. */
export function keepWords(draft: Draft, today: IsoDate): Draft {
  const typed = readWords(draft, today);
  return typed ? { ...draft, kept: asKept(typed) } : draft;
}
