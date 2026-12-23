import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IsoDate } from "../api/brands";
import { SyncContext } from "../sync/SyncProvider";
import { defer, isoDateOf as iso, makeSync } from "../test-helpers";
import { AddTodo } from "./AddTodo";

const onAdd =
  vi.fn<(line: string, due?: IsoDate | null) => Promise<boolean>>();

const tree = (canEdit = true) => (
  <SyncContext.Provider value={makeSync("connected", { canEdit })}>
    <AddTodo onAdd={onAdd} />
  </SyncContext.Provider>
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 23, 12));
  onAdd.mockReset().mockResolvedValue(true);
});
afterEach(() => { vi.useRealTimers(); });

const input = () =>
  screen.getByRole<HTMLInputElement>("textbox", { name: "Add a todo" });
const type = (value: string) =>
  fireEvent.change(input(), { target: { value } });
const chip = (day: string) =>
  screen.getByRole("button", { name: `${day}, change date` });
const keep = () => screen.queryByRole("button", { name: /as text$/ });

/** Presses Enter and lets the add answer. */
const enter = (init: object = {}) => act(async () => {
  fireEvent.keyDown(input(), { key: "Enter", keyCode: 13, ...init });
  await Promise.resolve();
});

function pick(from: string, choice: string) {
  fireEvent.click(chip(from));
  const dialog = screen.getByRole("dialog", { name: "due date" });
  fireEvent.click(within(dialog).getByRole("button", { name: choice }));
}

it("Enter adds the line, clears it and keeps the focus", async () => {
  render(tree());
  input().focus();
  expect(chip("Due Today")).toBeInTheDocument();
  type("call the bank");
  await enter();
  expect(onAdd.mock.calls).toEqual([["call the bank", undefined]]);
  expect(input()).toHaveValue("");
  expect(input()).toHaveFocus();
});

it("shows typed date words as the chip's date, and adds with it", async () => {
  render(tree());
  type("call the bank friday");
  expect(chip("Due Fri 25 Dec")).toBeInTheDocument();
  expect(input()).toHaveValue("call the bank friday");
  await enter();
  expect(onAdd.mock.calls).toEqual([["call the bank", "2026-12-25"]]);
  expect(chip("Due Today")).toBeInTheDocument();
});

it("× keeps the words as text, also after more keys", async () => {
  render(tree());
  type("enjoy the sun");
  expect(chip("Due Sun 27 Dec")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: 'Keep "sun" as text' }));
  expect(input()).toHaveFocus();
  expect(chip("Due Today")).toBeInTheDocument();
  type("enjoy the sun ");
  expect(keep()).toBeNull();
  await enter();
  expect(onAdd.mock.calls).toEqual([["enjoy the sun", undefined]]);
  // The next line starts afresh.
  type("rest on sun");
  expect(keep()).toBeInTheDocument();
});

it("a picked day wins over typed words, for one line", async () => {
  render(tree());
  type("enjoy the sun");
  pick("Due Sun 27 Dec", "Next week");
  expect(input()).toHaveFocus();
  expect(chip("Due Mon 28 Dec")).toBeInTheDocument();
  expect(keep()).toBeNull();
  await enter();
  expect(onAdd.mock.calls).toEqual([["enjoy the sun", iso("2026-12-28")]]);
  expect(chip("Due Today")).toBeInTheDocument();
});

it("No date can be picked, before or after typing", async () => {
  render(tree());
  pick("Due Today", "No date");
  type("read more");
  expect(chip("No date")).toBeInTheDocument();
  await enter();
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
])("adds nothing for %s", async (_, line, init) => {
  render(tree());
  type(line);
  await enter(init);
  expect(onAdd).not.toHaveBeenCalled();
  expect(input()).toHaveValue(line);
});

it("two lines added before the first answers are both sent", async () => {
  const first = defer<boolean>();
  onAdd.mockReturnValueOnce(first.promise);
  render(tree());
  type("one");
  await enter();
  type("two");
  await enter();
  expect(onAdd.mock.calls.map(([line]) => line)).toEqual(["one", "two"]);
  await act(async () => { first.resolve(true); await first.promise; });
  expect(input()).toHaveValue("");
});

it("a failed add puts the line back as it was", async () => {
  onAdd.mockResolvedValue(false);
  render(tree());
  type("call the bank friday");
  await enter();
  expect(input()).toHaveValue("call the bank friday");
  expect(chip("Due Fri 25 Dec")).toBeInTheDocument();
});

it("a line that fails late waits for the one being typed", async () => {
  const first = defer<boolean>();
  onAdd.mockReturnValueOnce(first.promise);
  render(tree());
  type("one");
  await enter();
  type("two");
  await act(async () => { first.resolve(false); await first.promise; });
  expect(input()).toHaveValue("two");
  await enter();
  expect(input()).toHaveValue("one");
});

it("is hidden where editing is off, and keeps what was typed", () => {
  const { rerender } = render(tree());
  type("call the bank");
  rerender(tree(false));
  expect(screen.queryByRole("textbox")).toBeNull();
  rerender(tree());
  expect(input()).toHaveValue("call the bank");
});
