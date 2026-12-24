import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Popover } from "./Popover";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// jsdom reports zero-size rects, so give the popover a real footprint; the
// jsdom viewport is 1024x768. Returns a setter so a test can grow the
// content between renders, which is what `remeasure` exists to notice.
function mockPopoverRect(width: number, height: number) {
  const size = { width, height };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    () => ({
      width: size.width, height: size.height, x: 0, y: 0, top: 0, left: 0,
      right: size.width, bottom: size.height, toJSON: () => ({}),
    } as DOMRect));
  return (w: number, h: number) => { size.width = w; size.height = h; };
}

it("renders the popover chrome: a labelled dialog on the shared class", () => {
  mockPopoverRect(300, 150);
  render(<Popover label="References" x={40} y={60} onClose={vi.fn()}
                  remeasure={[]}>body</Popover>);
  const popover = screen.getByRole("dialog", { name: "References" });
  expect(popover).toHaveClass("block-ref-popover");
  expect(popover).toHaveTextContent("body");
});

// The clamp above is in viewport coordinates, which only holds
// while `position: fixed` resolves against the viewport. Any ancestor that
// imposes layout containment would become the containing block instead and
// displace the popover by that ancestor's own offset, so the shell renders
// at `document.body`, never in place (styling.md carries the invariant).
it("renders in a portal at document.body", () => {
  mockPopoverRect(300, 150);
  const view = render(<Popover label="References" x={40} y={60} onClose={vi.fn()}
                               remeasure={[]}>body</Popover>);
  expect(view.container.querySelector(".block-ref-popover")).toBeNull();
  expect(screen.getByRole("dialog", { name: "References" }).parentElement)
    .toBe(document.body);
});

it("keeps an in-viewport anchor position unchanged", () => {
  mockPopoverRect(300, 150);
  render(<Popover label="References" x={40} y={60} onClose={vi.fn()}
                  remeasure={[]}>body</Popover>);
  const popover = screen.getByRole("dialog", { name: "References" });
  expect(popover.style.left).toBe("40px");
  expect(popover.style.top).toBe("60px");
});

it("clamps a measured popover anchored past the right/bottom edges", () => {
  mockPopoverRect(480, 300);
  render(<Popover label="References" x={2000} y={1500} onClose={vi.fn()}
                  remeasure={[]}>body</Popover>);
  const popover = screen.getByRole("dialog", { name: "References" });
  expect(popover.style.left).toBe(`${1024 - 480 - 12}px`);
  expect(popover.style.top).toBe(`${768 - 300 - 12}px`);
});

it("goes above its anchor, given one, only where it does not fit under", () => {
  mockPopoverRect(300, 150);
  const at = (y: number, above: number) => (
    <Popover label="due date" x={40} y={y} above={above} onClose={vi.fn()}
             remeasure={[]}>body</Popover>);
  const view = render(at(700, 670));
  const popover = screen.getByRole("dialog", { name: "due date" });
  expect(popover.style.top).toBe(`${670 - 150}px`);
  view.rerender(at(600, 570));
  expect(popover.style.top).toBe("600px");
});

it("re-clamps when a value changes, and only then", () => {
  const resize = mockPopoverRect(200, 100);
  const view = render(
    <Popover label="References" x={2000} y={1500} onClose={vi.fn()}
             remeasure={["loading"]}>loading…</Popover>);
  const popover = screen.getByRole("dialog", { name: "References" });
  expect(popover.style.left).toBe(`${1024 - 200 - 12}px`);

  // content swap the caller declared: taller/wider rows replace the spinner
  resize(480, 300);
  view.rerender(
    <Popover label="References" x={2000} y={1500} onClose={vi.fn()}
             remeasure={["rows"]}>rows</Popover>);
  expect(popover.style.left).toBe(`${1024 - 480 - 12}px`);
  expect(popover.style.top).toBe(`${768 - 300 - 12}px`);

  // a re-render the caller did NOT declare must not re-measure: the position
  // is the caller's contract, not a resize observer's
  resize(100, 50);
  view.rerender(
    <Popover label="References" x={2000} y={1500} onClose={vi.fn()}
             remeasure={["rows"]}>rows again</Popover>);
  expect(popover.style.left).toBe(`${1024 - 480 - 12}px`);
});

it("re-clamps when the anchor point moves", () => {
  mockPopoverRect(300, 150);
  const view = render(
    <Popover label="References" x={40} y={60} onClose={vi.fn()}
             remeasure={[]}>body</Popover>);
  const popover = screen.getByRole("dialog", { name: "References" });
  expect(popover.style.left).toBe("40px");
  view.rerender(
    <Popover label="References" x={90} y={110} onClose={vi.fn()}
             remeasure={[]}>body</Popover>);
  expect(popover.style.left).toBe("90px");
  expect(popover.style.top).toBe("110px");
});

it("closes on Escape and on an outside mousedown, but not on one inside", () => {
  mockPopoverRect(300, 150);
  const onClose = vi.fn();
  render(<Popover label="References" x={0} y={0} onClose={onClose}
                  remeasure={[]}>body</Popover>);
  fireEvent.mouseDown(screen.getByRole("dialog", { name: "References" }));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.mouseDown(document.body);
  expect(onClose).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(2);
});

describe("where less than the window can be seen", () => {
  /** A visual viewport over jsdom's 1024x768 window, whole at first.
   * `resize` is a keyboard or a pinch; `pan` moves it with no resize. */
  function stubVisualViewport({ scrollbar = 0 } = {}) {
    const whole = { offsetLeft: 0, offsetTop: 0,
                    width: 1024 - scrollbar, height: 768 - scrollbar };
    const root = document.documentElement;
    vi.spyOn(root, "clientWidth", "get").mockReturnValue(whole.width);
    vi.spyOn(root, "clientHeight", "get").mockReturnValue(whole.height);
    const vv = Object.assign(new EventTarget(), whole);
    vi.stubGlobal("visualViewport", vv);
    return {
      whole,
      resize: (to: Partial<typeof whole>) => act(() => {
        Object.assign(vv, to);
        vv.dispatchEvent(new Event("resize"));
      }),
      pan: (to: Partial<typeof whole>) => act(() => {
        Object.assign(vv, to);
        vv.dispatchEvent(new Event("scroll"));
      }),
    };
  }

  const popover = (props: { x: number; y: number; above?: number },
                   body: React.ReactNode = "body") => (
    <Popover label="topic" {...props} onClose={vi.fn()} remeasure={[]}>
      {body}
    </Popover>);
  const placed = () => {
    const { left, top } = screen.getByRole("dialog").style;
    return { left, top };
  };

  it("moves up as a keyboard comes, and back as it goes", () => {
    mockPopoverRect(300, 200);
    const view = stubVisualViewport();
    render(popover({ x: 40, y: 500, above: 470 }));
    expect(placed()).toEqual({ left: "40px", top: "500px" });
    // 0-400 shows: neither side of the anchor fits.
    view.resize({ height: 400 });
    expect(placed()).toEqual({ left: "40px", top: `${400 - 200 - 12}px` });
    view.resize(view.whole);
    expect(placed()).toEqual({ left: "40px", top: "500px" });
  });

  it("opens inside a visual viewport that is offset both ways", () => {
    mockPopoverRect(300, 200);
    const view = stubVisualViewport();
    view.resize({ offsetLeft: 100, offsetTop: 250, width: 500, height: 400 });
    // 100-600 across and 250-650 down
    const { rerender } = render(popover({ x: 700, y: 600 }));
    expect(placed()).toEqual(
      { left: `${600 - 300 - 12}px`, top: `${650 - 200 - 12}px` });
    rerender(popover({ x: 20, y: 30 }));
    expect(placed()).toEqual({ left: "112px", top: "262px" });
    rerender(popover({ x: 150, y: 640, above: 610 }));
    expect(placed()).toEqual({ left: "150px", top: `${610 - 200}px` });
  });

  it("stays above the phone's keyboard bar", () => {
    const view = stubVisualViewport();
    const bar = document.body.appendChild(document.createElement("div"));
    bar.className = "keyboard-bar";
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        return (this === bar ? new DOMRect(0, 350, 1024, 50)
          : new DOMRect(0, 0, 300, 200));
      });
    render(popover({ x: 40, y: 500 }));
    // With no keyboard the bar changes nothing.
    expect(placed().top).toBe("500px");
    view.resize({ height: 400 });
    expect(placed().top).toBe(`${350 - 200 - 12}px`);
    bar.remove();
  });

  it("uses the whole window, under its scrollbars too, when none is hidden",
    () => {
      mockPopoverRect(300, 200);
      const view = stubVisualViewport({ scrollbar: 15 });
      render(popover({ x: 2000, y: 1500 }));
      const corner = { left: `${1024 - 300 - 12}px`,
                       top: `${768 - 200 - 12}px` };
      expect(placed()).toEqual(corner);
      // A window made smaller moves nothing.
      vi.stubGlobal("innerHeight", 500);
      vi.spyOn(document.documentElement, "clientHeight", "get")
        .mockReturnValue(485);
      view.resize({ height: 485 });
      expect(placed()).toEqual(corner);
    });

  it("stays put as the visual viewport pans, and on a re-render", () => {
    const grow = mockPopoverRect(300, 200);
    const view = stubVisualViewport();
    const { rerender } = render(popover({ x: 40, y: 500 }));
    view.resize({ height: 400 });
    const before = placed();
    view.pan({ offsetTop: 150 });
    grow(300, 100);
    rerender(popover({ x: 40, y: 500 }, "other"));
    expect(placed()).toEqual(before);
  });

  /** Laid out where it was last placed, 200 tall, its field 30 tall and
   * half way down. Returns a setter for the height. */
  function layOut() {
    let height = 200;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const dialog = this.closest<HTMLElement>("[role=dialog]");
        const left = parseFloat(dialog?.style.left ?? "0");
        const top = parseFloat(dialog?.style.top ?? "0");
        return this === dialog ? new DOMRect(left, top, 300, height)
          : new DOMRect(left + 10, top + height / 2, 100, 30);
      });
    return (to: number) => { height = to; };
  }
  const form = <><input aria-label="name" /><button>Add</button></>;

  it("follows a pan that hides the focused field, in part or sideways", () => {
    layOut();
    const view = stubVisualViewport();
    render(popover({ x: 40, y: 500 }, form));
    view.resize({ height: 400 });
    expect(placed()).toEqual({ left: "40px", top: "188px" });
    screen.getByRole("textbox").focus();
    // 300-700 shows: the field's 288-318 is cut.
    view.pan({ offsetTop: 300 });
    expect(placed()).toEqual({ left: "40px", top: "488px" });
    view.pan({ offsetTop: 0 });
    expect(placed()).toEqual({ left: "40px", top: "188px" });
    view.pan({ offsetLeft: 500 });
    expect(placed()).toEqual({ left: "512px", top: "188px" });
  });

  it.each([
    ["that leaves the field in sight", "textbox", { offsetTop: 150 }],
    ["with focus on a button", "button", { offsetTop: 300 }],
    ["with focus outside the popover", null, { offsetTop: 300 }],
  ] as const)("ignores a pan %s", (_, role, to) => {
    layOut();
    const view = stubVisualViewport();
    render(<>
      <input aria-label="elsewhere" data-testid="outside" />
      {popover({ x: 40, y: 500 }, form)}
    </>);
    view.resize({ height: 400 });
    (role === null ? screen.getByTestId("outside")
      : within(screen.getByRole("dialog")).getByRole(role)).focus();
    view.pan(to);
    expect(placed()).toEqual({ left: "40px", top: "188px" });
  });

  it("ignores a scroll with the window whole", () => {
    const grow = layOut();
    const view = stubVisualViewport();
    render(popover({ x: 40, y: 500 }, form));
    screen.getByRole("textbox").focus();
    // The field is now 800 down, under the window's foot.
    grow(600);
    view.pan({});
    expect(placed().top).toBe("500px");
  });

  it("stops listening as it closes", () => {
    stubVisualViewport();
    const listens = vi.spyOn(window.visualViewport!, "addEventListener");
    const stops = vi.spyOn(window.visualViewport!, "removeEventListener");
    mockPopoverRect(300, 200);
    render(popover({ x: 40, y: 500 })).unmount();
    expect(listens.mock.calls.map(([type]) => type).sort())
      .toEqual(["resize", "scroll"]);
    expect(stops.mock.calls).toEqual(listens.mock.calls);
  });

  it("shrinks to what is left, with the focused field in sight", () => {
    const view = stubVisualViewport();
    const dialog = () => screen.getByRole("dialog");
    // 300 tall, its field 240 down, as laid out at `top` and scrolled.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this.tagName !== "INPUT") {
          const limit = parseFloat((this as HTMLElement).style.maxHeight);
          return new DOMRect(0, 0, 300, Math.min(300, limit || Infinity));
        }
        return new DOMRect(10, 240 - dialog().scrollTop, 100, 30);
      });
    render(popover({ x: 40, y: 400 }, <input autoFocus />));
    expect(dialog().style.maxHeight).toBe("");
    expect(dialog().scrollTop).toBe(0);
    view.resize({ height: 200 });
    expect(placed().top).toBe("12px");
    expect(dialog().style.maxHeight).toBe(`${200 - 24}px`);
    expect(dialog().scrollTop).toBe(240 + 30 - (200 - 24));
    view.resize(view.whole);
    expect(dialog().style.maxHeight).toBe("");
    expect(placed().top).toBe("400px");
  });
});
