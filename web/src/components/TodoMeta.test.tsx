import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlockEditContext } from "../contexts";
import { tokenizeBlock } from "../grammar/tokenize";
import { isoDateOf as iso } from "../test-mint";
import { quoteContent } from "./blockPresentation";
import { InlineSegments } from "./InlineSegments";
import { TodoMeta } from "./TodoMeta";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 23, 12));
});
afterEach(() => {
  vi.useRealTimers();
});

const chip = (c: HTMLElement) => c.querySelector(".todo-due");

describe("TodoMeta", () => {
  it.each([
    ["2026-12-22", "TODO", "Overdue, due Tue 22 Dec", "todo-due overdue"],
    ["2026-12-23", "TODO", "due Today", "todo-due today"],
    ["2026-12-24", "TODO", "due Tomorrow", "todo-due"],
    ["2026-12-22", "DONE", "due Tue 22 Dec", "todo-due"],
  ] as const)("says %s %s as %s", (due, state, words, classes) => {
    const { container } = render(<TodoMeta state={state} due={iso(due)} />);
    expect(chip(container)?.textContent).toBe(words);
    expect(chip(container)?.className).toBe(classes);
    expect(chip(container)?.tagName).toBe("SPAN");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("hides the words only a screen reader needs", () => {
    const { container } =
      render(<TodoMeta state="TODO" due={iso("2026-12-22")} />);
    expect(container.querySelector(".visually-hidden")?.textContent)
      .toBe("Overdue, due ");
  });

  it.each([["DOING", "Doing"], ["WAITING", "Waiting"]] as const)(
    "labels %s before the date", (state, label) => {
      const { container } =
        render(<TodoMeta state={state} due={iso("2026-12-25")} />);
      expect(container.textContent?.trim()).toBe(`${label} due Fri 25 Dec`);
    });

  it("shows the state alone for an undated todo, without watching the day",
    () => {
      const onDocument = vi.spyOn(document, "addEventListener");
      const onWindow = vi.spyOn(window, "addEventListener");
      const { container } = render(<TodoMeta state="DOING" due={null} />);
      expect(container.textContent?.trim()).toBe("Doing");
      expect(chip(container)).toBeNull();
      expect(onDocument.mock.calls.map((c) => c[0]))
        .not.toContain("visibilitychange");
      expect(onWindow.mock.calls.map((c) => c[0])).not.toContain("focus");
      vi.restoreAllMocks();
    });

  it.each([
    "{{TODO | due: 2026-12-23}} read [this](https://example.com)",
    "{{TODO | due: 2026-12-23}} run ```sh\nls\n```",
  ])("comes last in the rendered block: %j", (text) => {
    const { container } =
      render(<InlineSegments segments={tokenizeBlock(text)} />);
    const last = container.lastElementChild;
    expect(last?.className).toBe("todo-meta");
    expect(last?.textContent).toBe("due Today");
  });
});

describe("the chip where the block can be edited", () => {
  const setText = vi.fn<(next: string) => boolean>();
  beforeEach(() => { setText.mockReset().mockReturnValue(true); });

  function Block({ text, paused = false }: {
    text: string; paused?: boolean;
  }) {
    const edit = {
      text, setText, toggleTodo: () => undefined, editAsText: () => undefined,
    };
    return (
      <BlockEditContext.Provider value={paused ? null : edit}>
        <InlineSegments segments={tokenizeBlock(quoteContent(text) ?? text)} />
      </BlockEditContext.Provider>
    );
  }

  const chipButton = () => screen.getByRole("button", { name: /change date$/ });
  const dialog = () => screen.getByRole("dialog", { name: "due date" });
  const choice = (name: string) =>
    within(dialog()).getByRole("button", { name });
  const expectClosed = () =>
    expect(screen.queryByRole("dialog")).toBeNull();

  function open(text: string) {
    const view = render(<Block text={text} />);
    fireEvent.click(chipButton());
    return view;
  }

  it.each([
    ["2026-12-25", "TODO", "Due Fri 25 Dec, change date", "Fri 25 Dec",
     "todo-due"],
    ["2026-12-23", "DOING", "Due Today, change date", "Today",
     "todo-due today"],
    ["2026-12-22", "TODO", "Overdue, due Tue 22 Dec, change date",
     "Tue 22 Dec", "todo-due overdue"],
    ["2026-12-22", "DONE", "Due Tue 22 Dec, change date", "Tue 22 Dec",
     "todo-due"],
  ])("names %s %s %j and shows %j", (due, state, name, words, classes) => {
    render(<Block text={`{{${state} | due: ${due}}} task`} />);
    const button = screen.getByRole("button", { name });
    expect(button.textContent).toBe(words);
    expect(button.className).toBe(classes);
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  it("opens on the current date with Today focused, without scrolling", () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    open("{{TODO | due: 2027-01-05}} task");
    expect(chipButton()).toHaveAttribute("aria-expanded", "true");
    expect(choice("Today")).toHaveFocus();
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    expect(within(dialog()).getByText("January 2027")).toBeInTheDocument();
    expect(within(dialog()).getByRole("button", { pressed: true }).textContent)
      .toBe("5");
    vi.restoreAllMocks();
  });

  it.each([
    ["Tomorrow", "{{TODO | due: 2026-12-25}} buy  milk ",
     "{{TODO | due: 2026-12-24}} buy  milk "],
    ["28", "> {{DOING | due: 2026-12-25}} **quoted**",
     "> {{DOING | due: 2026-12-28}} **quoted**"],
    ["No date", "{{[[TODO]] | due: 2026-12-25}} task", "{{[[TODO]]}} task"],
  ])("%s changes only the date in %j", (name, before, after) => {
    open(before);
    fireEvent.click(choice(name));
    expect(setText.mock.calls).toEqual([[after]]);
    expectClosed();
  });

  it("opens clear of the chip at the foot of the window", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute("role") === "dialog"
          ? new DOMRect(0, 0, 278, 348) : new DOMRect(40, 700, 70, 18);
      });
    open("{{TODO | due: 2026-12-25}} task");
    const { left, top } = dialog().style;
    expect(left).toBe("40px");
    expect(parseFloat(top) + 348).toBeLessThan(700);
    vi.restoreAllMocks();
  });

  it("gives focus back to the chip after a pick", () => {
    const view = open("{{TODO | due: 2026-12-25}} task");
    fireEvent.click(choice("Tomorrow"));
    view.rerender(<Block text="{{TODO | due: 2026-12-24}} task" />);
    expect(screen.getByRole("button", { name: "Due Tomorrow, change date" }))
      .toHaveFocus();
  });

  it("closes when the pick could not be written", () => {
    setText.mockReturnValue(false);
    open("{{TODO | due: 2026-12-25}} task");
    fireEvent.click(choice("Tomorrow"));
    expectClosed();
  });

  it("leaves focus alone when it has already left the popover", () => {
    render(<input aria-label="elsewhere" />);
    open("{{TODO | due: 2026-12-25}} task");
    screen.getByRole("textbox", { name: "elsewhere" }).focus();
    fireEvent.click(choice("Tomorrow"));
    expectClosed();
    expect(screen.getByRole("textbox", { name: "elsewhere" })).toHaveFocus();
  });

  it("closes on Escape, back to the chip, writing nothing", () => {
    open("{{TODO | due: 2026-12-25}} task");
    // false: the key is claimed
    expect(fireEvent.keyDown(choice("Today"), { key: "Escape" })).toBe(false);
    expectClosed();
    expect(chipButton()).toHaveFocus();
    expect(setText).not.toHaveBeenCalled();
  });

  it("closes on Escape once a press on a gap has dropped focus", () => {
    open("{{TODO | due: 2026-12-25}} task");
    choice("Today").blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expectClosed();
  });

  it("closes on Escape when focus has gone back to the chip", () => {
    open("{{TODO | due: 2026-12-25}} task");
    chipButton().focus();
    expect(fireEvent.keyDown(chipButton(), { key: "Escape" })).toBe(false);
    expectClosed();
    expect(chipButton()).toHaveFocus();
    // nothing left to close, so the key is not claimed
    expect(fireEvent.keyDown(chipButton(), { key: "Escape" })).toBe(true);
  });

  // WebKit does not focus a pressed button, but its nearest focusable parent
  describe("with focus on the popover's content, as after a WebKit press",
    () => {
      beforeEach(() => {
        open("{{TODO | due: 2026-12-25}} task");
        const content = dialog().firstElementChild as HTMLElement;
        choice("Today").blur();
        content.focus();
        expect(content).toHaveFocus();
      });

      it("gives focus back to the chip after a pick", () => {
        fireEvent.click(choice("28"));
        expectClosed();
        expect(chipButton()).toHaveFocus();
      });

      it("gives focus back to the chip on Escape", () => {
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
        expectClosed();
        expect(chipButton()).toHaveFocus();
      });
    });

  it("closes from the chip itself, which keeps focus", () => {
    open("{{TODO | due: 2026-12-25}} task");
    fireEvent.click(chipButton());
    expectClosed();
    expect(chipButton()).toHaveFocus();
    expect(setText).not.toHaveBeenCalled();
    fireEvent.click(chipButton());
    expect(choice("Today")).toHaveFocus();
  });

  it("closes on a full mouse press of the chip, and does not reopen", () => {
    open("{{TODO | due: 2026-12-25}} task");
    fireEvent.mouseDown(chipButton());
    fireEvent.mouseUp(chipButton());
    fireEvent.click(chipButton());
    expectClosed();
  });

  it("closes when another block's chip is pressed", () => {
    render(
      <>
        <Block text="{{TODO | due: 2026-12-25}} one" />
        <Block text="{{TODO | due: 2026-12-28}} two" />
      </>);
    const [one, two] = screen.getAllByRole("button", { name: /change date$/ });
    fireEvent.click(one);
    fireEvent.mouseDown(two);
    expectClosed();
  });

  it("closes on a press outside and does not move focus itself", () => {
    open("{{TODO | due: 2026-12-25}} task");
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    fireEvent.mouseDown(document.body);
    expectClosed();
    expect(focus).not.toHaveBeenCalled();
    expect(setText).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it.each([
    ["plain words", "{{TODO | due: 2026-12-25}} new words",
     "{{TODO | due: 2026-12-24}} new words"],
    // more segments than before, so the chip is no longer the third
    ["a link", "{{TODO | due: 2026-12-25}} new [[Page]] **words**",
     "{{TODO | due: 2026-12-24}} new [[Page]] **words**"],
  ])("dates the text as it is now when it became %s while open",
    (_, now, after) => {
      const view = render(<Block text="{{TODO | due: 2026-12-25}} old" />,
        { wrapper: MemoryRouter });
      fireEvent.click(chipButton());
      view.rerender(<Block text={now} />);
      fireEvent.click(choice("Tomorrow"));
      expect(setText.mock.calls).toEqual([[after]]);
    });

  it("goes back to plain text when editing pauses, and stays shut after",
    () => {
      const text = "{{TODO | due: 2026-12-25}} task";
      const view = open(text);
      view.rerender(<Block text={text} paused />);
      expectClosed();
      expect(chip(view.container)?.tagName).toBe("SPAN");
      expect(screen.queryByRole("button")).toBeNull();
      view.rerender(<Block text={text} />);
      expect(chipButton()).toBeInTheDocument();
      expectClosed();
    });
});
