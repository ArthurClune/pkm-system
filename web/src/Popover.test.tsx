import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Popover } from "./Popover";
import { anchorAt, moveAnchor, popoverTop } from "./test-helpers";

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
  render(<Popover label="References" anchor={anchorAt(40, 60)} onClose={vi.fn()}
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
  const view = render(<Popover label="References" anchor={anchorAt(40, 60)} onClose={vi.fn()}
                               remeasure={[]}>body</Popover>);
  expect(view.container.querySelector(".block-ref-popover")).toBeNull();
  expect(screen.getByRole("dialog", { name: "References" }).parentElement)
    .toBe(document.body);
});

it("keeps an in-viewport anchor position unchanged", () => {
  mockPopoverRect(300, 150);
  render(<Popover label="References" anchor={anchorAt(40, 60)} onClose={vi.fn()}
                  remeasure={[]}>body</Popover>);
  const popover = screen.getByRole("dialog", { name: "References" });
  expect(popover.style.left).toBe("40px");
  expect(popoverTop(popover)).toBe(60);
});

it("clamps a measured popover anchored past the right/bottom edges", () => {
  mockPopoverRect(480, 300);
  render(<Popover label="References" anchor={anchorAt(2000, 1500)} onClose={vi.fn()}
                  remeasure={[]}>body</Popover>);
  const popover = screen.getByRole("dialog", { name: "References" });
  expect(popover.style.left).toBe(`${1024 - 480 - 12}px`);
  expect(popoverTop(popover)).toBe(768 - 300 - 12);
});

it("goes above its anchor only where it does not fit under", () => {
  mockPopoverRect(300, 150);
  const at = (y: number, above: number) => (
    <Popover label="due date" anchor={anchorAt(40, y, above)}
             onClose={vi.fn()} remeasure={[]}>body</Popover>);
  const view = render(at(700, 670));
  const popover = screen.getByRole("dialog", { name: "due date" });
  expect(popoverTop(popover)).toBe(670 - 150);
  view.rerender(at(600, 570));
  expect(popoverTop(popover)).toBe(600);
});

it("is held by its foot above its anchor, so that it grows away from it", () => {
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(768);
  mockPopoverRect(300, 150);
  render(<Popover label="due date" anchor={anchorAt(40, 700, 670)}
                  onClose={vi.fn()} remeasure={[]}>body</Popover>);
  const { style } = screen.getByRole("dialog", { name: "due date" });
  expect(style.top).toBe("");
  expect(style.bottom).toBe(`${768 - 670}px`);
});

it("re-clamps when a value changes, and only then", () => {
  const resize = mockPopoverRect(200, 100);
  const anchor = anchorAt(2000, 1500);
  const view = render(
    <Popover label="References" anchor={anchor} onClose={vi.fn()}
             remeasure={["loading"]}>loading…</Popover>);
  const popover = screen.getByRole("dialog", { name: "References" });
  expect(popover.style.left).toBe(`${1024 - 200 - 12}px`);

  // content swap the caller declared: taller/wider rows replace the spinner
  resize(480, 300);
  view.rerender(
    <Popover label="References" anchor={anchor} onClose={vi.fn()}
             remeasure={["rows"]}>rows</Popover>);
  expect(popover.style.left).toBe(`${1024 - 480 - 12}px`);
  expect(popoverTop(popover)).toBe(768 - 300 - 12);

  // a re-render the caller did NOT declare must not re-measure: the position
  // is the caller's contract, not a resize observer's
  resize(100, 50);
  view.rerender(
    <Popover label="References" anchor={anchor} onClose={vi.fn()}
             remeasure={["rows"]}>rows again</Popover>);
  expect(popover.style.left).toBe(`${1024 - 480 - 12}px`);
});

it("goes to another anchor when given one", () => {
  mockPopoverRect(300, 150);
  const view = render(
    <Popover label="References" anchor={anchorAt(40, 60)} onClose={vi.fn()}
             remeasure={[]}>body</Popover>);
  const popover = screen.getByRole("dialog", { name: "References" });
  expect(popover.style.left).toBe("40px");
  view.rerender(
    <Popover label="References" anchor={anchorAt(90, 110)} onClose={vi.fn()}
             remeasure={[]}>body</Popover>);
  expect(popover.style.left).toBe("90px");
  expect(popoverTop(popover)).toBe(110);
});

it("closes on Escape and on an outside mousedown, but not on one inside", () => {
  mockPopoverRect(300, 150);
  const onClose = vi.fn();
  render(<Popover label="References" anchor={anchorAt(0, 0)} onClose={onClose}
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

  const popover = (anchor: Element, body: React.ReactNode = "body") => (
    <Popover label="topic" anchor={anchor} onClose={vi.fn()} remeasure={[]}>
      {body}
    </Popover>);
  const placed = () => {
    const dialog = screen.getByRole("dialog");
    return { left: dialog.style.left, top: `${popoverTop(dialog)}px` };
  };

  it("moves up as a keyboard comes, and back as it goes", () => {
    mockPopoverRect(300, 200);
    const view = stubVisualViewport();
    render(popover(anchorAt(40, 500, 470)));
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
    const { rerender } = render(popover(anchorAt(700, 600)));
    expect(placed()).toEqual(
      { left: `${600 - 300 - 12}px`, top: `${570 - 200}px` });
    rerender(popover(anchorAt(20, 30)));
    expect(placed()).toEqual({ left: "112px", top: "262px" });
    rerender(popover(anchorAt(150, 640, 610)));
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
    render(popover(anchorAt(40, 500)));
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
      render(popover(anchorAt(2000, 1500)));
      const corner = { left: `${1024 - 300 - 12}px`,
                       top: `${768 - 200 - 12}px` };
      expect(placed()).toEqual(corner);
      // A window made smaller takes it along.
      vi.stubGlobal("innerHeight", 500);
      vi.spyOn(document.documentElement, "clientHeight", "get")
        .mockReturnValue(485);
      view.resize({ height: 485 });
      expect(placed()).toEqual({ ...corner, top: `${500 - 200 - 12}px` });
    });

  it("stays put as the visual viewport pans, and on a re-render", () => {
    const grow = mockPopoverRect(300, 200);
    const view = stubVisualViewport();
    const anchor = anchorAt(40, 500);
    const { rerender } = render(popover(anchor));
    view.resize({ height: 400 });
    const { style } = screen.getByRole("dialog");
    const before = style.cssText;
    view.pan({ offsetTop: 150 });
    grow(300, 100);
    rerender(popover(anchor, "other"));
    expect(style.cssText).toBe(before);
  });

  /** Laid out where it was last placed, 200 tall, its field 30 tall and
   * half way down. Returns a setter for the height. */
  function layOut() {
    let height = 200;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const dialog = this.closest<HTMLElement>("[role=dialog]");
        const left = parseFloat(dialog?.style.left ?? "0");
        const foot = parseFloat(dialog?.style.bottom || "NaN");
        const top = Number.isNaN(foot) ? parseFloat(dialog?.style.top || "0")
          : document.documentElement.clientHeight - foot - height;
        return this === dialog ? new DOMRect(left, top, 300, height)
          : new DOMRect(left + 10, top + height / 2, 100, 30);
      });
    return (to: number) => { height = to; };
  }
  const form = <><input aria-label="name" /><button>Add</button></>;

  it("follows a pan that hides the focused field, in part or sideways", () => {
    layOut();
    const view = stubVisualViewport();
    render(popover(anchorAt(40, 500), form));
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
      {popover(anchorAt(40, 500), form)}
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
    render(popover(anchorAt(40, 500), form));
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
    render(popover(anchorAt(40, 500))).unmount();
    expect(listens.mock.calls.map(([type]) => type).sort())
      .toEqual(["resize", "scroll"]);
    expect(stops.mock.calls).toEqual(listens.mock.calls);
  });

  it("shrinks to what is left, with the focused field in sight", () => {
    const view = stubVisualViewport();
    const dialog = () => screen.getByRole("dialog");
    const room = (el: HTMLElement) =>
      parseFloat(el.style.getPropertyValue("--popover-room"));
    // 300 tall, its field 240 down, as laid out at `top` and scrolled.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this.tagName !== "INPUT") {
          const limit = room(this as HTMLElement);
          return new DOMRect(0, 0, 300, Math.min(300, limit || Infinity));
        }
        return new DOMRect(10, 240 - dialog().scrollTop, 100, 30);
      });
    render(popover(anchorAt(40, 400), <input autoFocus />));
    expect(room(dialog())).toBeGreaterThan(300);
    expect(dialog().scrollTop).toBe(0);
    view.resize({ height: 200 });
    expect(placed().top).toBe("12px");
    expect(room(dialog())).toBe(200 - 24);
    expect(dialog().scrollTop).toBe(240 + 30 - (200 - 24));
    view.resize(view.whole);
    expect(room(dialog())).toBeGreaterThan(300);
    expect(placed().top).toBe("400px");
  });
});

describe("as something scrolls", () => {
  let frames: FrameRequestCallback[];
  beforeEach(() => {
    frames = [];
    vi.stubGlobal("requestAnimationFrame",
                  (run: FrameRequestCallback) => frames.push(run));
    vi.stubGlobal("cancelAnimationFrame",
                  (id: number) => { frames[id - 1] = () => undefined; });
    mockPopoverRect(300, 150);
  });
  const nextFrame = () => act(() => {
    for (const run of frames.splice(0)) run(0);
  });
  const show = (anchor: Element, body: React.ReactNode = "body") => (
    <Popover label="topic" anchor={anchor} onClose={vi.fn()} remeasure={[]}>
      {body}
    </Popover>);
  const top = () => `${popoverTop(screen.getByRole("dialog"))}px`;

  it("goes with its anchor, once in a frame, whatever scrolls", () => {
    const anchor = anchorAt(40, 300);
    render(show(anchor));
    moveAnchor(anchor, 40, 260);
    const reads = vi.spyOn(anchor, "getBoundingClientRect");
    fireEvent.scroll(document);
    fireEvent.scroll(document.body.appendChild(document.createElement("div")));
    fireEvent.scroll(document);
    expect(reads).not.toHaveBeenCalled();
    nextFrame();
    expect(reads).toHaveBeenCalledTimes(1);
    expect(top()).toBe("260px");
    moveAnchor(anchor, 40, 500);
    fireEvent.scroll(document);
    nextFrame();
    expect(top()).toBe("500px");
  });

  it("stops at the window's edge when its anchor goes past it", () => {
    const anchor = anchorAt(40, 300);
    render(show(anchor));
    for (const [y, at] of [[-900, 12], [2000, 768 - 150 - 12], [300, 300]]) {
      moveAnchor(anchor, 40, y);
      fireEvent.scroll(document);
      nextFrame();
      expect(top()).toBe(`${at}px`);
    }
  });

  it("ignores a scroll of its own content", () => {
    const anchor = anchorAt(40, 300);
    render(show(anchor, <ul />));
    moveAnchor(anchor, 40, 260);
    fireEvent.scroll(screen.getByRole("dialog"));
    fireEvent.scroll(screen.getByRole("list"));
    expect(frames).toEqual([]);
  });

  it("does not move on a re-render, though its anchor has", () => {
    const anchor = anchorAt(40, 300);
    const { rerender } = render(show(anchor));
    moveAnchor(anchor, 40, 260);
    rerender(show(anchor, "other"));
    expect(top()).toBe("300px");
  });

  it("stays, with what was typed, once its anchor is off the page", () => {
    const anchor = anchorAt(40, 300);
    render(show(anchor, <input />));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "ab" } });
    anchor.remove();
    moveAnchor(anchor, 0, 0);
    fireEvent.scroll(document);
    nextFrame();
    expect(top()).toBe("300px");
    expect(screen.getByRole("textbox")).toHaveValue("ab");
  });

  it("stops listening, and drops a waiting frame, as it closes", () => {
    const anchor = anchorAt(40, 300);
    const { unmount } = render(show(anchor));
    fireEvent.scroll(document);
    const reads = vi.spyOn(anchor, "getBoundingClientRect");
    unmount();
    nextFrame();
    fireEvent.scroll(document);
    expect(frames).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });
});
