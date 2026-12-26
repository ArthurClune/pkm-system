import { afterEach, expect, it, vi } from "vitest";
import { placeList, placePicker } from "./placeByBlock";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** A popup `height` tall, up to its max-height, in a block of 20px lines,
 * from `top` to `bottom`, with the caret at its end. jsdom's window is
 * 1024x768. */
function popupAt(top: number, height: number, bottom = top + 20) {
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1024);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(768);
  const block = document.body.appendChild(document.createElement("div"));
  const input = block.appendChild(document.createElement("textarea"));
  const popup = block.appendChild(document.createElement("div"));
  input.style.lineHeight = "20px";
  const moveTo = (y: number, end = y + 20) => {
    vi.spyOn(input, "clientHeight", "get").mockReturnValue(end - y);
    block.getBoundingClientRect = input.getBoundingClientRect =
      () => new DOMRect(900, y, 100, end - y);
  };
  moveTo(top, bottom);
  const size = { height };
  popup.getBoundingClientRect = () => new DOMRect(0, 0, 240,
    Math.min(size.height, parseFloat(popup.style.maxHeight || "Infinity")));
  return { popup, input, moveTo, size };
}

it("goes under the block, pulled in from the window's edge", () => {
  const { popup, input } = popupAt(100, 300);
  expect(placeList(popup, input, null)).toEqual({ byLine: false, side: "under" });
  expect(popup.style.top).toBe("");
  expect(popup.style.left).toBe(`${1024 - 240 - 12 - 900}px`);
});

it("goes above the block when only that fits, and stays there", () => {
  const { popup, input, moveTo } = popupAt(700, 300);
  const was = placeList(popup, input, null);
  expect(was).toEqual({ byLine: false, side: "above" });
  expect(popup.style.top).toBe("-300px");
  moveTo(400);
  expect(placeList(popup, input, was).side).toBe("above");
  expect(placeList(popup, input, null).side).toBe("under");
  expect(popup.style.top).toBe("");
});

it("shortens the list, but not the picker, where neither side has room", () => {
  const { popup, input } = popupAt(400, 700);
  placePicker(popup, input);
  expect(popup.style.maxHeight).toBe("");
  expect(popup.style.top).toBe("20px");
  expect(placeList(popup, input, null).side).toBe("above");
  expect(popup.style.maxHeight).toBe(`${400 - 12}px`);
  expect(popup.style.top).toBe(`-${400 - 12}px`);
});

it("goes beside the caret's line where the block leaves no room", () => {
  const { popup, input, moveTo, size } = popupAt(-500, 300, 740);
  const was = placeList(popup, input, null);
  expect(was).toEqual({ byLine: true, side: "above" });
  expect(popup.style.maxHeight).toBe("");
  expect(popup.style.top).toBe(`${1240 - 20 - 300}px`);
  // Short enough now for the room above the block, and still by the line.
  moveTo(100, 740);
  size.height = 60;
  expect(placeList(popup, input, was).byLine).toBe(true);
  expect(popup.style.top).toBe(`${640 - 20 - 60}px`);
  expect(placeList(popup, input, null).byLine).toBe(false);
  placePicker(popup, input);
  expect(popup.style.top).toBe("-60px");
});

it("keeps a list scrolled where it was", () => {
  const { popup, input } = popupAt(400, 700);
  placeList(popup, input, null);
  let scrolled = 90;
  vi.spyOn(popup, "scrollTop", "get").mockImplementation(() => scrolled);
  vi.spyOn(popup, "scrollTop", "set").mockImplementation(
    (y) => { scrolled = y; });
  // As in a browser: with the limit off there is nothing to scroll.
  const measure = popup.getBoundingClientRect;
  popup.getBoundingClientRect = () => {
    if (popup.style.maxHeight === "") scrolled = 0;
    return measure();
  };
  placeList(popup, input, null);
  expect(popup.scrollTop).toBe(90);
});
