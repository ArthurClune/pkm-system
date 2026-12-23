// pattern: Functional Core
// Reads and rewrites the block-start todo marker `{{STATE | due: date}}` on
// top of the grammar scanner (scan.ts): the web twin of
// server/src/pkm/todo.py, held to it by shared/fixtures/todo_parity.json.
// Every function here but hasTodoMarker sees past an exact `> ` quote prefix
// and leaves all text outside the marker as it was. A TODO or DONE marker is
// written back with the bracket variant it was read with: the scanner
// accepts each side independently (documented leniency; Roam only emits
// {{[[TODO]]}} / {{TODO}}).

import type { IsoDate } from "../api/brands";
import {
  isDueOption, scanGrammar, type GrammarToken, type TodoState,
} from "./scan";

type TodoToken = Extract<GrammarToken, { kind: "todo" }>;

function todoMarker(text: string): TodoToken | undefined {
  return scanGrammar(text).tokens
    .find((t): t is TodoToken => t.kind === "todo");
}

/** `text` cut at the quote prefix, with the marker that follows it. */
function presented(text: string) {
  const quote = text.startsWith("> ") ? "> " : "";
  const content = text.slice(quote.length);
  return { quote, content, marker: todoMarker(content) };
}

/** The marker's options as written, from its padding to the closing `}}`. */
function optionsText(content: string, marker: TodoToken): string {
  const head = 2 + (marker.openBrackets ? 2 : 0) + marker.state.length
    + (marker.closeBrackets ? 2 : 0);
  return content.slice(head, marker.end - 2);
}

/** A marker spelled like `marker`. DOING and WAITING never keep inner
 * brackets: `[[DOING]]` is a link and would create a page. */
function render(
  marker: TodoToken, state: TodoState, options: string,
): string {
  const bracketed = state === "TODO" || state === "DONE";
  const open = bracketed && marker.openBrackets ? "[[" : "";
  const close = bracketed && marker.closeBrackets ? "]]" : "";
  return `{{${open}${state}${close}${options}}}`;
}

/** True when the block text itself starts with a todo marker (no
 * quote-prefix handling — mirrors the tokenizer's block-start rule). */
export function hasTodoMarker(text: string): boolean {
  return todoMarker(text) !== undefined;
}

export function todoOf(
  text: string,
): { state: TodoState; due: IsoDate | null } | null {
  const { marker } = presented(text);
  return marker ? { state: marker.state, due: marker.due } : null;
}

/** `text` with its marker set to `state`, or stripped, with one following
 * space, when `state` is null. */
export function withTodoState(text: string, state: TodoState | null): string {
  const { quote, content, marker } = presented(text);
  if (!marker) {
    return state === null ? text : `${quote}{{${state}}} ${content}`;
  }
  const rest = content.slice(marker.end);
  if (state === null) {
    return quote + (rest.startsWith(" ") ? rest.slice(1) : rest);
  }
  return quote + render(marker, state, optionsText(content, marker)) + rest;
}

/** `text` with its marker's date set, or cleared when `due` is null; text
 * with no marker comes back unchanged. A new `due` goes first: after a
 * segment ending in " |" the separator would be read one character early and
 * the date lost. */
export function withDue(text: string, due: IsoDate | null): string {
  const { quote, content, marker } = presented(text);
  if (!marker) return text;
  const kept = marker.options.filter((s) => !isDueOption(s));
  if (due !== null) {
    const first = marker.options.findIndex(isDueOption);
    kept.splice(Math.max(first, 0), 0, `due: ${due}`);
  }
  const written = optionsText(content, marker);
  // The padding and first separator, kept as typed.
  const lead = written ? written.slice(0, written.indexOf("| ") + 2) : " | ";
  const options = kept.length > 0 ? lead + kept.join(" | ") : "";
  return quote + render(marker, marker.state, options)
    + content.slice(marker.end);
}

/** `text` as a todo due on `due`; a block that is already one is unchanged. */
export function newTodo(text: string, due: IsoDate): string {
  return todoOf(text) ? text : withDue(withTodoState(text, "TODO"), due);
}

/** An open todo done, a done one TODO again; null when not a todo. */
export function toggleTodo(text: string): string | null {
  const todo = todoOf(text);
  if (!todo) return null;
  return withTodoState(text, todo.state === "DONE" ? "TODO" : "DONE");
}

/** Cycles a block's task state for Cmd/Ctrl-Enter: plain -> TODO, any open
 * state -> DONE, DONE -> plain. */
export function cycleTodo(text: string): string {
  const todo = todoOf(text);
  if (!todo) return withTodoState(text, "TODO");
  return withTodoState(text, todo.state === "DONE" ? null : "DONE");
}

/** Where the caret belongs after `before` was rewritten to `after`: moved by
 * the change in length, within the new text. */
export function caretAfterEdit(
  before: string, after: string, caret: number,
): number {
  return Math.max(0, Math.min(after.length,
    caret + (after.length - before.length)));
}
