import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { isoDateOf } from "../test-mint";
import { placePicker } from "../placeByBlock";
import { DatePicker, DatePickerPopup } from "./DatePickerPopup";

const TODAY = isoDateOf("2026-07-29");

describe("DatePicker for a link", () => {
  test("offers no due choices", () => {
    render(<DatePicker kind="link" today={TODAY} selected={null}
                       press="keep-focus" onPick={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "No date" })).toBeNull();
  });

  test("shows the initial month and reports a clicked day", () => {
    const onPick = vi.fn();
    render(<DatePicker kind="link" today={TODAY} selected={null}
                       press="keep-focus" onPick={onPick} />);
    expect(screen.getByText("July 2026")).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("button", { name: "15" }));
    expect(onPick).toHaveBeenCalledWith(isoDateOf("2026-07-15"));
  });

  test("month navigation moves the view without firing onPick", () => {
    const onPick = vi.fn();
    render(<DatePicker kind="link" today={TODAY} selected={null}
                       press="keep-focus" onPick={onPick} />);
    fireEvent.mouseDown(screen.getByRole("button", { name: "previous month" }));
    expect(screen.getByText("June 2026")).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("button", { name: "next month" }));
    fireEvent.mouseDown(screen.getByRole("button", { name: "next month" }));
    expect(screen.getByText("August 2026")).toBeTruthy();
    expect(onPick).not.toHaveBeenCalled();
    // mid-month day: edge numbers (29-31, 1-2) can appear twice in a grid
    // (outside cells), so only days 3-28 are safe for name-based queries
    fireEvent.mouseDown(screen.getByRole("button", { name: "20" }));
    expect(onPick).toHaveBeenCalledWith(isoDateOf("2026-08-20"));
  });

  test("exactly today's own cell is highlighted as today", () => {
    const { container } = render(
      <DatePicker kind="link" today={TODAY} selected={null}
                       press="keep-focus" onPick={vi.fn()} />);
    // June 29 also sits in this grid as an outside cell with the same day
    // number — only the real July 29 must carry the highlight.
    const today = container.querySelectorAll(".date-picker-day.today");
    expect(today).toHaveLength(1);
    expect(today[0].textContent).toBe("29");
    expect(today[0].className).not.toContain("outside");
    expect(today[0]).toHaveAttribute("aria-current", "date");
  });

  test("days outside the month are marked and still pickable", () => {
    const onPick = vi.fn();
    const { container } = render(
      <DatePicker kind="link" today={TODAY} selected={null}
                       press="keep-focus" onPick={onPick} />);
    const outside = container.querySelectorAll(".date-picker-day.outside");
    expect(outside.length).toBe(4); // Jun 29, 30 + Aug 1, 2
    fireEvent.mouseDown(outside[0]);
    expect(onPick).toHaveBeenCalledWith(isoDateOf("2026-06-29"));
  });
});

describe("DatePicker for a due date", () => {
  test.each([
    ["9999-12-31", "December 9999"], ["1000-01-01", "January 1000"],
  ])("opens on %s, beside days no marker can hold", (date, month) => {
    const onPick = vi.fn();
    const { container } = render(
      <DatePicker kind="due" today={TODAY} selected={isoDateOf(date)}
                  press="focusable" onPick={onPick} />);
    expect(screen.getByText(month)).toBeTruthy();
    const beyond = container.querySelectorAll(".date-picker-day:disabled");
    expect(beyond.length).toBeGreaterThan(0);
    beyond.forEach((day) => expect(day.className).toContain("outside"));
    fireEvent.click(beyond[0]);
    expect(onPick).not.toHaveBeenCalled();
  });

  test.each([
    ["Today", "2026-07-29"],
    ["Tomorrow", "2026-07-30"],
    ["Next week", "2026-08-03"],
  ])("%s picks %s", (name, date) => {
    const onPick = vi.fn();
    render(<DatePicker kind="due" today={TODAY} selected={null}
                       press="keep-focus" onPick={onPick} />);
    fireEvent.mouseDown(screen.getByRole("button", { name }));
    expect(onPick.mock.calls).toEqual([[isoDateOf(date)]]);
  });

  test("No date picks null", () => {
    const onPick = vi.fn();
    render(<DatePicker kind="due" today={TODAY} selected={TODAY}
                       press="keep-focus" onPick={onPick} />);
    fireEvent.mouseDown(screen.getByRole("button", { name: "No date" }));
    expect(onPick.mock.calls).toEqual([[null]]);
  });

  test("opens on the selected day's month and presses only that day", () => {
    render(<DatePicker kind="due" today={TODAY} press="keep-focus"
                       selected={isoDateOf("2027-03-05")} onPick={vi.fn()} />);
    expect(screen.getByText("March 2027")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { pressed: true })
      .map((b) => b.textContent)).toEqual(["5"]);
  });

  test('"focusable" acts on click, not on mousedown', () => {
    const onPick = vi.fn();
    render(<DatePicker kind="due" today={TODAY} selected={null}
                       press="focusable" onPick={onPick} />);
    const next = screen.getByRole("button", { name: "next month" });
    const tomorrow = screen.getByRole("button", { name: "Tomorrow" });
    // true: not cancelled, so the browser may focus the button
    expect(fireEvent.mouseDown(next)).toBe(true);
    expect(fireEvent.mouseDown(tomorrow)).toBe(true);
    expect(screen.getByText("July 2026")).toBeInTheDocument();
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.click(next);
    expect(screen.getByText("August 2026")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "20" }));
    fireEvent.click(tomorrow);
    expect(onPick.mock.calls)
      .toEqual([[isoDateOf("2026-08-20")], [isoDateOf("2026-07-30")]]);
  });

  test('"keep-focus" cancels mousedown and ignores the click after it', () => {
    const onPick = vi.fn();
    render(<DatePicker kind="due" today={TODAY} selected={null}
                       press="keep-focus" onPick={onPick} />);
    for (const name of ["next month", "Tomorrow", "20"]) {
      const button = screen.getByRole("button", { name });
      expect(fireEvent.mouseDown(button)).toBe(false);
      fireEvent.click(button);
    }
    expect(onPick).toHaveBeenCalledTimes(2);
  });
});

describe("DatePickerPopup", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  test("a press between its buttons does not take focus either", () => {
    render(<DatePickerPopup kind="due" selected={TODAY} onPick={vi.fn()} />);
    expect(fireEvent.mouseDown(
      screen.getByRole("dialog", { name: "due date" }))).toBe(false);
  });

  const scrollIntoView = vi.fn();
  const realScrollIntoView = Element.prototype.scrollIntoView;
  afterEach(() => {
    vi.unstubAllGlobals();
    Element.prototype.scrollIntoView = realScrollIntoView;
    scrollIntoView.mockClear();
  });

  /** Opens the 250x300 popup for a block 20px high at (left, top), in a
   * window 390 wide and 800 high. `barTop`: the phone's keyboard bar. */
  function openAt(left: number, top: number, barTop?: number) {
    Element.prototype.scrollIntoView = scrollIntoView;
    vi.spyOn(document.documentElement, "clientWidth", "get")
      .mockReturnValue(390);
    vi.spyOn(document.documentElement, "clientHeight", "get")
      .mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.className === "keyboard-bar") {
          return new DOMRect(0, barTop, 390, 50);
        }
        return this.getAttribute("role") === "dialog"
          ? new DOMRect(left, top + 20, 250, 300)
          : new DOMRect(left, top, 330, 20);
      });
    render(
      <>
        {barTop !== undefined && <div className="keyboard-bar" />}
        <div>
          <textarea />
          <DatePickerPopup kind="due" selected={TODAY} onPick={vi.fn()} />
        </div>
      </>);
    placePicker(screen.getByRole("dialog"),
                screen.getByRole<HTMLTextAreaElement>("textbox"));
    return screen.getByRole("dialog").style;
  }

  test("stays under its block where it fits", () => {
    const style = openAt(40, 100);
    expect(style.left).toBe("0px");
    expect(style.top).toBe("");
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  test("moves left to end inside a narrow window", () => {
    expect(openAt(200, 100).left).toBe("-72px");
  });

  test("goes above a block at the foot of the window", () => {
    expect(openAt(40, 770).top).toBe("-300px");
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  test("counts the keyboard bar as the window's foot", () => {
    expect(openAt(40, 450, 750).top).toBe("-300px");
  });

  test("ends above the bar when its block is behind it", () => {
    // the bar's top less the margin, and the popup's own height
    expect(openAt(40, 770, 750).top).toBe(`${750 - 12 - 300 - 770}px`);
  });

  test("counts an on-screen keyboard, which only shrinks the visual viewport",
    () => {
      vi.stubGlobal("visualViewport",
        { offsetLeft: 0, offsetTop: 100, width: 390, height: 400 });
      // 100-500 shows: 30 above the block is not enough, nor 310 below it.
      expect(openAt(40, 170).top).toBe("");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
      expect(screen.getByRole("dialog").style.scrollMarginBottom)
        .toBe(`${800 - 500 + 12}px`);
    });
});
