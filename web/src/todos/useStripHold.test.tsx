import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CellTextarea } from "../tables/CellTextarea";
import { editorGone, leaveEditor, useStripHold } from "./useStripHold";

let seen: boolean[];
function Probe() {
  seen.push(useStripHold());
  return null;
}

const editors: HTMLTextAreaElement[] = [];
const wait = () => act(() => vi.advanceTimersByTimeAsync(0));

beforeEach(() => {
  vi.useFakeTimers();
  seen = [];
  for (const name of ["block-input", "block-input", "cell-editor"]) {
    const el = document.createElement("textarea");
    el.className = name;
    document.body.append(el);
    editors.push(el);
  }
});
afterEach(() => {
  editors.splice(0).forEach((el) => el.remove());
  vi.useRealTimers();
});

it("holds with a block or a cell open, also one open from the start",
  async () => {
    for (const el of editors) {
      el.focus();
      const { unmount } = render(<Probe />);
      expect(seen.at(-1)).toBe(true);
      act(() => { el.blur(); });
      await wait();
      expect(seen.at(-1)).toBe(false);
      act(() => { el.focus(); });
      expect(seen.at(-1)).toBe(true);
      unmount();
    }
  });

it("goes on without a break from one block to the next", async () => {
  editors[0].focus();
  render(<Probe />);
  // Enter: the old editor goes before the new one takes the focus.
  act(() => { editors[0].blur(); });
  act(() => { editors[1].focus(); });
  await wait();
  expect(seen).not.toContain(false);
});

it("ends when the editor is taken off the page", async () => {
  editors[0].focus();
  render(<Probe />);
  act(() => { editors[0].remove(); });
  act(editorGone);
  await wait();
  expect(seen.at(-1)).toBe(false);
});

it("ends when a cell's editor is taken off the page", async () => {
  const nothing = () => undefined;
  const { rerender } = render(<>
    <Probe />
    <CellTextarea label="cell" draft="" onDraft={nothing} onCommit={nothing}
                  onCancel={nothing} onTab={nothing} onOutside={nothing} />
  </>);
  expect(seen.at(-1)).toBe(true);
  rerender(<Probe />);
  await wait();
  expect(seen.at(-1)).toBe(false);
});

it("ends when told to leave the editor, and only an editor", async () => {
  editors[0].focus();
  render(<Probe />);
  act(leaveEditor);
  await wait();
  expect(seen.at(-1)).toBe(false);
  const button = document.createElement("button");
  document.body.append(button);
  button.focus();
  leaveEditor();
  expect(button).toHaveFocus();
  button.remove();
});
