import { afterEach, expect, it, vi } from "vitest";
import { placeByBlock } from "./placeByBlock";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** A popup `height` tall, up to its max-height, in a block 20 tall at `top`.
 * jsdom's window is 1024x768. */
function popupAt(top: number, height: number) {
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1024);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(768);
  const block = document.body.appendChild(document.createElement("div"));
  const popup = block.appendChild(document.createElement("div"));
  block.getBoundingClientRect = () => new DOMRect(900, top, 100, 20);
  popup.getBoundingClientRect = () => new DOMRect(0, 0, 240,
    Math.min(height, parseFloat(popup.style.maxHeight || "Infinity")));
  return popup;
}

it("goes under the block, pulled in from the window's edge", () => {
  const popup = popupAt(100, 300);
  expect(placeByBlock(popup)).toBe("under");
  expect(popup.style.top).toBe("");
  expect(popup.style.left).toBe(`${1024 - 240 - 12 - 900}px`);
});

it("goes above the block when only that fits, and back under", () => {
  const popup = popupAt(700, 300);
  expect(placeByBlock(popup)).toBe("above");
  expect(popup.style.top).toBe("-300px");
  popup.parentElement!.getBoundingClientRect = () => new DOMRect(0, 400, 9, 20);
  expect(placeByBlock(popup, { stayAbove: true })).toBe("above");
  expect(placeByBlock(popup)).toBe("under");
  expect(popup.style.top).toBe("");
});

it("shortens only what may be, where neither side has room", () => {
  const popup = popupAt(400, 700);
  expect(placeByBlock(popup)).toBe("neither");
  expect(popup.style.maxHeight).toBe("");
  expect(placeByBlock(popup, { shorten: true })).toBe("above");
  expect(popup.style.maxHeight).toBe(`${400 - 12}px`);
  expect(popup.style.top).toBe(`-${400 - 12}px`);
});
