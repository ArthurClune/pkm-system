import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { uidOf } from "../test-helpers";
import { useRowFocus } from "./useRowFocus";

const UIDS = ["tuid-a", "tuid-b", "tuid-c"].map(uidOf);
let outside: HTMLButtonElement;

beforeEach(() => {
  outside = document.createElement("button");
  document.body.append(outside);
});
afterEach(() => { outside.remove(); });

/** `moved` rows are in a list of their own. */
function List({ gone = [], moved = [] }: {
  gone?: readonly string[]; moved?: readonly string[];
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const { pageProps, rowProps } = useRowFocus(heading);
  const uids = UIDS.filter((uid) => !gone.includes(uid));
  const rows = (some: typeof uids) => (
    <ul>
      {some.map((uid) => (
        <li key={uid} {...rowProps(uid, uids)}>
          <input type="checkbox" className="todo-checkbox" aria-label={uid} />
          <span className="todo-topic">
            <button type="button">{`topic of ${uid}`}</button>
          </span>
          <span className="todo-row-page"><a href="#x">{`page of ${uid}`}</a></span>
        </li>
      ))}
    </ul>
  );
  return (
    <article {...pageProps}>
      <h1 ref={heading} tabIndex={-1}>List</h1>
      {rows(uids.filter((uid) => !moved.includes(uid)))}
      {rows(uids.filter((uid) => moved.includes(uid)))}
    </article>
  );
}

const box = (name: string) => screen.getByRole("checkbox", { name });
const focus = (el: HTMLElement) => act(() => { el.focus(); });

it.each([
  ["link", "page of tuid-a"], ["button", "topic of tuid-a"],
])("goes with a row that moved, to the same %s", (role, name) => {
  const { rerender } = render(<List />);
  focus(screen.getByRole(role, { name }));
  rerender(<List moved={["tuid-a"]} />);
  expect(screen.getByRole(role, { name })).toHaveFocus();
  rerender(<List />);
  expect(screen.getByRole(role, { name })).toHaveFocus();
});

it("goes to the next row still listed when the row left", () => {
  const { rerender } = render(<List />);
  focus(box("tuid-a"));
  rerender(<List gone={["tuid-a", "tuid-b"]} />);
  expect(box("tuid-c")).toHaveFocus();
});

it("goes to the fallback when no later row is left", () => {
  const { rerender } = render(<List />);
  focus(box("tuid-c"));
  rerender(<List gone={["tuid-c"]} />);
  expect(screen.getByRole("heading")).toHaveFocus();
});

it("takes focus from nothing else, then or later", () => {
  const { rerender } = render(<List />);
  focus(box("tuid-a"));
  focus(outside);
  rerender(<List gone={["tuid-a"]} />);
  expect(outside).toHaveFocus();
  act(() => { outside.blur(); });
  rerender(<List gone={["tuid-a", "tuid-b"]} />);
  expect(document.body).toHaveFocus();
});

it("is for the keyboard, also on a control that was clicked", () => {
  const { rerender } = render(<List />);
  fireEvent.pointerDown(box("tuid-a"));
  focus(box("tuid-a"));
  rerender(<List moved={["tuid-a"]} />);
  expect(document.body).toHaveFocus();

  fireEvent.pointerDown(box("tuid-b"));
  focus(box("tuid-b"));
  fireEvent.keyDown(box("tuid-b"), { key: " " });
  rerender(<List moved={["tuid-a", "tuid-b"]} />);
  expect(box("tuid-b")).toHaveFocus();
});
