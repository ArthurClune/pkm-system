import { fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { expect, it } from "vitest";
import { uidOf } from "../test-helpers";
import { ROW_ATTR, useRowFocus } from "./useRowFocus";

const UIDS = ["tuid-a", "tuid-b", "tuid-c"].map(uidOf);
const outside = document.createElement("button");

/** Rows whose tick takes `gone` off the list; `steal` focuses elsewhere
 * first. */
function List({ gone, steal = false }: {
  gone: readonly string[]; steal?: boolean;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const { listProps, follow } = useRowFocus(heading);
  const [uids, setUids] = useState(UIDS);
  return (
    <>
      <h1 ref={heading} tabIndex={-1}>List</h1>
      <div {...listProps}>
        {uids.map((uid, i) => (
          <div key={uid} {...{ [ROW_ATTR]: uid }}>
            <input type="checkbox" className="todo-checkbox" aria-label={uid}
                   onChange={() => {
                     follow(uids.slice(i), "toggle");
                     if (steal) outside.focus();
                     setUids(uids.filter((u) => !gone.includes(u)));
                   }} />
          </div>
        ))}
      </div>
    </>
  );
}

const box = (name: string) => screen.getByRole("checkbox", { name });

function tick(name: string) {
  box(name).focus();
  fireEvent.keyDown(box(name), { key: " " });
  fireEvent.click(box(name));
}

it("goes to the next row still listed when the row left", () => {
  render(<List gone={["tuid-a", "tuid-b"]} />);
  tick("tuid-a");
  expect(box("tuid-c")).toHaveFocus();
});

it("goes to the fallback when no later row is left", () => {
  render(<List gone={["tuid-c"]} />);
  tick("tuid-c");
  expect(screen.getByRole("heading")).toHaveFocus();
});

it("takes focus from nothing else", () => {
  document.body.append(outside);
  render(<List gone={["tuid-a"]} steal />);
  tick("tuid-a");
  expect(outside).toHaveFocus();
  outside.remove();
});
