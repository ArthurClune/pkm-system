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

const pending = () =>
  screen.queryAllByRole("listitem").map((li) => li.textContent);

it("shows the line as being added until the add answers", async () => {
  const slow = defer<boolean>();
  onAdd.mockReturnValueOnce(slow.promise);
  render(tree());
  type("ring Sam friday");
  await enter();
  expect(pending()).toEqual(["Adding… ring Sam friday"]);
  // Again, and with the key held down: it is not sent twice.
  await enter();
  await enter({ repeat: true });
  expect(onAdd).toHaveBeenCalledTimes(1);
  type("and buy m");
  await act(async () => { slow.resolve(true); await slow.promise; });
  expect(pending()).toEqual([]);
  expect(input()).toHaveValue("and buy m");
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
  expect(pending()).toEqual(["Adding… one"]);
  await act(async () => { first.resolve(true); await first.promise; });
  expect(pending()).toEqual([]);
  expect(input()).toHaveValue("");
});

it("a slow add that fails puts the line back as it was", async () => {
  const slow = defer<boolean>();
  onAdd.mockReturnValueOnce(slow.promise);
  render(tree());
  type("call the bank friday");
  await enter();
  await act(async () => { slow.resolve(false); await slow.promise; });
  expect(pending()).toEqual([]);
  expect(input()).toHaveValue("call the bank friday");
  expect(chip("Due Fri 25 Dec")).toBeInTheDocument();
});

it("a line that fails while another is typed stays in view, then returns",
  async () => {
    const first = defer<boolean>();
    onAdd.mockReturnValueOnce(first.promise);
    render(tree());
    type("one");
    await enter();
    type("two");
    await act(async () => { first.resolve(false); await first.promise; });
    expect(input()).toHaveValue("two");
    expect(pending()).toEqual(["Not added, comes back after this one: one"]);
    // A held Enter must not send the one that comes back.
    await enter();
    await enter({ repeat: true });
    expect(input()).toHaveValue("one");
    expect(onAdd.mock.calls.map(([line]) => line)).toEqual(["one", "two"]);
  });

it("is hidden where editing is off, and keeps what was typed", () => {
  const { rerender } = render(tree());
  type("call the bank");
  rerender(tree(false));
  expect(screen.queryByRole("textbox")).toBeNull();
  rerender(tree());
  expect(input()).toHaveValue("call the bank");
});
