import { describe, expect, test } from "vitest";
// The server writes it (pkm.todo_parity_dump) from pkm.todo.
import fixture from "../../../shared/fixtures/todo_parity.json";
import { isoDateOf } from "../test-mint";
import type { TodoState } from "./scan";
import {
  caretAfterEdit, cycleTodo, newTodo, todoOf, toggleTodo,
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
  expect(cycleTodo("{{DOING}} x", D)).toBe("{{DONE}} x");
  expect(cycleTodo("{{DOING | due: 2026-01-01}} x", D))
    .toBe("{{DONE | due: 2026-01-01}} x");
  expect(cycleTodo("> {{WAITING | due: 2026-12-25}} x", D))
    .toBe("> {{DONE | due: 2026-12-25}} x");
});

describe("caretAfterEdit", () => {
  const D25 = "{{TODO | due: 2026-12-25}}";

  test.each([
    ["plain to TODO, mid-text", "a^b", "{{TODO}} a^b"],
    ["plain to TODO, before the quote prefix", "^> x", "> {{TODO}} ^x"],
    ["plain to TODO, inside the quote prefix", ">^ x", "> {{TODO}} ^x"],
    ["plain to TODO, after the quote prefix", "> ^x", "> {{TODO}} ^x"],
    ["date set, before the marker", "^{{TODO}} x", `${D25} ^x`],
    ["date set, inside the marker", "> {{TODO}^} x", `> ${D25} ^x`],
    ["date set, right after the marker", "{{TODO}}^ x", `${D25}^ x`],
    ["date set, inside a bracketed marker", "{{[[TODO]^]}} x",
     "{{[[TODO]] | due: 2026-12-25}} ^x"],
    ["date set, no space after the marker", "{{TO^DO}}x", `${D25}^x`],
    ["date cleared, in the text", `${D25} ab^c`, "{{TODO}} ab^c"],
    ["TODO to DONE, inside the marker", "{{TO^DO}} x", "{{DONE}} ^x"],
    ["DONE to plain, inside the marker", "{{DO^NE}} ab", "^ab"],
    ["DONE to plain, inside a quoted marker", "> {{DO^NE}} ab", "> ^ab"],
    ["DONE to plain, right after the marker", "> {{DONE}}^ ab", "> ^ab"],
    ["DONE to plain, in the text", "{{DONE}} a^b", "a^b"],
  ])("%s", (_name, from, to) => { // "^" marks the caret
    expect(caretAfterEdit(from.replace("^", ""), to.replace("^", ""),
      from.indexOf("^"))).toBe(to.indexOf("^"));
  });

  test("never lands past the end of the new text", () => {
    expect(caretAfterEdit("abcd", "ab", 9)).toBe(2);
  });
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

test("code at the start of a block is never a marker", () => {
  expect(toggleTodo("`{{TODO}}` x")).toBeNull();
  expect(todoOf("`{{TODO}}` x")).toBeNull();
});

test("cycleTodo cycles plain -> TODO due today -> DONE -> plain", () => {
  expect(cycleTodo("buy milk", D))
    .toBe("{{TODO | due: 2026-12-25}} buy milk");
  expect(cycleTodo("{{TODO}} x", D)).toBe("{{DONE}} x");
  expect(cycleTodo("{{DONE | due: 2026-01-01}} x", D)).toBe("x");
});

test("cycleTodo preserves an exact quote prefix at every step", () => {
  expect(cycleTodo("> quoted task", D))
    .toBe("> {{TODO | due: 2026-12-25}} quoted task");
  expect(cycleTodo("> {{TODO}} quoted task", D))
    .toBe("> {{DONE}} quoted task");
  expect(cycleTodo("> {{DONE}} quoted task", D)).toBe("> quoted task");
});

test("cycleTodo preserves the bracket variant from TODO to DONE", () => {
  expect(cycleTodo("{{[[TODO]]}} buy milk", D)).toBe("{{[[DONE]]}} buy milk");
});

test("cycleTodo strips a bracket-variant DONE marker back to plain", () => {
  expect(cycleTodo("{{[[DONE]]}} buy milk", D)).toBe("buy milk");
});

test("cycleTodo on an empty string produces a dated TODO marker", () => {
  expect(cycleTodo("", D)).toBe("{{TODO | due: 2026-12-25}} ");
});

test("cycleTodo strips a DONE marker with no trailing space", () => {
  expect(cycleTodo("{{DONE}}buy milk", D)).toBe("buy milk");
});
