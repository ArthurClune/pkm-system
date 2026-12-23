import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { isoDateOf } from "../test-mint";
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

  test.each([
    ["stays under its block where it fits", 40, "0px"],
    ["moves left to end inside a narrow window", 200, "-72px"],
  ])("%s", (_name, left, shift) => {
    vi.spyOn(document.documentElement, "clientWidth", "get")
      .mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(left, 100, 250, 300));
    render(<DatePickerPopup kind="due" selected={TODAY} onPick={vi.fn()} />);
    expect(screen.getByRole("dialog").style.left).toBe(shift);
  });
});
