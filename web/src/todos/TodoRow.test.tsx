import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarContext } from "../contexts";
import { SyncContext } from "../sync/SyncProvider";
import { canonicalTitleOf, makeSync, uidOf } from "../test-helpers";
import { TodoRow } from "./TodoRow";
import type { TodoChange } from "./todoWrites";

const onChange = vi.fn<(change: TodoChange) => void>();
const openInSidebar = vi.fn();

const row = (text: string, canEdit = true) => (
  <SyncContext.Provider value={makeSync("connected", { canEdit })}>
    <SidebarContext.Provider value={{ openInSidebar }}>
      <MemoryRouter>
        <TodoRow onChange={onChange} entry={{
          uid: uidOf("tuid-a"), text, page_title: canonicalTitleOf("Ops/Home"),
          created_at: 1, updated_at: 1,
        }}><button>Tomorrow</button></TodoRow>
      </MemoryRouter>
    </SidebarContext.Provider>
  </SyncContext.Provider>
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 23, 12));
  onChange.mockReset();
  openInSidebar.mockReset();
});
afterEach(() => { vi.useRealTimers(); });

const DATED = "> {{TODO | due: 2026-12-25}} ring **Sam**";

it("shows the block's own text, its page and what the list adds", () => {
  const { container } = render(row(DATED));
  expect(container.textContent).not.toContain(">");
  expect(screen.getByText("Sam").tagName).toBe("STRONG");
  expect(screen.getByRole("checkbox", { name: "TODO" })).not.toBeChecked();
  expect(screen.getByRole("link", { name: "Ops/Home" }))
    .toHaveAttribute("href", "/page/Ops/Home#tuid-a");
  expect(screen.getByText("written in")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Tomorrow" })).toBeInTheDocument();
});

it("the checkbox and the chip ask for the change, once each", () => {
  render(row(DATED));
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(
    screen.getByRole("button", { name: "Due Fri 25 Dec, change date" }));
  const dialog = screen.getByRole("dialog", { name: "due date" });
  fireEvent.click(within(dialog).getByRole("button", { name: "No date" }));
  expect(onChange.mock.calls)
    .toEqual([[{ kind: "toggle" }], [{ kind: "due", due: null }]]);
});

it("a quoted todo has the row's own checkbox and date, not a quote's", () => {
  const { container } = render(row(DATED.replace("TODO", "DONE")));
  expect(container.querySelector(".todo-row.done > input[type=checkbox]"))
    .toBeChecked();
  expect(container.querySelector(".todo-row-when .todo-due")).not.toBeNull();
  expect(container.querySelector(".quote")).toBeNull();
});

it("both are plain where editing is off", () => {
  const { container } = render(row(DATED, false));
  expect(screen.getByRole("checkbox")).toBeDisabled();
  expect(container.querySelector(".todo-due")?.tagName).toBe("SPAN");
  expect(screen.queryByRole("button", { name: /change date/ })).toBeNull();
});

it("shift-click on the page opens it in the sidebar at the block", () => {
  render(row(DATED));
  fireEvent.click(screen.getByRole("link", { name: "Ops/Home" }),
                  { shiftKey: true });
  expect(openInSidebar.mock.calls).toEqual([["Ops/Home", "tuid-a", undefined]]);
});

it("media is a label, as in a table cell", () => {
  const { container } = render(
    row("{{TODO}} read ![scan](https://example.com/scan.png)"));
  expect(container.querySelector("img")).toBeNull();
  expect(screen.getByRole("button", { name: "Open image full screen: scan" }))
    .toBeInTheDocument();
});
