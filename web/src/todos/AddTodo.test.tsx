import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IsoDate } from "../api/brands";
import { SyncContext } from "../sync/SyncProvider";
import { isoDateOf as iso, makeSync } from "../test-helpers";
import { recordHistory, resetHistory } from "../outline/undoManager";
import { AddTodo } from "./AddTodo";

const onAdd =
  vi.fn<(line: string, due?: IsoDate | null) => boolean>();

const tree = (canEdit = true) => (
  <SyncContext.Provider value={makeSync("connected", { canEdit })}>
    <AddTodo onAdd={onAdd} />
  </SyncContext.Provider>
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 23, 12));
  onAdd.mockReset().mockReturnValue(true);
});
afterEach(() => { vi.useRealTimers(); });

const input = () =>
  screen.getByRole<HTMLInputElement>("textbox", { name: "Add a todo" });
const type = (value: string) =>
  fireEvent.change(input(), { target: { value } });
const chip = (day: string) =>
  screen.getByRole("button", { name: `${day}, change date` });
const keep = () => screen.queryByRole("button", { name: /as text$/ });

const enter = (init: object = {}) =>
  fireEvent.keyDown(input(), { key: "Enter", keyCode: 13, ...init });

function pick(from: string, choice: string) {
  fireEvent.click(chip(from));
  const dialog = screen.getByRole("dialog", { name: "due date" });
  fireEvent.click(within(dialog).getByRole("button", { name: choice }));
}

it("Enter adds the line, clears it and keeps the focus", () => {
  render(tree());
  input().focus();
  expect(chip("Due Today")).toBeInTheDocument();
  type("call the bank");
  enter();
  expect(onAdd.mock.calls).toEqual([["call the bank", undefined]]);
  expect(input()).toHaveValue("");
  expect(input()).toHaveFocus();
});

it("shows typed date words as the chip's date, and adds with it", () => {
  render(tree());
  type("call the bank friday");
  expect(chip("Due Fri 25 Dec")).toBeInTheDocument();
  expect(input()).toHaveValue("call the bank friday");
  enter();
  expect(onAdd.mock.calls).toEqual([["call the bank", "2026-12-25"]]);
  expect(chip("Due Today")).toBeInTheDocument();
});

it.each([
  ["check on monday", "check", "on monday", "Mon 28 Dec", "2026-12-28"],
  ["call the bank by friday", "call the bank", "by friday", "Fri 25 Dec",
   "2026-12-25"],
])("%j: the chip shows every word taken from the text", (
  line, text, words, day, due) => {
  render(tree());
  type(line);
  const button = chip(`Due ${day} (${words})`);
  expect(button.textContent).toBe(`${words} · ${day}`);
  expect(keep()).toHaveAccessibleName(`Keep "${words}" as text`);
  enter();
  expect(onAdd.mock.calls).toEqual([[text, due]]);
});

it("names the day once when the words taken say it", () => {
  render(tree());
  type("send it by today");
  expect(chip("Due Today (by today)").textContent).toBe("by today");
});

it.each([
  ["turn the heating on tomorrow", "turn the heating on", "Tomorrow"],
  ["log on today", "log on", "Today"],
])("%j keeps its on", (line, text, day) => {
  render(tree());
  type(line);
  expect(chip(`Due ${day}`).textContent).toBe(day);
  enter();
  expect(onAdd.mock.calls.map(([sent]) => sent)).toEqual([text]);
});

it("× puts by back in the text with its date", () => {
  render(tree());
  type("call the bank by friday");
  fireEvent.click(keep()!);
  expect(chip("Due Today").textContent).toBe("Today");
  enter();
  expect(onAdd.mock.calls).toEqual([["call the bank by friday", undefined]]);
});

it("× keeps the words as text, also after more keys", () => {
  render(tree());
  type("enjoy the sun");
  expect(chip("Due Sun 27 Dec")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: 'Keep "sun" as text' }));
  expect(input()).toHaveFocus();
  expect(chip("Due Today")).toBeInTheDocument();
  type("enjoy the sun ");
  expect(keep()).toBeNull();
  enter();
  expect(onAdd.mock.calls).toEqual([["enjoy the sun", undefined]]);
  // The next line starts afresh.
  type("rest on sun");
  expect(keep()).toBeInTheDocument();
});

it("a picked day wins over typed words, for one line", () => {
  render(tree());
  type("enjoy the sun");
  pick("Due Sun 27 Dec", "Next week");
  expect(input()).toHaveFocus();
  expect(chip("Due Mon 28 Dec")).toBeInTheDocument();
  expect(keep()).toBeNull();
  enter();
  expect(onAdd.mock.calls).toEqual([["enjoy the sun", iso("2026-12-28")]]);
  expect(chip("Due Today")).toBeInTheDocument();
});

it("No date can be picked, before or after typing", () => {
  render(tree());
  pick("Due Today", "No date");
  type("read more");
  expect(chip("No date")).toBeInTheDocument();
  enter();
  expect(onAdd.mock.calls).toEqual([["read more", null]]);
});

it("Escape in the picker goes back to the chip, picking nothing", () => {
  render(tree());
  fireEvent.click(chip("Due Today"));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(chip("Due Today")).toHaveFocus();
});

it.each([
  ["an empty line", "", {}],
  ["spaces", "  ", {}],
  ["Enter that commits a composition", "かう", { isComposing: true }],
  // WebKit ends the composition before it sends this Enter.
  ["Safari's Enter after a composition", "かう", { keyCode: 229 }],
])("adds nothing for %s", (_, line, init) => {
  render(tree());
  type(line);
  enter(init);
  expect(onAdd).not.toHaveBeenCalled();
  expect(input()).toHaveValue(line);
});

it("a second Enter adds nothing more", () => {
  render(tree());
  type("one");
  act(() => { enter(); enter({ repeat: true }); });
  expect(onAdd.mock.calls.map(([line]) => line)).toEqual(["one"]);
});

describe("an add that was refused", () => {
  beforeEach(() => { onAdd.mockReturnValue(false); });

  it("leaves the line and its date as they were", () => {
    render(tree());
    type("call the bank friday");
    enter();
    expect(input()).toHaveValue("call the bank friday");
    expect(chip("Due Fri 25 Dec")).toBeInTheDocument();
    onAdd.mockReturnValue(true);
    enter();
    expect(onAdd.mock.calls).toEqual([
      ["call the bank", "2026-12-25"], ["call the bank", "2026-12-25"]]);
    expect(input()).toHaveValue("");
  });

  it("leaves the picked day", () => {
    render(tree());
    type("read more");
    pick("Due Today", "No date");
    enter();
    expect(chip("No date")).toBeInTheDocument();
  });

  it("leaves words kept as text", () => {
    render(tree());
    type("enjoy the sun");
    fireEvent.click(keep()!);
    enter();
    expect(keep()).toBeNull();
    expect(chip("Due Today")).toBeInTheDocument();
  });

  it("is never mixed into the next line typed", () => {
    render(tree());
    type("one");
    enter();
    onAdd.mockReturnValue(true);
    type("two");
    enter();
    expect(input()).toHaveValue("");
    enter();
    expect(onAdd.mock.calls.map(([line]) => line)).toEqual(["one", "two"]);
  });
});

it("is hidden where editing is off, and keeps what was typed", () => {
  const { rerender } = render(tree());
  type("call the bank");
  rerender(tree(false));
  expect(screen.queryByRole("textbox")).toBeNull();
  rerender(tree());
  expect(input()).toHaveValue("call the bank");
});

describe("Cmd-Z", () => {
  afterEach(() => resetHistory());
  const chord = (init: object = {}) =>
    fireEvent.keyDown(input(), { key: "z", metaKey: true, ...init });

  it("on the empty line undoes and redoes the last change", async () => {
    const replay = vi.fn(() => Promise.resolve("sent" as const));
    recordHistory({ freshAssets: [], replay });
    render(tree());
    // false: the browser's own undo is stopped
    expect(chord()).toBe(false);
    await act(() => Promise.resolve());
    expect(chord({ shiftKey: true })).toBe(false);
    expect(replay.mock.calls).toEqual([["undo"], ["redo"]]);
  });

  it("is the browser's in a line that was typed and cleared", () => {
    const replay = vi.fn(() => Promise.resolve("sent" as const));
    recordHistory({ freshAssets: [], replay });
    render(tree());
    type("call the bank");
    type("");
    expect(chord()).toBe(true);
    enter();
    expect(chord()).toBe(true);
    expect(replay).not.toHaveBeenCalled();
    type("call the bank");
    enter();
    expect(chord()).toBe(false);
    expect(replay).toHaveBeenCalledTimes(1);
  });

  it("is the browser's while the line holds text", () => {
    const replay = vi.fn(() => Promise.resolve("sent" as const));
    recordHistory({ freshAssets: [], replay });
    render(tree());
    type("call the bank");
    expect(chord()).toBe(true);
    expect(replay).not.toHaveBeenCalled();
  });
});
