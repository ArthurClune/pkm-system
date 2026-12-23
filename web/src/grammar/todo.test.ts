import { expect, test } from "vitest";
// The server writes it (pkm.todo_parity_dump) from pkm.todo.
import fixture from "../../../shared/fixtures/todo_parity.json";
import { isoDateOf } from "../test-mint";
import type { TodoState } from "./scan";
import {
  caretAfterEdit, cycleTodo, hasTodoMarker, newTodo, todoOf, toggleTodo,
  withDue, withTodoState,
} from "./todo";

const D = isoDateOf("2026-12-25");
const STATES: readonly TodoState[] = ["TODO", "DOING", "WAITING", "DONE"];

test.each(fixture.cases)("reads and writes $text as the server does", (c) => {
  const marker = todoOf(c.text);
  expect(marker?.state ?? null).toBe(c.state);
  expect(marker?.due ?? null).toBe(c.due);
  for (const state of STATES) {
    expect(withTodoState(c.text, state), state).toBe(c.with_state[state]);
  }
  expect(withTodoState(c.text, null)).toBe(c.with_state.plain);
  expect(withDue(c.text, D)).toBe(c.with_due);
  expect(withDue(c.text, null)).toBe(c.without_due);
});

test("newTodo marks plain text as due, and leaves a todo alone", () => {
  expect(newTodo("buy milk", D)).toBe("{{TODO | due: 2026-12-25}} buy milk");
  expect(newTodo("> buy milk", D))
    .toBe("> {{TODO | due: 2026-12-25}} buy milk");
  expect(newTodo("{{DONE}} x", D)).toBe("{{DONE}} x");
  expect(newTodo("> {{DOING}} x", D)).toBe("> {{DOING}} x");
});

test("toggleTodo sends any open state to DONE, keeping the date", () => {
  expect(toggleTodo("{{WAITING | due: 2026-12-25}} x"))
    .toBe("{{DONE | due: 2026-12-25}} x");
  expect(toggleTodo("> {{DOING}} x")).toBe("> {{DONE}} x");
  expect(toggleTodo("{{DONE | due: 2026-12-25}} x"))
    .toBe("{{TODO | due: 2026-12-25}} x");
});

test("cycleTodo sends an open state to DONE rather than stripping it", () => {
  expect(cycleTodo("{{DOING}} x")).toBe("{{DONE}} x");
  expect(cycleTodo("> {{WAITING | due: 2026-12-25}} x"))
    .toBe("> {{DONE | due: 2026-12-25}} x");
});

test("caretAfterEdit shifts by the length change, clamped to the text", () => {
  expect(caretAfterEdit("ab", "{{TODO}} ab", 1)).toBe(10);
  expect(caretAfterEdit("{{DONE}} ab", "ab", 3)).toBe(0);
  expect(caretAfterEdit("{{DONE}} ab", "ab", 11)).toBe(2);
  expect(caretAfterEdit("abcd", "ab", 9)).toBe(2);
});

test("flips TODO to DONE and back, preserving the bracket variant", () => {
  expect(toggleTodo("{{[[TODO]]}} buy milk")).toBe("{{[[DONE]]}} buy milk");
  expect(toggleTodo("{{[[DONE]]}} buy milk")).toBe("{{[[TODO]]}} buy milk");
  expect(toggleTodo("{{TODO}} short form")).toBe("{{DONE}} short form");
});

test("mixed-bracket leniencies are echoed back as-is", () => {
  // The tokenizer accepts these independently (a deliberate leniency);
  // Roam never emits them, but a toggle must not corrupt them.
  expect(toggleTodo("{{[[TODO}} x")).toBe("{{[[DONE}} x");
  expect(toggleTodo("{{TODO]]}} x")).toBe("{{DONE]]}} x");
});

test("returns null when the block has no leading marker", () => {
  expect(toggleTodo("no marker {{[[TODO]]}} not at start")).toBeNull();
  expect(toggleTodo("plain")).toBeNull();
});

test("flips a leading marker inside an exact-prefix quote", () => {
  expect(toggleTodo("> {{[[TODO]]}} quoted task"))
    .toBe("> {{[[DONE]]}} quoted task");
  expect(toggleTodo("> {{DONE}} quoted task"))
    .toBe("> {{TODO}} quoted task");
});

test("double toggle is byte-identical for every spelling and quote prefix", () => {
  const spellings = [
    "{{TODO}} x", "{{DONE}} x",
    "{{[[TODO]]}} x", "{{[[DONE]]}} x",
    "{{[[TODO}} x", "{{TODO]]}} x",
    "{{TODO}}", "{{TODO}}  two spaces",
  ];
  for (const text of spellings) {
    expect(toggleTodo(toggleTodo(text)!)).toBe(text);
    expect(toggleTodo(toggleTodo("> " + text)!)).toBe("> " + text);
  }
});

test("hasTodoMarker detects only a block-start marker (no quote prefix)", () => {
  expect(hasTodoMarker("{{TODO}} x")).toBe(true);
  expect(hasTodoMarker("{{[[DONE]]}}")).toBe(true);
  expect(hasTodoMarker("> {{TODO}} x")).toBe(false);
  expect(hasTodoMarker(" {{TODO}} x")).toBe(false);
  expect(hasTodoMarker("plain")).toBe(false);
});

test("code at the start of a block is never a marker", () => {
  expect(toggleTodo("`{{TODO}}` x")).toBeNull();
  expect(hasTodoMarker("`{{TODO}}` x")).toBe(false);
});

test("cycleTodo cycles plain -> TODO -> DONE -> plain", () => {
  expect(cycleTodo("buy milk")).toBe("{{TODO}} buy milk");
  expect(cycleTodo("{{TODO}} buy milk")).toBe("{{DONE}} buy milk");
  expect(cycleTodo("{{DONE}} buy milk")).toBe("buy milk");
});

test("cycleTodo preserves an exact quote prefix at every step", () => {
  expect(cycleTodo("> quoted task")).toBe("> {{TODO}} quoted task");
  expect(cycleTodo("> {{TODO}} quoted task")).toBe("> {{DONE}} quoted task");
  expect(cycleTodo("> {{DONE}} quoted task")).toBe("> quoted task");
});

test("cycleTodo preserves the bracket variant from plain to TODO to DONE", () => {
  expect(cycleTodo("{{[[TODO]]}} buy milk")).toBe("{{[[DONE]]}} buy milk");
});

test("cycleTodo strips a bracket-variant DONE marker back to plain", () => {
  expect(cycleTodo("{{[[DONE]]}} buy milk")).toBe("buy milk");
});

test("cycleTodo on an empty string produces a bare TODO marker", () => {
  expect(cycleTodo("")).toBe("{{TODO}} ");
});

test("cycleTodo strips a DONE marker with no trailing space", () => {
  expect(cycleTodo("{{DONE}}buy milk")).toBe("buy milk");
});
