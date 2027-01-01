import { act, createEvent, fireEvent, render, screen,
         waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, test, vi } from "vitest";
import { SidebarContext } from "../contexts";
import { titleForDate } from "../replica/daily";
import { block, orderIdxOf, stubFetch } from "../test-helpers";
import type { OutlineHandlers } from "../outline/handlers";
import { imeClock } from "../outline/useBlockDraft";
import { BlockInput } from "./BlockInput";

function handlers(): OutlineHandlers {
  return {
    onFocusBlock: vi.fn(), onBlurBlock: vi.fn(), onDraftStart: vi.fn(() => true),
    onDraftChange: vi.fn(), onFlushDraft: vi.fn(() => true),
    pendingDraft: vi.fn(() => null), onInputUnmount: vi.fn(),
    subscribeDraftEnd: vi.fn(() => () => {}),
    onSplit: vi.fn(), onIndent: vi.fn(), onOutdent: vi.fn(),
    onMoveSubtreeUp: vi.fn(), onMoveSubtreeDown: vi.fn(),
    onBackspaceAtStart: vi.fn(),
    onArrow: vi.fn(), onToggleCollapsed: vi.fn(), onSetHeading: vi.fn(),
    onSetViewType: vi.fn(),
    onToggleTodo: vi.fn(), onSetText: vi.fn(), onEditInBlock: vi.fn(() => false),
    onFiles: vi.fn(() => Promise.resolve(false)),
    onGoodlinks: vi.fn(), onCopyNotice: vi.fn(), onLinkLocalFile: vi.fn(), onPasteOutline: vi.fn(),
    onStartBlockSelection: vi.fn(), onSelectBlock: vi.fn(),
    onExtendBlockSelection: vi.fn(),
    onClearBlockSelection: vi.fn(), onDragStartBlock: vi.fn(),
    onIndentSelection: vi.fn(), onOutdentSelection: vi.fn(),
    onMoveSelectionUp: vi.fn(), onMoveSelectionDown: vi.fn(),
    onDeleteBlockSelection: vi.fn(), onRefusedEdit: vi.fn(),
    onUndo: vi.fn(() => true), onRedo: vi.fn(() => true),
  };
}

/** Fixes the day a new todo is due, leaving timers real. */
function freezeToday() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 25));
}
afterEach(() => { vi.useRealTimers(); });

const NODE = block("tuid-u1", "hello [[World]]", { order_idx: orderIdxOf(0) });

function inputElement(
  h: OutlineHandlers,
  node = NODE,
  cursor = 0,
  readOnly = false,
) {
  return (
    <MemoryRouter>
      <BlockInput
        node={node}
        cursor={cursor}
        handlers={h}
        readOnly={readOnly}
        onRequestUpload={vi.fn()}
        onRequestLocalFile={vi.fn()}
      />
    </MemoryRouter>
  );
}

function mount(
  h: OutlineHandlers,
  cursor = 0,
  readOnly = false,
  node = NODE,
) {
  return render(inputElement(h, node, cursor, readOnly));
}

function focusedTextarea(): HTMLTextAreaElement {
  return screen.getByRole("textbox") as HTMLTextAreaElement;
}

test("the focused block is a textarea with the raw markdown", () => {
  mount(handlers(), 5);
  const ta = focusedTextarea();
  expect(ta.value).toBe("hello [[World]]");
  expect(document.activeElement).toBe(ta);
  expect(ta.selectionStart).toBe(5);
});

test.each([
  [1, "heading-1"],
  [2, "heading-2"],
  [3, "heading-3"],
] as const)("a focused heading %i retains the %s typography class",
            (heading, className) => {
  const h = handlers();
  mount(h, 0, false, block("heading", "Heading", { heading }));

  expect(focusedTextarea()).toHaveClass("block-input", className);
});

test("a focused plain-text block keeps block-input and omits heading classes", () => {
  const h = handlers();
  mount(h, 0, false, block("tuid-plain", "Heading", { heading: null }));

  const ta = focusedTextarea();
  expect(ta).toHaveClass("block-input");
  expect(ta).not.toHaveClass("heading-1");
  expect(ta).not.toHaveClass("heading-2");
  expect(ta).not.toHaveClass("heading-3");
});

test("a block that is wholly a code fence edits in the code font", () => {
  mount(handlers(), 0, false, block("tuid-code", "```\nx  = 1\nyy = 2\n```"));
  expect(focusedTextarea()).toHaveClass("block-input", "code-input");
});

test("the code font follows the draft as the fence closes and opens", () => {
  mount(handlers(), 0, false, block("tuid-code", "```\nx"));
  const ta = focusedTextarea();
  expect(ta).not.toHaveClass("code-input");
  fireEvent.change(ta, { target: { value: "```\nx\n```" } });
  expect(ta).toHaveClass("code-input");
  fireEvent.change(ta, { target: { value: "see\n```\nx\n```" } });
  expect(ta).not.toHaveClass("code-input");
});

test("typing reports the draft", () => {
  const h = handlers();
  mount(h, 0);
  fireEvent.change(focusedTextarea(), { target: { value: "hi" } });
  expect(h.onDraftChange).toHaveBeenCalledWith("tuid-u1", "hi");
});

test("the first edit of a clean draft reports the text it was typed over", () => {
  const h = handlers();
  // The outline's pending draft: the textarea is dirty while there is one.
  let pending: string | null = null;
  vi.mocked(h.onDraftChange).mockImplementation((_, text) => { pending = text; });
  vi.mocked(h.pendingDraft).mockImplementation(() =>
    pending === null ? null : { text: pending, selection: null });
  const { rerender } = mount(h, 0);
  fireEvent.change(focusedTextarea(), { target: { value: "hi" } });
  fireEvent.change(focusedTextarea(), { target: { value: "hi!" } });
  expect(h.onDraftStart).toHaveBeenCalledTimes(1);
  expect(h.onDraftStart).toHaveBeenCalledWith("tuid-u1", "hello [[World]]");
  expect(vi.mocked(h.onDraftStart).mock.invocationCallOrder[0])
    .toBeLessThan(vi.mocked(h.onDraftChange).mock.invocationCallOrder[0]);
  // The draft flushes and the tree catches up, so the next edit starts a
  // new draft typed over the committed text.
  pending = null;
  rerender(inputElement(h, { ...NODE, text: "hi!" }));
  fireEvent.change(focusedTextarea(), { target: { value: "hi!?" } });
  expect(h.onDraftStart).toHaveBeenCalledTimes(2);
  expect(h.onDraftStart).toHaveBeenLastCalledWith("tuid-u1", "hi!");
});

test("a typed change the outline would not record as a draft is not shown", () => {
  const h = handlers();
  vi.mocked(h.onDraftStart).mockReturnValue(false);
  mount(h, 0);
  fireEvent.change(focusedTextarea(), { target: { value: "hi" } });
  expect(focusedTextarea()).toHaveValue("hello [[World]]");
  expect(h.onDraftChange).not.toHaveBeenCalled();
});

test("a key edit the outline would not record as a draft changes nothing", () => {
  const h = handlers();
  vi.mocked(h.onDraftStart).mockReturnValue(false);
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(0, 0);
  fireEvent.keyDown(ta, { key: "[" });
  expect(ta).toHaveValue("hello [[World]]");
  expect(h.onDraftChange).not.toHaveBeenCalled();
});

test("a textarea mounting over a pending draft shows it and keeps its base", () => {
  const h = handlers();
  vi.mocked(h.pendingDraft).mockImplementation((uid) => (uid === "tuid-u1"
    ? { text: "draft text", selection: { start: 2, end: 5 } } : null));
  const { rerender } = mount(h, 0);
  expect(focusedTextarea().value).toBe("draft text");
  expect(focusedTextarea().selectionStart).toBe(2);
  expect(focusedTextarea().selectionEnd).toBe(5);
  // Dirty from the start: a tree change does not replace it.
  rerender(inputElement(h, { ...NODE, text: "remote" }));
  expect(focusedTextarea().value).toBe("draft text");
  // Its first edit starts no new draft, so the pending draft keeps its base.
  fireEvent.change(focusedTextarea(), { target: { value: "draft text!" } });
  expect(h.onDraftStart).not.toHaveBeenCalled();
  expect(h.onDraftChange).toHaveBeenCalledWith("tuid-u1", "draft text!");
});

test("a resumed draft with no recorded selection puts the caret at its end", () => {
  const h = handlers();
  vi.mocked(h.pendingDraft).mockReturnValue(
    { text: "draft text", selection: null });
  mount(h, 3);
  expect(focusedTextarea().selectionStart).toBe("draft text".length);
  expect(focusedTextarea().selectionEnd).toBe("draft text".length);
});

test("an unmounting textarea reports its selection", () => {
  const h = handlers();
  const { unmount } = mount(h, 0);
  focusedTextarea().setSelectionRange(3, 6);
  unmount();
  expect(h.onInputUnmount).toHaveBeenCalledWith("tuid-u1", 3, 6);
});

test("keyboard map dispatches to the right handlers", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(3, 3);
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onSplit).toHaveBeenCalledWith("tuid-u1", 3);
  fireEvent.keyDown(ta, { key: "Tab" });
  expect(h.onIndent).toHaveBeenCalledWith("tuid-u1");
  fireEvent.keyDown(ta, { key: "Tab", shiftKey: true });
  expect(h.onOutdent).toHaveBeenCalledWith("tuid-u1");
  fireEvent.keyDown(ta, { key: "ArrowUp", shiftKey: true, metaKey: true });
  expect(h.onMoveSubtreeUp).toHaveBeenCalledWith("tuid-u1");
  fireEvent.keyDown(ta, { key: "ArrowDown", shiftKey: true, metaKey: true });
  expect(h.onMoveSubtreeDown).toHaveBeenCalledWith("tuid-u1");
  fireEvent.keyDown(ta, { key: "ArrowUp" }); // single-line: crosses up
  expect(h.onArrow).toHaveBeenCalledWith("tuid-u1", "up");
  ta.setSelectionRange(0, 0);
  fireEvent.keyDown(ta, { key: "Backspace" });
  expect(h.onBackspaceAtStart).toHaveBeenCalledWith("tuid-u1");
  fireEvent.keyDown(ta, { key: "ArrowLeft" });
  expect(h.onArrow).toHaveBeenCalledWith("tuid-u1", "left");
});

test("Option+Arrow stays with browser text handling", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();

  expect(fireEvent.keyDown(ta, { key: "ArrowUp", altKey: true })).toBe(true);
  expect(fireEvent.keyDown(ta, { key: "ArrowDown", altKey: true })).toBe(true);
  expect(h.onMoveSubtreeUp).not.toHaveBeenCalled();
  expect(h.onMoveSubtreeDown).not.toHaveBeenCalled();
  expect(h.onArrow).not.toHaveBeenCalled();
});

test("Cmd-Alt-0 through Cmd-Alt-3 set plain text and heading levels", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  for (const key of ["0", "1", "2", "3"]) {
    fireEvent.keyDown(ta, { key, metaKey: true, altKey: true });
  }
  expect(h.onSetHeading).toHaveBeenNthCalledWith(1, "tuid-u1", null);
  expect(h.onSetHeading).toHaveBeenNthCalledWith(2, "tuid-u1", 1);
  expect(h.onSetHeading).toHaveBeenNthCalledWith(3, "tuid-u1", 2);
  expect(h.onSetHeading).toHaveBeenNthCalledWith(4, "tuid-u1", 3);
  expect(h.onDraftChange).not.toHaveBeenCalled();
});

test("the old Ctrl-Alt heading chord no longer fires", () => {
  const h = handlers();
  mount(h, 0);
  fireEvent.keyDown(focusedTextarea(), {
    key: "2", ctrlKey: true, altKey: true,
  });
  expect(h.onSetHeading).not.toHaveBeenCalled();
});

test("heading shortcuts do not mutate a read-only outline", () => {
  const h = handlers();
  mount(h, 0, true);
  fireEvent.keyDown(focusedTextarea(), {
    key: "2", metaKey: true, altKey: true,
  });
  expect(h.onSetHeading).not.toHaveBeenCalled();
});

test("heading shortcuts use the physical digit when Alt changes the key glyph", () => {
  const h = handlers();
  mount(h, 0);
  fireEvent.keyDown(focusedTextarea(), {
    key: "™", code: "Digit2", metaKey: true, altKey: true,
  });
  expect(h.onSetHeading).toHaveBeenCalledWith("tuid-u1", 2);
});

test("Shift-Enter does not split (literal newline)", () => {
  const h = handlers();
  mount(h, 0);
  fireEvent.keyDown(focusedTextarea(), { key: "Enter", shiftKey: true });
  expect(h.onSplit).not.toHaveBeenCalled();
});

test("arrows stay inside a multi-line draft until the edge line", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "line1\nline2" } });
  ta.setSelectionRange(8, 8); // in line2: ArrowUp must NOT cross
  fireEvent.keyDown(ta, { key: "ArrowUp" });
  expect(h.onArrow).not.toHaveBeenCalled();
  fireEvent.keyDown(ta, { key: "ArrowDown" }); // last line: crosses
  expect(h.onArrow).toHaveBeenCalledWith("tuid-u1", "down");
});

test("readOnly blocks structural keys but Escape still blurs", () => {
  const h = handlers();
  mount(h, 0, true);
  const ta = focusedTextarea();
  expect(ta).toHaveAttribute("readonly");
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onSplit).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(ta); // mount effect focused it
  fireEvent.keyDown(ta, { key: "Escape" });
  expect(document.activeElement).not.toBe(ta);
});

test("typing / opens the command menu; Enter wraps the block in a code fence", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/py" } });
  ta.setSelectionRange(3, 3);
  expect(screen.getByRole("option", { name: "python code block" })).toBeInTheDocument();
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onSplit).not.toHaveBeenCalled(); // Enter was consumed by the popup
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "```python\n\n```");
  expect(screen.queryByRole("listbox")).toBeNull(); // popup closed
});

test("/t filters to text+todo; ArrowDown+Enter picks /todo", () => {
  freezeToday();
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/t" } });
  ta.setSelectionRange(2, 2);
  expect(screen.getByRole("option", { name: "text" })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: "to-do" })).toBeInTheDocument();
  fireEvent.keyDown(ta, { key: "ArrowDown" }); // "text" -> "to-do"
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onDraftChange).toHaveBeenLastCalledWith(
    "tuid-u1", "{{TODO | due: 2026-12-25}} ");
});

test("Option/Alt+Arrow stays unhandled while autocomplete is open", () => {
  freezeToday();
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();

  fireEvent.change(ta, { target: { value: "/t" } });
  ta.setSelectionRange(2, 2);
  expect(screen.getByRole("option", { name: "text" })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: "to-do" })).toBeInTheDocument();
  expect(fireEvent.keyDown(ta, { key: "ArrowDown", altKey: true })).toBe(true);
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "```\n\n```");

  fireEvent.change(ta, { target: { value: "/t" } });
  ta.setSelectionRange(2, 2);
  fireEvent.keyDown(ta, { key: "ArrowDown" });
  expect(fireEvent.keyDown(ta, { key: "ArrowUp", altKey: true })).toBe(true);
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onDraftChange).toHaveBeenLastCalledWith(
    "tuid-u1", "{{TODO | due: 2026-12-25}} ");

  expect(h.onArrow).not.toHaveBeenCalled();
  expect(h.onMoveSubtreeUp).not.toHaveBeenCalled();
  expect(h.onMoveSubtreeDown).not.toHaveBeenCalled();
  expect(h.onStartBlockSelection).not.toHaveBeenCalled();
  expect(h.onSplit).not.toHaveBeenCalled();
});

test("typing /tab offers Table; Enter inserts {{table}}", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/tab" } });
  ta.setSelectionRange(4, 4);
  expect(screen.getByRole("option", { name: "table" })).toBeInTheDocument();
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "{{table}}")
});

test("clicking a slash-menu row picks it (mouseDown, not click)", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/py" } });
  ta.setSelectionRange(3, 3);
  fireEvent.mouseDown(screen.getByRole("option", { name: "python code block" }));
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "```python\n\n```");
  expect(screen.queryByRole("listbox")).toBeNull();
});

test("Tab accepts the highlighted slash-menu row, same as Enter", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/py" } });
  ta.setSelectionRange(3, 3);
  fireEvent.keyDown(ta, { key: "Tab" });
  expect(h.onIndent).not.toHaveBeenCalled(); // Tab was consumed by the popup, not the indent binding
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "```python\n\n```");
  expect(screen.queryByRole("listbox")).toBeNull();
});

test("/text on an empty block inserts a lang-less (plain text) fence", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/text" } });
  ta.setSelectionRange(5, 5);
  expect(screen.getByRole("option", { name: "text" })).toBeInTheDocument();
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "```\n\n```");
});

test("a non-matching slash query shows no rows and Enter falls through to split", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/zzz" } });
  ta.setSelectionRange(4, 4);
  expect(screen.queryByRole("listbox")).toBeNull();
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onSplit).toHaveBeenCalledWith("tuid-u1", 4);
});

describe("a caret moved without an input event", () => {
  // A click or a selection-only key moves selectionStart with no input
  // event, so the context captured by the last onChange can describe a token
  // the caret has left. jsdom does not move the caret for a native key, so
  // these tests move the selection the way the browser does: before the next
  // event is dispatched.
  test("Enter splits at the live caret instead of applying the slash command", () => {
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: "hello /py" } });
    ta.setSelectionRange(9, 9);
    expect(screen.getByRole("option", { name: "python code block" }))
      .toBeInTheDocument();

    ta.setSelectionRange(2, 2); // clicked back into "hello"
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(h.onSplit).toHaveBeenCalledWith("tuid-u1", 2);
    expect(h.onDraftChange)
      .not.toHaveBeenCalledWith("tuid-u1", expect.stringContaining("```"));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  test("Tab indents instead of completing a stale [[ reference", () => {
    stubFetch([["/api/titles", { titles: [] }]]);
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, {
      target: { value: "see [[Al", selectionStart: 8, selectionEnd: 8 },
    });
    expect(screen.getByRole("option", { name: /New page: Al/ }))
      .toBeInTheDocument();

    ta.setSelectionRange(3, 3);
    fireEvent.keyDown(ta, { key: "Tab" });

    expect(h.onIndent).toHaveBeenCalledWith("tuid-u1");
    expect(ta).toHaveValue("see [[Al");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  test("clicking away from the token closes the popup", () => {
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: "hello /py" } });
    ta.setSelectionRange(9, 9);
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    ta.setSelectionRange(2, 2); // the browser moves the caret, then clicks
    fireEvent.click(ta);

    expect(screen.queryByRole("listbox")).toBeNull();
  });

  test("clicking a row of a stale popup applies nothing", () => {
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: "hello /py" } });
    ta.setSelectionRange(9, 9);
    const row = screen.getByRole("option", { name: "python code block" });

    ta.setSelectionRange(2, 2);
    fireEvent.mouseDown(row);

    expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "hello /py");
    expect(ta).toHaveValue("hello /py");
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

test("typing /h1 shows the heading rows; Enter strips the trigger and dispatches onSetHeading", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "hello [[World]] /h1" } });
  ta.setSelectionRange(19, 19);
  expect(screen.getByRole("option", { name: "heading 1" })).toBeInTheDocument();
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "hello [[World]] ");
  expect(h.onSetHeading).toHaveBeenCalledWith("tuid-u1", 1);
  expect(screen.queryByRole("listbox")).toBeNull();
});

// A programmatic draft replace (slash pick, key edit, /date) used to restore
// its caret in a requestAnimationFrame. Typing that landed before the next
// frame -- routine under load -- was then yanked back to the offset captured
// at replace time: /h1 then "Intro" left the caret at 0, so Enter split the
// heading's text into the block below. These tests hold frames
// back entirely, so they see what a user who types before the next frame
// sees; the caret must already be right, and must stay where typing put it.
describe("caret placement after a programmatic replace", () => {
  function holdFrames() {
    const frames: FrameRequestCallback[] = [];
    const spy = vi.spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => { frames.push(cb); return frames.length; });
    return {
      runFrames: () => { frames.splice(0).forEach((cb) => cb(0)); },
      restore: () => spy.mockRestore(),
    };
  }

  test("typing right after a /h1 pick keeps the caret where the typing left it", () => {
    const raf = holdFrames();
    try {
      const h = handlers();
      mount(h, 0, false, block("tuid-u1", "", { order_idx: orderIdxOf(0) }));
      const ta = focusedTextarea();
      fireEvent.change(ta, { target: { value: "/h1" } });
      ta.setSelectionRange(3, 3);
      fireEvent.keyDown(ta, { key: "Enter" }); // pick "heading 1"
      expect(ta).toHaveValue("");
      // the user types before the next frame, as Playwright's fill() does
      fireEvent.change(ta, { target: { value: "Intro" } });
      ta.setSelectionRange(5, 5);
      raf.runFrames();
      expect([ta.selectionStart, ta.selectionEnd]).toEqual([5, 5]);
      fireEvent.keyDown(ta, { key: "Enter" });
      expect(h.onSplit).toHaveBeenCalledWith("tuid-u1", 5);
    } finally {
      raf.restore();
    }
  });

  test("an auto-paired bracket puts the caret inside the pair before any frame", () => {
    const raf = holdFrames();
    try {
      mount(handlers(), 0, false, block("tuid-u1", "", { order_idx: orderIdxOf(0) }));
      const ta = focusedTextarea();
      fireEvent.keyDown(ta, { key: "[" });
      expect(ta).toHaveValue("[]");
      expect([ta.selectionStart, ta.selectionEnd]).toEqual([1, 1]);
    } finally {
      raf.restore();
    }
  });

  test("skipping over a closer (text unchanged) moves the caret before any frame", () => {
    const raf = holdFrames();
    try {
      mount(handlers(), 1, false, block("tuid-u1", "[]", { order_idx: orderIdxOf(0) }));
      const ta = focusedTextarea();
      ta.setSelectionRange(1, 1);
      fireEvent.keyDown(ta, { key: "]" });
      expect(ta).toHaveValue("[]");
      expect([ta.selectionStart, ta.selectionEnd]).toEqual([2, 2]);
    } finally {
      raf.restore();
    }
  });
});

test("/h1 on a block that is already h1 toggles back to plain text", () => {
  const h = handlers();
  mount(h, 0, false, block("tuid-u1", "hello [[World]]", { order_idx: orderIdxOf(0), heading: 1 }));
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "hello [[World]] /h1" } });
  ta.setSelectionRange(19, 19);
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onSetHeading).toHaveBeenCalledWith("tuid-u1", null);
});

test("/normal always clears the heading, even from plain text", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/normal" } });
  ta.setSelectionRange(7, 7);
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onSetHeading).toHaveBeenCalledWith("tuid-u1", null);
});

test("non-heading commands never call onSetHeading", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/py" } });
  ta.setSelectionRange(3, 3);
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onSetHeading).not.toHaveBeenCalled();
});

test("a remote update arriving mid-composition is deferred until composition ends", () => {
  const h = handlers();
  const view = mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.compositionStart(ta);
  const updated = block("tuid-u1", "hola [[World]]", { order_idx: orderIdxOf(0) });
  view.rerender(inputElement(h, updated, 0));
  expect(ta.value).toBe("hello [[World]]"); // untouched while composing
  fireEvent.compositionEnd(ta);
  expect(ta.value).toBe("hola [[World]]"); // adopted once composition ends
});

describe("an open popup", () => {
  test("Enter picks nothing once the outline turns read-only", () => {
    const h = handlers();
    const view = mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, {
      target: { value: "/", selectionStart: 1, selectionEnd: 1 },
    });
    const edits = vi.mocked(h.onDraftChange).mock.calls.length;
    view.rerender(inputElement(h, NODE, 0, true));
    fireEvent.keyDown(ta, { key: "Enter" });
    fireEvent.keyDown(ta, { key: "Tab" });
    expect(h.onDraftChange).toHaveBeenCalledTimes(edits);
    expect(h.onSetHeading).not.toHaveBeenCalled();
    expect(ta).toHaveValue("/");
  });

  test("a highlight past rows that shrank under it picks the last row",
       async () => {
    const answers: Record<string, string[]> = {
      a: ["Aa", "Ab", "Ac", "Ad"],
      ab: ["Abc"],
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const q = new URL(String(input), "http://x").searchParams.get("q") ?? "";
      return new Response(JSON.stringify({ titles: answers[q] ?? [] }),
                          { status: 200 });
    }));
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, {
      target: { value: "[[a", selectionStart: 3, selectionEnd: 3 },
    });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(5));
    fireEvent.change(ta, {
      target: { value: "[[ab", selectionStart: 4, selectionEnd: 4 },
    });
    for (let i = 0; i < 4; i++) fireEvent.keyDown(ta, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    expect(screen.getByRole("option", { selected: true }))
      .toHaveTextContent("ab");
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "[[ab]]");
  });
});

describe("a keydown the IME owns", () => {
  const ENTER_13 = { key: "Enter", keyCode: 13 };
  afterEach(() => { vi.restoreAllMocks(); });

  test("Chromium: the committing Enter, sent while composing, does not split",
       () => {
    const h = handlers();
    mount(h, 5);
    const ta = focusedTextarea();
    fireEvent.compositionStart(ta);
    fireEvent.keyDown(ta, { key: "Enter", keyCode: 229, isComposing: true });
    fireEvent.compositionEnd(ta);
    expect(h.onSplit).not.toHaveBeenCalled();
    fireEvent.keyDown(ta, ENTER_13);
    expect(h.onSplit).toHaveBeenCalledWith("tuid-u1", 5);
  });

  test("WebKit: the Enter after compositionend with keyCode 229 does not split",
       () => {
    const h = handlers();
    mount(h, 5);
    const ta = focusedTextarea();
    fireEvent.compositionStart(ta);
    fireEvent.compositionEnd(ta);
    fireEvent.keyDown(ta, { key: "Enter", keyCode: 229 });
    expect(h.onSplit).not.toHaveBeenCalled();
    fireEvent.keyDown(ta, ENTER_13);
    expect(h.onSplit).toHaveBeenCalledWith("tuid-u1", 5);
  });

  test("WebKit: only the first keydown after compositionend is the IME's",
       () => {
    const h = handlers();
    mount(h, 5);
    const ta = focusedTextarea();
    fireEvent.compositionStart(ta);
    fireEvent.compositionEnd(ta);
    fireEvent.keyDown(ta, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(ta, { key: "Enter", keyCode: 229 });
    expect(h.onSplit).toHaveBeenCalledTimes(1);
  });

  test("a real Enter right after a composition splits", () => {
    const h = handlers();
    mount(h, 5);
    const ta = focusedTextarea();
    fireEvent.compositionStart(ta);
    fireEvent.compositionEnd(ta);
    fireEvent.keyDown(ta, ENTER_13);
    expect(h.onSplit).toHaveBeenCalledWith("tuid-u1", 5);
  });

  test("a keyCode 229 Enter with no composition just ended splits", () => {
    const h = handlers();
    mount(h, 5);
    fireEvent.keyDown(focusedTextarea(), { key: "Enter", keyCode: 229 });
    expect(h.onSplit).toHaveBeenCalledWith("tuid-u1", 5);
  });

  // WebKit stamps a trusted keydown on another clock from the events it
  // raises itself, compositionend among them.
  function fireStamped(el: HTMLElement, ev: Event, timeStamp: number) {
    Object.defineProperty(ev, "timeStamp", { value: timeStamp });
    fireEvent(el, ev);
  }

  test("WebKit: a committing keydown stamped on another clock is the IME's",
       () => {
    let clock = 1_000;
    vi.spyOn(imeClock, "now").mockImplementation(() => clock);
    const h = handlers();
    mount(h, 5);
    const ta = focusedTextarea();
    fireEvent.compositionStart(ta);
    fireStamped(ta, createEvent.compositionEnd(ta), 2_064);
    clock += 10;
    fireStamped(ta, createEvent.keyDown(ta, { key: "Enter", keyCode: 229 }),
                815_684_366_637);
    expect(h.onSplit).not.toHaveBeenCalled();
  });

  test("a keyCode 229 Enter long after a composition ended splits", () => {
    let clock = 1_000;
    vi.spyOn(imeClock, "now").mockImplementation(() => clock);
    const h = handlers();
    mount(h, 5);
    const ta = focusedTextarea();
    fireEvent.compositionStart(ta);
    fireStamped(ta, createEvent.compositionEnd(ta), 2_064);
    clock += 600;
    fireStamped(ta, createEvent.keyDown(ta, { key: "Enter", keyCode: 229 }),
                2_064);
    expect(h.onSplit).toHaveBeenCalledWith("tuid-u1", 5);
  });

  test("candidate arrows, Tab, Escape and [ stay with the IME", () => {
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.compositionStart(ta);
    for (const key of ["ArrowDown", "ArrowUp", "Tab", "Escape", "["]) {
      fireEvent.keyDown(ta, { key, keyCode: 229, isComposing: true });
    }
    expect(h.onArrow).not.toHaveBeenCalled();
    expect(h.onIndent).not.toHaveBeenCalled();
    expect(ta.value).toBe("hello [[World]]");
    expect(document.activeElement).toBe(ta);
  });

  test("the composing flag alone holds the keys (no isComposing on the event)",
       () => {
    const h = handlers();
    mount(h, 5);
    const ta = focusedTextarea();
    fireEvent.compositionStart(ta);
    fireEvent.keyDown(ta, ENTER_13);
    expect(h.onSplit).not.toHaveBeenCalled();
  });
});

test("adopting a remote update preserves the caret in a focused, clean textarea", () => {
  const h = handlers();
  const view = mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(5, 5); // caret right after "hello"
  const updated = block("tuid-u1", "hello there [[World]]", { order_idx: orderIdxOf(0) });
  view.rerender(inputElement(h, updated, 0));
  expect(ta.value).toBe("hello there [[World]]");
  expect(ta.selectionStart).toBe(5);
  expect(ta.selectionEnd).toBe(5);
});

test("adopting a remote update clamps the caret to the new (shorter) length", () => {
  const h = handlers();
  const view = mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(15, 15);
  const updated = block("tuid-u1", "hi", { order_idx: orderIdxOf(0) });
  view.rerender(inputElement(h, updated, 0));
  expect(ta.value).toBe("hi");
  expect(ta.selectionStart).toBe(2);
});

function RouteStateProbe() {
  const state: unknown = useLocation().state;
  return <>
    <p>page view here</p>
    <p data-testid="route-state">{JSON.stringify(state)}</p>
  </>;
}

function mountWithPageRoute(h: OutlineHandlers, cursor: number, node = NODE) {
  render(
    <MemoryRouter initialEntries={["/"]}>
      <BlockInput
        node={node}
        cursor={cursor}
        handlers={h}
        readOnly={false}
        onRequestUpload={vi.fn()}
        onRequestLocalFile={vi.fn()}
      />
      <Routes>
        <Route path="/" element={<p>home</p>} />
        <Route path="/page/*" element={<RouteStateProbe />} />
      </Routes>
    </MemoryRouter>);
}

test("Ctrl-O inside a [[page reference]] navigates to that page", async () => {
  stubFetch([["/api/pages", { id: 1, title: "World", created_at: 0, updated_at: 0 }]]);
  const h = handlers();
  mountWithPageRoute(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(9, 9); // caret inside "[[World]]" (block text: "hello [[World]]")
  fireEvent.keyDown(ta, { key: "o", ctrlKey: true });
  await waitFor(() => expect(screen.getByText("page view here")).toBeInTheDocument());
});

test("Ctrl-O to a Paper/ page asks it to seed its template", async () => {
  stubFetch([["/api/pages", { id: 1, title: "Paper/W", created_at: 0, updated_at: 0 }]]);
  const node = block("tuid-u1", "hello [[Paper/W]]", { order_idx: orderIdxOf(0) });
  mountWithPageRoute(handlers(), 0, node);
  const ta = focusedTextarea();
  ta.setSelectionRange(9, 9);
  fireEvent.keyDown(ta, { key: "o", ctrlKey: true });
  await waitFor(() => expect(screen.getByTestId("route-state").textContent)
    .toBe('{"seedTemplate":true}'));
});

test("Ctrl-O outside a ref does not navigate or preventDefault", () => {
  const h = handlers();
  mountWithPageRoute(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(2, 2); // caret inside "hello", not a ref
  fireEvent.keyDown(ta, { key: "o", ctrlKey: true });
  expect(screen.queryByText("page view here")).toBeNull();
  expect(screen.getByText("home")).toBeInTheDocument();
});

// A freshly-typed [[ref]] whose caret never left the brackets has
// no server-side row yet (the create-on-flush path is held mid-token)
// -- Ctrl-O must not navigate straight to a page that 404s. It must
// create the page first.
test("Ctrl-O creates the target page before navigating if it doesn't exist yet", async () => {
  const fetchMock = stubFetch([
    ["/api/pages", { id: 9, title: "World", created_at: 0, updated_at: 0 }],
  ]);
  const h = handlers();
  mountWithPageRoute(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(9, 9);
  fireEvent.keyDown(ta, { key: "o", ctrlKey: true });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/pages",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ title: "World" }),
    })));
  await waitFor(() => expect(screen.getByText("page view here")).toBeInTheDocument());
});

// The draft that names the ref is flush-held while the
// caret is inside the token, and navigating unmounts this tree without a blur.
// The flush must therefore be asked for HERE, and before POST /api/pages, so
// the ref row is created by the normal ops path rather than racing it.
test("navigate-ref flushes the held draft before creating the page", async () => {
  const fetchMock = stubFetch([
    ["/api/pages", { id: 9, title: "World", created_at: 0, updated_at: 0 }],
  ]);
  const h = handlers();
  mountWithPageRoute(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(9, 9);
  fireEvent.keyDown(ta, { key: "o", ctrlKey: true });
  expect(h.onFlushDraft).toHaveBeenCalled();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/pages",
    expect.objectContaining({ method: "POST" })));
  const pagesCall = fetchMock.mock.calls
    .findIndex(([url]) => String(url).startsWith("/api/pages"));
  expect(vi.mocked(h.onFlushDraft).mock.invocationCallOrder[0])
    .toBeLessThan(fetchMock.mock.invocationCallOrder[pagesCall]);
});

test("Ctrl-Shift-O opens the reference in the sidebar instead of navigating", async () => {
  stubFetch([["/api/pages", { id: 9, title: "World", created_at: 0, updated_at: 0 }]]);
  const openInSidebar = vi.fn();
  const h = handlers();
  render(
    <MemoryRouter initialEntries={["/"]}>
      <SidebarContext.Provider value={{ openInSidebar }}>
        <BlockInput
          node={NODE}
          cursor={0}
          handlers={h}
          readOnly={false}
          onRequestUpload={vi.fn()}
        onRequestLocalFile={vi.fn()}
        />
      </SidebarContext.Provider>
      <Routes>
        <Route path="/" element={<p>home</p>} />
        <Route path="/page/*" element={<p>page view here</p>} />
      </Routes>
    </MemoryRouter>);
  const ta = focusedTextarea();
  ta.setSelectionRange(9, 9);
  fireEvent.keyDown(ta, { key: "o", ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(openInSidebar)
    .toHaveBeenCalledWith("World", undefined, undefined));
  // the main pane must not have navigated
  expect(screen.getByText("home")).toBeInTheDocument();
});

test("Ctrl-Shift-O on a Paper/ ref asks the sidebar panel to seed", async () => {
  stubFetch([["/api/pages", { id: 9, title: "Paper/W", created_at: 0, updated_at: 0 }]]);
  const openInSidebar = vi.fn();
  render(
    <MemoryRouter initialEntries={["/"]}>
      <SidebarContext.Provider value={{ openInSidebar }}>
        <BlockInput
          node={block("tuid-u1", "hello [[Paper/W]]", { order_idx: orderIdxOf(0) })}
          cursor={0}
          handlers={handlers()}
          readOnly={false}
          onRequestUpload={vi.fn()}
          onRequestLocalFile={vi.fn()}
        />
      </SidebarContext.Provider>
    </MemoryRouter>);
  const ta = focusedTextarea();
  ta.setSelectionRange(9, 9);
  fireEvent.keyDown(ta, { key: "o", ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(openInSidebar)
    .toHaveBeenCalledWith("Paper/W", undefined, { seedTemplate: true }));
});

test("Cmd-K wraps the selection as a markdown link", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(0, 5); // select "hello" in "hello [[World]]"
  fireEvent.keyDown(ta, { key: "k", metaKey: true });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "[hello]() [[World]]");
});

test("Cmd-K with no selection inserts an empty []()", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(0, 0);
  fireEvent.keyDown(ta, { key: "k", metaKey: true });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "[]()hello [[World]]");
});

test("Ctrl-K is left alone (mac kill-line, not link)", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(0, 5);
  fireEvent.keyDown(ta, { key: "k", ctrlKey: true });
  expect(h.onDraftChange).not.toHaveBeenCalled();
});

test("Cmd-Enter cycles the block's TODO state, updating the textarea immediately", () => {
  freezeToday();
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.keyDown(ta, { key: "Enter", metaKey: true });
  expect(ta).toHaveValue("{{TODO | due: 2026-12-25}} hello [[World]]");
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "{{TODO | due: 2026-12-25}} hello [[World]]");
  expect(h.onSplit).not.toHaveBeenCalled();
});

test("Ctrl-Enter also cycles the block's TODO state", () => {
  freezeToday();
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.keyDown(ta, { key: "Enter", ctrlKey: true });
  expect(ta).toHaveValue("{{TODO | due: 2026-12-25}} hello [[World]]");
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "{{TODO | due: 2026-12-25}} hello [[World]]");
});

test("Cmd-Shift-Enter does not cycle the TODO state", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.keyDown(ta, { key: "Enter", metaKey: true, shiftKey: true });
  expect(ta).toHaveValue("hello [[World]]");
  expect(h.onDraftChange).not.toHaveBeenCalled();
  expect(h.onSplit).not.toHaveBeenCalled();
});

test("typing [ auto-closes the bracket", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(0, 0);
  fireEvent.keyDown(ta, { key: "[" });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "[]hello [[World]]");
});

test("typing ( around a selection wraps it", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(0, 5); // "hello"
  fireEvent.keyDown(ta, { key: "(" });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "(hello) [[World]]");
});

test("typing [ twice opens the [[ page-link autocomplete", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  // Start from an empty block so the [[ is unambiguous.
  fireEvent.change(ta, { target: { value: "" } });
  ta.setSelectionRange(0, 0);
  fireEvent.keyDown(ta, { key: "[" }); // -> "[]" caret 1
  // The real browser leaves the caret between the pair; jsdom won't run the
  // rAF that places it, so set it explicitly before the second keystroke.
  ta.setSelectionRange(1, 1);
  fireEvent.keyDown(ta, { key: "[" }); // -> "[[]]" caret 2, ref popup opens
  // caret inside the open ref: the draft is flush-held
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "[[]]", true);
});

test("wrapping a selection in [[ ]] opens the ref popup for the selected text "
     + "and Enter completes it", () => {
  stubFetch([["/api/titles", { titles: [] }]]);
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(0, 5); // "hello"
  fireEvent.keyDown(ta, { key: "[" }); // -> "[hello] [[World]]", "hello" kept selected
  // jsdom won't run the rAF that restores the selection; mirror the browser.
  ta.setSelectionRange(1, 6);
  fireEvent.keyDown(ta, { key: "[" }); // -> "[[hello]] [[World]]"
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "[[hello]] [[World]]", true);
  ta.setSelectionRange(2, 7);
  // The query is the wrapped text, not the empty string at the selection start.
  expect(screen.getByRole("option", { name: /New page: hello/ }))
    .toBeInTheDocument();

  // resolve() judges liveness at the selection END, so the pick is not stale.
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onSplit).not.toHaveBeenCalled();
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "[[hello]] [[World]]");
  expect(screen.queryByRole("listbox")).toBeNull();
});

test("typing with the caret inside an open [[ ref holds the draft flush", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  // auto-pair state: "[[How LLM]]" with the caret before the closer
  fireEvent.change(ta, {
    target: { value: "[[How LLM]]", selectionStart: 9, selectionEnd: 9 },
  });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "[[How LLM]]", true);
});

test("a #tag token holds the draft flush until the token ends", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, {
    target: { value: "#How", selectionStart: 4, selectionEnd: 4 },
  });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "#How", true);
  fireEvent.change(ta, {
    target: { value: "#How ", selectionStart: 5, selectionEnd: 5 },
  });
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "#How ");
});

test("Shift+ArrowDown at a block edge starts a block selection", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(0, 0);
  fireEvent.keyDown(ta, { key: "ArrowDown", shiftKey: true });
  expect(h.onStartBlockSelection).toHaveBeenCalledWith("tuid-u1", "down");
});

test("Shift+ArrowUp at a block edge starts a block selection upward", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(0, 0);
  fireEvent.keyDown(ta, { key: "ArrowUp", shiftKey: true });
  expect(h.onStartBlockSelection).toHaveBeenCalledWith("tuid-u1", "up");
});

test("Shift+Arrow inside a multi-line block extends text, not blocks", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "line1\nline2" } });
  ta.setSelectionRange(8, 8); // on line2, not the top edge
  fireEvent.keyDown(ta, { key: "ArrowUp", shiftKey: true });
  expect(h.onStartBlockSelection).not.toHaveBeenCalled();
});

test("Shift+ArrowUp with text selected starts a block selection, not a focus move", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(2, 7);
  fireEvent.keyDown(ta, { key: "ArrowUp", shiftKey: true });
  expect(h.onStartBlockSelection).toHaveBeenCalledWith("tuid-u1", "up");
  expect(h.onArrow).not.toHaveBeenCalled();
});

test("Shift+Cmd+ArrowLeft selects line-wise: to the line start, then a line per press", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "line1\nline2" } });
  ta.setSelectionRange(8, 8); // mid "line2"
  expect(fireEvent.keyDown(ta, {
    key: "ArrowLeft", shiftKey: true, metaKey: true,
  })).toBe(false); // preventDefault: we own the selection, not the browser
  expect([ta.selectionStart, ta.selectionEnd]).toEqual([6, 8]);
  fireEvent.keyDown(ta, { key: "ArrowLeft", shiftKey: true, metaKey: true });
  expect([ta.selectionStart, ta.selectionEnd]).toEqual([0, 8]);
  // at the block start: nothing left to add
  fireEvent.keyDown(ta, { key: "ArrowLeft", shiftKey: true, metaKey: true });
  expect([ta.selectionStart, ta.selectionEnd]).toEqual([0, 8]);
});

test("Shift+Cmd+ArrowRight selects line-wise downward", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "line1\nline2" } });
  ta.setSelectionRange(2, 2); // mid "line1"
  expect(fireEvent.keyDown(ta, {
    key: "ArrowRight", shiftKey: true, metaKey: true,
  })).toBe(false);
  expect([ta.selectionStart, ta.selectionEnd]).toEqual([2, 5]);
  fireEvent.keyDown(ta, { key: "ArrowRight", shiftKey: true, metaKey: true });
  expect([ta.selectionStart, ta.selectionEnd]).toEqual([2, 11]);
});

test("Ctrl+Cmd+ArrowLeft selects to the block start and stays there", () => {
  const h = handlers();
  mount(h, 5);
  const ta = focusedTextarea();
  ta.setSelectionRange(5, 5);
  expect(fireEvent.keyDown(ta, {
    key: "ArrowLeft", ctrlKey: true, metaKey: true,
  })).toBe(false); // preventDefault: we own the selection, not the browser
  expect([ta.selectionStart, ta.selectionEnd]).toEqual([0, 5]);
  // pressing again changes nothing — already selected to the start
  fireEvent.keyDown(ta, { key: "ArrowLeft", ctrlKey: true, metaKey: true });
  expect([ta.selectionStart, ta.selectionEnd]).toEqual([0, 5]);
});

test("Ctrl+Cmd+ArrowRight selects to the block end", () => {
  const h = handlers();
  mount(h, 6);
  const ta = focusedTextarea();
  ta.setSelectionRange(6, 6);
  expect(fireEvent.keyDown(ta, {
    key: "ArrowRight", ctrlKey: true, metaKey: true,
  })).toBe(false);
  expect([ta.selectionStart, ta.selectionEnd])
    .toEqual([6, "hello [[World]]".length]);
});

test("Ctrl+Cmd+ArrowUp/Down selects the whole block instead of moving focus", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(0, 0);
  expect(fireEvent.keyDown(ta, {
    key: "ArrowUp", ctrlKey: true, metaKey: true,
  })).toBe(false);
  expect(h.onSelectBlock).toHaveBeenCalledWith("tuid-u1");
  expect(fireEvent.keyDown(ta, {
    key: "ArrowDown", ctrlKey: true, metaKey: true,
  })).toBe(false);
  expect(h.onSelectBlock).toHaveBeenCalledTimes(2);
  expect(h.onArrow).not.toHaveBeenCalled();
  expect(h.onStartBlockSelection).not.toHaveBeenCalled();
});

// Plain paste is ALWAYS native; only the Shift-Cmd-V chord (armed
// by its keydown, consumed by the paste event that follows) splits the
// clipboard into an outline.
const pressPasteChord = (ta: HTMLTextAreaElement, mods: object = {}) =>
  fireEvent.keyDown(ta, { key: "v", metaKey: true, shiftKey: true, ...mods });

test("multi-line paste WITHOUT the chord keeps the native textarea behaviour", () => {
  const h = handlers();
  mount(h, 0);
  const prevented = !fireEvent.paste(focusedTextarea(), {
    clipboardData: { files: [], getData: () => "a\n\tb" },
  });
  expect(prevented).toBe(false);
  expect(h.onPasteOutline).not.toHaveBeenCalled();
});

test("Shift-Cmd-V arms the split: the next paste dispatches onPasteOutline "
     + "with the caret range", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  ta.setSelectionRange(2, 5);
  pressPasteChord(ta);
  const prevented = !fireEvent.paste(ta, {
    clipboardData: { files: [], getData: () => "a\n\tb" },
  });
  expect(prevented).toBe(true); // preventDefault: we own the paste
  expect(h.onPasteOutline).toHaveBeenCalledWith("tuid-u1", 2, 5, "a\n\tb");
});

test("Ctrl-Shift-V (non-Mac) arms the split too", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  pressPasteChord(ta, { metaKey: false, ctrlKey: true });
  fireEvent.paste(ta, {
    clipboardData: { files: [], getData: () => "a\nb" },
  });
  expect(h.onPasteOutline).toHaveBeenCalled();
});

test("the arm is consumed by one paste: a second paste is native again", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  pressPasteChord(ta);
  fireEvent.paste(ta, {
    clipboardData: { files: [], getData: () => "a\nb" },
  });
  expect(h.onPasteOutline).toHaveBeenCalledTimes(1);
  const prevented = !fireEvent.paste(ta, {
    clipboardData: { files: [], getData: () => "a\nb" },
  });
  expect(prevented).toBe(false);
  expect(h.onPasteOutline).toHaveBeenCalledTimes(1);
});

test("any other keydown clears a stale arm (chord pressed, no paste came)", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  pressPasteChord(ta);
  fireEvent.keyDown(ta, { key: "v", metaKey: true }); // plain Cmd-V keydown
  const prevented = !fireEvent.paste(ta, {
    clipboardData: { files: [], getData: () => "a\nb" },
  });
  expect(prevented).toBe(false);
  expect(h.onPasteOutline).not.toHaveBeenCalled();
});

test("an armed single-line paste stays native (no structure to split; a "
     + "tree-direct update of the focused block would fight the draft)", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  pressPasteChord(ta);
  const prevented = !fireEvent.paste(ta, {
    clipboardData: { files: [], getData: () => "hello\n" },
  });
  expect(prevented).toBe(false);
  expect(h.onPasteOutline).not.toHaveBeenCalled();
});

test("file paste still routes to onFiles, never onPasteOutline, even armed", () => {
  const h = handlers();
  mount(h, 0);
  const ta = focusedTextarea();
  pressPasteChord(ta);
  const file = new File(["x"], "x.png", { type: "image/png" });
  fireEvent.paste(ta, {
    clipboardData: { files: [file], getData: () => "a\nb" },
  });
  expect(h.onFiles).toHaveBeenCalled();
  expect(h.onPasteOutline).not.toHaveBeenCalled();
});

test("read-only outlines do not intercept text pastes", () => {
  const h = handlers();
  mount(h, 0, true);
  const ta = focusedTextarea();
  pressPasteChord(ta);
  fireEvent.paste(ta, {
    clipboardData: { files: [], getData: () => "a\nb" },
  });
  expect(h.onPasteOutline).not.toHaveBeenCalled();
});

// An edit past the text limits never reaches the outline: the server would
// refuse its batch, and the snapshot repair would drop the rest with it.
describe("an edit past the text limits", () => {
  const nest = (n: number) => "[[a//".repeat(n) + "x" + "]]".repeat(n);
  const NESTING = "Links can't nest more than 32 levels deep.";
  const LENGTH = "A block can't be longer than 1,000,000 characters.";

  test("typing that nests past the cap is refused with the notice", () => {
    const h = handlers();
    mount(h, 0);
    fireEvent.change(focusedTextarea(), { target: { value: nest(33) } });
    expect(focusedTextarea().value).toBe("hello [[World]]");
    expect(h.onRefusedEdit).toHaveBeenCalledWith(NESTING);
    expect(h.onDraftChange).not.toHaveBeenCalled();
    expect(h.onDraftStart).not.toHaveBeenCalled();
  });

  test("typing up to the cap is accepted", () => {
    const h = handlers();
    mount(h, 0);
    fireEvent.change(focusedTextarea(), { target: { value: nest(32) } });
    expect(h.onRefusedEdit).not.toHaveBeenCalled();
    expect(h.onDraftChange).toHaveBeenCalledWith("tuid-u1", nest(32));
  });

  test("a refused change puts the caret back where the insertion began",
       async () => {
    const h = handlers();
    mount(h, 1, false, block("tuid-ab", "ab", { order_idx: orderIdxOf(0) }));
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: `a${nest(33)}b` } });
    await waitFor(() => expect(ta.selectionStart).toBe(1));
    expect(ta.selectionEnd).toBe(1);
    expect(ta.value).toBe("ab");
  });

  test("an auto-paired [ that would nest past the cap is refused", () => {
    // Auto-pair, wrapping a selection and the phone key bar edit through
    // the key path, not onChange: the second `[` inside the innermost run
    // of nest(32) would open a 33rd.
    stubFetch([["/api/titles", { titles: [] }]]);
    const h = handlers();
    const caret = 5 * 32 + 1; // after the innermost "x"
    mount(h, caret, false,
          block("tuid-deep", nest(32), { order_idx: orderIdxOf(0) }));
    const ta = focusedTextarea();
    ta.setSelectionRange(caret, caret);
    fireEvent.keyDown(ta, { key: "[" }); // "[]" inside the run: accepted
    const paired = nest(32).slice(0, caret) + "[]" + nest(32).slice(caret);
    expect(ta.value).toBe(paired);
    expect(h.onRefusedEdit).not.toHaveBeenCalled();
    // jsdom won't run the rAF that puts the caret between the pair
    ta.setSelectionRange(caret + 1, caret + 1);
    fireEvent.keyDown(ta, { key: "[" }); // "[[]]": the 33rd run
    expect(h.onRefusedEdit).toHaveBeenCalledWith(NESTING);
    expect(ta.value).toBe(paired);
    // the last change is the accepted pair, held while the caret is in a run
    expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-deep", paired, true);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  test("wrapping a selection in a [[ past the cap is refused, popup closed",
       () => {
    // The refused text would read as a [[hello]] completion; its popup
    // must not open over a text the block does not hold.
    stubFetch([["/api/titles", { titles: [] }]]);
    const h = handlers();
    const deep = "[[a//".repeat(32) + "hello" + "]]".repeat(32);
    const at = 5 * 32;
    mount(h, at, false, block("tuid-deep", deep, { order_idx: orderIdxOf(0) }));
    const ta = focusedTextarea();
    ta.setSelectionRange(at, at + 5); // "hello"
    fireEvent.keyDown(ta, { key: "[" }); // "[hello]", hello kept selected
    const wrapped = deep.slice(0, at) + "[hello]" + deep.slice(at + 5);
    expect(ta.value).toBe(wrapped);
    // jsdom won't run the rAF that restores the selection
    ta.setSelectionRange(at + 1, at + 6);
    fireEvent.keyDown(ta, { key: "[" }); // "[[hello]]": the 33rd run
    expect(h.onRefusedEdit).toHaveBeenCalledWith(NESTING);
    expect(ta.value).toBe(wrapped);
    expect(screen.queryByRole("option", { name: /New page: hello/ })).toBeNull();
  });

  test("a plain paste past the length cap is prevented, with the notice",
       () => {
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    ta.setSelectionRange(6, 15); // replaces "[[World]]"
    const pasted = "y".repeat(1_000_001 - "hello ".length);
    const prevented = !fireEvent.paste(ta, {
      clipboardData: { files: [], getData: () => pasted },
    });
    expect(prevented).toBe(true);
    expect(h.onRefusedEdit).toHaveBeenCalledWith(LENGTH);
    expect(ta.value).toBe("hello [[World]]");
    expect(h.onDraftChange).not.toHaveBeenCalled();
  });

  test("a paste measured in code points, not UTF-16 units, is native", () => {
    const h = handlers();
    mount(h, 10, false,
          block("tuid-ten", "0123456789", { order_idx: orderIdxOf(0) }));
    const pasted = "\u{1F600}".repeat(999_990);
    const prevented = !fireEvent.paste(focusedTextarea(), {
      clipboardData: { files: [], getData: () => pasted },
    });
    expect(prevented).toBe(false);
    expect(h.onRefusedEdit).not.toHaveBeenCalled();
  });

  test("an armed outline paste keeps its own path", () => {
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    pressPasteChord(ta);
    fireEvent.paste(ta, {
      clipboardData: { files: [], getData: () => `${nest(33)}\nb` },
    });
    expect(h.onRefusedEdit).not.toHaveBeenCalled();
    expect(h.onPasteOutline).toHaveBeenCalled();
  });
});

describe("/date picker", () => {
  test("picking /date strips the trigger and opens the picker", () => {
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: "/date" } });
    ta.setSelectionRange(5, 5);
    expect(screen.getByRole("option", { name: "link to a date…" })).toBeInTheDocument();
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", "");
    expect(screen.getByRole("dialog", { name: "pick a date" })).toBeInTheDocument();
  });

  test("clicking a day inserts that date's daily-note link and closes the picker", () => {
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: "/date" } });
    ta.setSelectionRange(5, 5);
    fireEvent.keyDown(ta, { key: "Enter" });
    fireEvent.mouseDown(screen.getByRole("button", { name: "15" }));
    const now = new Date();
    const expected =
      `[[${titleForDate(new Date(now.getFullYear(), now.getMonth(), 15))}]]`;
    expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", expected);
    expect(screen.queryByRole("dialog", { name: "pick a date" })).toBeNull();
  });

  test("Escape closes the picker without inserting", () => {
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: "/date" } });
    ta.setSelectionRange(5, 5);
    fireEvent.keyDown(ta, { key: "Enter" });
    const callsAfterOpen = vi.mocked(h.onDraftChange).mock.calls.length;
    fireEvent.keyDown(ta, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "pick a date" })).toBeNull();
    expect(vi.mocked(h.onDraftChange).mock.calls.length).toBe(callsAfterOpen);
  });

  test("typing while the picker is open closes it", () => {
    const h = handlers();
    mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: "/date" } });
    ta.setSelectionRange(5, 5);
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "pick a date" })).toBeInTheDocument();
    fireEvent.change(ta, { target: { value: "x" } });
    expect(screen.queryByRole("dialog", { name: "pick a date" })).toBeNull();
  });

  test("a remote update adopted while the picker is open closes it", () => {
    const h = handlers();
    const view = mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: "/date" } });
    ta.setSelectionRange(5, 5);
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "pick a date" })).toBeInTheDocument();
    // The stripped draft ("") lands on the tree — dirty clears — then a
    // remote edit to the same block arrives and is adopted.
    const flushed = block("tuid-u1", "", { order_idx: orderIdxOf(0) });
    view.rerender(inputElement(h, flushed, 0));
    const remote = block("tuid-u1", "remote text", { order_idx: orderIdxOf(0) });
    view.rerender(inputElement(h, remote, 0));
    expect(ta.value).toBe("remote text");
    expect(screen.queryByRole("dialog", { name: "pick a date" })).toBeNull();
  });

  test("Escape while paused editing hides the picker blurs the block", () => {
    const h = handlers();
    const view = mount(h, 0);
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: "/date" } });
    ta.setSelectionRange(5, 5);
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "pick a date" }))
      .toBeInTheDocument();
    view.rerender(inputElement(h, NODE, 0, true));
    expect(screen.queryByRole("dialog", { name: "pick a date" })).toBeNull();
    fireEvent.keyDown(ta, { key: "Escape" });
    expect(document.activeElement).not.toBe(ta);
  });

  test("readOnly tree never renders a picker", () => {
    const h = handlers();
    mount(h, 0, true);
    const ta = focusedTextarea();
    fireEvent.change(ta, { target: { value: "/date" } });
    ta.setSelectionRange(5, 5);
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(screen.queryByRole("dialog", { name: "pick a date" })).toBeNull();
  });
});

describe("/todo picker", () => {
  const MARK = "{{TODO | due: 2026-12-25}} ";
  const dialog = () => screen.queryByRole("dialog", { name: "due date" });
  const lastDraft = (h: OutlineHandlers) =>
    vi.mocked(h.onDraftChange).mock.lastCall?.[1];

  /** Types `typed` (which holds "/todo") and picks the command. */
  function pickTodo(h: OutlineHandlers, typed: string) {
    freezeToday();
    const view = mount(h);
    const ta = focusedTextarea();
    const caret = typed.indexOf("/todo") + 5;
    fireEvent.change(ta, {
      target: { value: typed, selectionStart: caret, selectionEnd: caret },
    });
    ta.setSelectionRange(caret, caret);
    fireEvent.keyDown(ta, { key: "Enter" });
    return { view, ta };
  }
  const press = (name: string) =>
    fireEvent.mouseDown(screen.getByRole("button", { name }));

  test("on a plain block it writes today and opens with today selected", () => {
    const h = handlers();
    const { ta } = pickTodo(h, "buy /todo milk");
    expect(lastDraft(h)).toBe(`${MARK}buy  milk`);
    expect(ta.selectionStart).toBe(`${MARK}buy `.length);
    expect(ta.selectionEnd).toBe(ta.selectionStart);
    expect(dialog()).toBeInTheDocument();
    expect(screen.getByText("December 2026")).toBeInTheDocument();
    expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("25");
  });

  test("Tomorrow changes only the date and leaves focus and caret alone", () => {
    const h = handlers();
    const { ta } = pickTodo(h, "buy /todo milk");
    press("Tomorrow");
    expect(ta.value).toBe("{{TODO | due: 2026-12-26}} buy  milk");
    expect(lastDraft(h)).toBe(ta.value);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(ta);
    expect(ta.selectionStart).toBe(`${MARK}buy `.length);
  });

  test("No date clears it, the caret staying by the character it is at now", () => {
    const h = handlers();
    const { ta } = pickTodo(h, "buy milk /todo");
    const at = ta.value.indexOf("ilk"); // moved since the picker opened
    ta.setSelectionRange(at, at);
    press("No date");
    expect(ta.value).toBe("{{TODO}} buy milk ");
    expect(ta.selectionStart).toBe(ta.value.indexOf("ilk"));
  });

  test("a pick moves a caret that was before the marker past it", () => {
    const h = handlers();
    const { ta } = pickTodo(h, "{{TODO}} x /todo");
    ta.setSelectionRange(0, 0);
    press("Today");
    expect(ta.value).toBe(`${MARK}x `);
    expect(ta.selectionStart).toBe(MARK.length);
  });

  test("a day in the grid sets that day", () => {
    const h = handlers();
    const { ta } = pickTodo(h, "/todo");
    press("28");
    expect(ta.value).toBe("{{TODO | due: 2026-12-28}} ");
  });

  test("typing closes it and keeps the date", () => {
    const h = handlers();
    const { ta } = pickTodo(h, "buy milk /todo");
    expect(dialog()).toBeInTheDocument();
    fireEvent.change(ta, { target: { value: `${ta.value}now` } });
    expect(dialog()).toBeNull();
    expect(lastDraft(h)).toBe(`${MARK}buy milk now`);
  });

  test("Escape closes it without a blur or an edit", () => {
    const h = handlers();
    const { ta } = pickTodo(h, "buy milk /todo");
    const edits = vi.mocked(h.onDraftChange).mock.calls.length;
    fireEvent.keyDown(ta, { key: "Escape" });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(ta);
    expect(h.onDraftChange).toHaveBeenCalledTimes(edits);
  });

  test("Cmd-Enter closes it and moves the todo on", () => {
    const h = handlers();
    const { ta } = pickTodo(h, "buy milk /todo");
    expect(dialog()).toBeInTheDocument();
    fireEvent.keyDown(ta, { key: "Enter", metaKey: true });
    expect(dialog()).toBeNull();
    expect(lastDraft(h)).toBe("{{DONE | due: 2026-12-25}} buy milk ");
  });

  test("on a dated todo it opens on that date and only drops the trigger", () => {
    const h = handlers();
    pickTodo(h, "{{TODO | due: 2027-03-05}} x /todo");
    expect(lastDraft(h)).toBe("{{TODO | due: 2027-03-05}} x ");
    expect(screen.getByText("March 2027")).toBeInTheDocument();
    expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("5");
  });

  test("on an undated todo nothing is selected and Escape leaves it undated", () => {
    const h = handlers();
    const { ta } = pickTodo(h, "{{TODO}} x /todo");
    expect(dialog()).toBeInTheDocument();
    expect(screen.queryByRole("button", { pressed: true })).toBeNull();
    fireEvent.keyDown(ta, { key: "Escape" });
    expect(dialog()).toBeNull();
    expect(lastDraft(h)).toBe("{{TODO}} x ");
  });

  test("a remote edit adopted while it is open closes it", () => {
    const h = handlers();
    const { view, ta } = pickTodo(h, "x /todo");
    expect(dialog()).toBeInTheDocument();
    const remote = `${MARK}their words`; // still a todo
    view.rerender(inputElement(h, { ...NODE, text: remote }));
    expect(ta.value).toBe(remote);
    expect(dialog()).toBeNull();
  });

  test("a refused draft opens nothing", () => {
    const h = handlers();
    vi.mocked(h.onDraftStart).mockReturnValueOnce(true).mockReturnValue(false);
    const { ta } = pickTodo(h, "{{TODO}} x /todo");
    expect(ta.value).toBe("{{TODO}} x /todo");
    expect(dialog()).toBeNull();
  });

  test("a read-only tree never opens it, and pausing edits hides it", () => {
    const h = handlers();
    const { view, ta } = pickTodo(h, "x /todo");
    expect(dialog()).toBeInTheDocument();
    view.rerender(inputElement(h, NODE, 0, true));
    expect(dialog()).toBeNull();
    fireEvent.keyDown(ta, { key: "Escape" }); // nothing on screen to close
    expect(document.activeElement).not.toBe(ta);
    view.unmount();

    mount(h, 0, true);
    const locked = focusedTextarea();
    fireEvent.change(locked, { target: { value: "/todo" } });
    locked.setSelectionRange(5, 5);
    fireEvent.keyDown(locked, { key: "Enter" });
    expect(dialog()).toBeNull();
  });
});

test("/goodlinks strips the trigger, blurs, and asks the engine with the trigger offset", () => {
  const h = handlers();
  mount(h, 0, false, { ...NODE, text: "" });
  const ta = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(ta, { target: { value: "/good" } });
  ta.setSelectionRange(5, 5);
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onDraftChange).toHaveBeenLastCalledWith(NODE.uid, "");
  expect(h.onBlurBlock).toHaveBeenCalledWith(NODE.uid);
  expect(h.onGoodlinks).toHaveBeenCalledWith(NODE.uid, 0);
});

test("/link-local-file strips the trigger, blurs, and opens the picker at the trigger offset", () => {
  const h = handlers();
  const onRequestLocalFile = vi.fn();
  render(
    <MemoryRouter>
      <BlockInput node={{ ...NODE, text: "" }} cursor={0} handlers={h} readOnly={false}
                  onRequestUpload={vi.fn()} onRequestLocalFile={onRequestLocalFile} />
    </MemoryRouter>);
  const ta = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(ta, { target: { value: "/link-l" } });
  ta.setSelectionRange(7, 7);
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(h.onDraftChange).toHaveBeenLastCalledWith(NODE.uid, "");
  expect(h.onBlurBlock).toHaveBeenCalledWith(NODE.uid);
  expect(onRequestLocalFile).toHaveBeenCalledWith(NODE.uid, 0);
});

describe("the phone keyboard bar", () => {
  const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) "
    + "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1";
  const asPhone = () =>
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE_UA);
  afterEach(() => { vi.restoreAllMocks(); });

  const bar = () => screen.queryByRole("toolbar", { name: "Editing keys" });
  // A tap as iOS WebKit delivers it: the key acts on pointerdown, which is
  // cancelled so the textarea keeps focus (a blur would close the keyboard
  // and end the edit), and with pointerdown cancelled no click follows.
  const press = (name: string) => {
    const button = screen.getByRole("button", { name });
    expect(fireEvent.pointerDown(button)).toBe(false);
    expect(fireEvent.mouseDown(button)).toBe(false);
  };

  test("is absent off a phone, even in a narrow window", () => {
    mount(handlers());
    expect(bar()).toBeNull();
  });

  test("is absent on a phone when the outline is read-only", () => {
    asPhone();
    mount(handlers(), 0, true);
    expect(bar()).toBeNull();
  });

  // The bar and the scroll to the line both answer the visual viewport's
  // resize, and the scroll goes by where the bar is.
  describe("has moved before the line is scrolled to", () => {
    const WINDOW = 800;
    const BAR = 50;
    const LINE = 20;
    const realScrollIntoView = Element.prototype.scrollIntoView;
    afterEach(() => {
      vi.unstubAllGlobals();
      Element.prototype.scrollIntoView = realScrollIntoView;
    });

    /** A window with the line at its foot. `keyboard` opens one of a height;
     * `insets` has the bar's at each scroll to the line, which puts the line
     * just above it. */
    function phoneWindow() {
      asPhone();
      const vv = Object.assign(new EventTarget(),
        { height: WINDOW, width: 390, offsetTop: 0, offsetLeft: 0, scale: 1 });
      vi.stubGlobal("visualViewport", vv);
      const inset = () => parseFloat(bar()?.style.bottom ?? "0");
      const insets: number[] = [];
      let top = WINDOW - BAR - LINE - 10;
      vi.spyOn(document.documentElement, "clientHeight", "get")
        .mockReturnValue(WINDOW);
      vi.spyOn(HTMLTextAreaElement.prototype, "clientHeight", "get")
        .mockReturnValue(LINE);
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get")
        .mockReturnValue(BAR);
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          return this.className === "keyboard-bar"
            ? new DOMRect(0, WINDOW - inset() - BAR, 390, BAR)
            : new DOMRect(0, top, 390, LINE);
        });
      Element.prototype.scrollIntoView = () => {
        insets.push(inset());
        top = WINDOW - inset() - BAR - LINE - 10;
      };
      return {
        insets,
        keyboard: (height: number) => {
          focusedTextarea().style.lineHeight = `${LINE}px`;
          vv.height = WINDOW - height;
          act(() => { vv.dispatchEvent(new Event("resize")); });
        },
      };
    }

    test("as the keyboard comes up, and as it grows", () => {
      const { insets, keyboard } = phoneWindow();
      mount(handlers());
      keyboard(300);
      keyboard(345);
      expect(insets).toEqual([300, 345]);
    });

    test("when the outline was read-only as the editor opened", () => {
      const { insets, keyboard } = phoneWindow();
      const h = handlers();
      const { rerender } = mount(h, 0, true);
      rerender(inputElement(h));
      keyboard(300);
      expect(insets).toEqual([300]);
    });
  });

  test("→ and ← indent and outdent the block, like Tab and Shift-Tab", () => {
    asPhone();
    const h = handlers();
    mount(h);
    expect(bar()).not.toBeNull();
    press("Indent");
    expect(h.onIndent).toHaveBeenCalledWith(NODE.uid);
    press("Outdent");
    expect(h.onOutdent).toHaveBeenCalledWith(NODE.uid);
  });

  test("a browser that does send a pointer click still gets one press", () => {
    asPhone();
    const h = handlers();
    mount(h);
    press("Indent");
    fireEvent.click(screen.getByRole("button", { name: "Indent" }), { detail: 1 });
    expect(h.onIndent).toHaveBeenCalledTimes(1);
  });

  test("a click with no pointer behind it (VoiceOver) presses the key", () => {
    asPhone();
    const h = handlers();
    mount(h);
    fireEvent.click(screen.getByRole("button", { name: "Outdent" }), { detail: 0 });
    expect(h.onOutdent).toHaveBeenCalledTimes(1);
  });

  test("( auto-closes at the caret, like typing it", () => {
    asPhone();
    const h = handlers();
    mount(h, 5, false, { ...NODE, text: "hello" });
    press("(");
    const ta = focusedTextarea();
    expect(ta.value).toBe("hello()");
    expect(ta.selectionStart).toBe(6);
  });

  test("] steps over an auto-inserted closer", () => {
    asPhone();
    mount(handlers(), 1, false, { ...NODE, text: "[]" });
    press("]");
    const ta = focusedTextarea();
    expect(ta.value).toBe("[]");
    expect(ta.selectionStart).toBe(2);
  });

  test(") with nothing to step over inserts a plain )", () => {
    asPhone();
    const h = handlers();
    mount(h, 2, false, { ...NODE, text: "ab" });
    press(")");
    expect(focusedTextarea().value).toBe("ab)");
    expect(h.onDraftChange).toHaveBeenLastCalledWith(NODE.uid, "ab)");
  });

  test("[ twice opens a page link, holding the draft flush", () => {
    asPhone();
    const h = handlers();
    mount(h, 0, false, { ...NODE, text: "" });
    press("[");
    press("[");
    expect(focusedTextarea().value).toBe("[[]]");
    expect(h.onDraftChange).toHaveBeenLastCalledWith(NODE.uid, "[[]]", true);
  });
});
