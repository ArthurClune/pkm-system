// pattern: Functional Core
// The add line and the lines entered from it whose add has not finished. A
// line is in the input or in `sent`, never both, so Enter cannot send it
// twice; it leaves only once it is added.

import { EMPTY_DRAFT, type Draft } from "./addDraft";

export interface SentLine { id: number; draft: Draft; failed: boolean }

export interface AddLine {
  /** What the input holds. */
  draft: Draft;
  /** Oldest first. */
  sent: readonly SentLine[];
  /** The id the next line entered gets. */
  nextId: number;
}

export const EMPTY_ADD_LINE: AddLine =
  { draft: EMPTY_DRAFT, sent: [], nextId: 1 };

export type AddLineEvent =
  | { type: "edit"; draft: Draft }
  | { type: "enter" }
  | { type: "added" | "refused"; id: number };

export const isBlank = (draft: Draft): boolean => draft.line.trim() === "";

function enter(state: AddLine): AddLine {
  const { draft, sent, nextId } = state;
  const back = sent.find((s) => s.failed);
  const kept = back ? sent.filter((s) => s !== back) : sent;
  if (isBlank(draft)) {
    return back ? { ...state, draft: back.draft, sent: kept } : state;
  }
  return {
    draft: back?.draft ?? EMPTY_DRAFT,
    sent: [...kept, { id: nextId, draft, failed: false }],
    nextId: nextId + 1,
  };
}

export function stepAddLine(state: AddLine, event: AddLineEvent): AddLine {
  if (event.type === "edit") return { ...state, draft: event.draft };
  if (event.type === "enter") return enter(state);
  const line = state.sent.find((s) => s.id === event.id);
  if (line === undefined) return state;
  const inputFree = isBlank(state.draft) && state.draft.picked === undefined;
  if (event.type === "refused" && !inputFree) {
    return { ...state, sent: state.sent.map(
      (s) => s === line ? { ...s, failed: true } : s) };
  }
  return {
    ...state, sent: state.sent.filter((s) => s !== line),
    draft: event.type === "refused" ? line.draft : state.draft,
  };
}
