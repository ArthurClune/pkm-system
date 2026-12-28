import { render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRoomForNotice } from "./useRoomForNotice";

let height = 40;
beforeEach(() => {
  height = 40;
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get")
    .mockImplementation(() => height);
});
afterEach(() => { vi.restoreAllMocks(); });

const room = () => document.documentElement.style.scrollPaddingTop;

function Outline({ notice }: { notice: string | null }) {
  const ref = useRef<HTMLDivElement>(null);
  useRoomForNotice(ref, notice);
  return <div ref={ref}>{notice && <p className="edit-notice">{notice}</p>}</div>;
}

it("measures the notice again when the window changes size", () => {
  const { rerender } = render(<Outline notice="no" />);
  expect(room()).toBe("44px");
  height = 60;
  window.dispatchEvent(new Event("resize"));
  expect(room()).toBe("64px");
  rerender(<Outline notice={null} />);
  window.dispatchEvent(new Event("resize"));
  expect(room()).toBe("");
});

it("leaves the room that another day's notice needs", () => {
  const days = (first: string | null, second: string | null) =>
    <><Outline notice={first} /><Outline notice={second} /></>;
  const { rerender } = render(days("no", "no"));
  rerender(days(null, "no"));
  expect(room()).toBe("44px");
  rerender(days(null, null));
  expect(room()).toBe("");
});
