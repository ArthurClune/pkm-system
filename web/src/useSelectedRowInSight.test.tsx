import { render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useSelectedRowInSight } from "./useSelectedRowInSight";

const ROW = 20;
const BORDER = 1;
const TOP = 100;
let height = 60;

// jsdom lays nothing out: a list of ROW px rows, `height` px of it in sight.
beforeEach(() => {
  height = 60;
  vi.spyOn(Element.prototype, "clientHeight", "get")
    .mockImplementation(() => height);
  vi.spyOn(Element.prototype, "clientTop", "get")
    .mockImplementation(() => BORDER);
  vi.spyOn(Element.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: Element) {
      const list = this.closest("[role=listbox]")!;
      const at = [...list.children].indexOf(this);
      return at < 0 ? new DOMRect(0, TOP, 0, height + 2 * BORDER)
        : new DOMRect(0, TOP + BORDER + at * ROW - list.scrollTop, 0, ROW);
    });
});
afterEach(() => vi.restoreAllMocks());

function List({ selected, labels }: { selected: number; labels: string[] }) {
  const list = useRef<HTMLDivElement>(null);
  useSelectedRowInSight(list, selected, labels);
  if (labels.length === 0) return null;
  return (
    <div role="listbox" ref={list}>
      {labels.map((label, i) => (
        <div key={label} role="option" aria-selected={i === selected} />
      ))}
    </div>
  );
}

const TEN = Array.from({ length: 10 }, (_, i) => `row ${i}`);

function mount(selected: number) {
  const view = render(<List selected={selected} labels={TEN} />);
  return {
    show: (next: number, labels = TEN) =>
      view.rerender(<List selected={next} labels={[...labels]} />),
    list: () => view.getByRole("listbox"),
  };
}

test("scrolls only as far as the selected row needs, down and up", () => {
  const { show, list } = mount(0);
  show(2);
  expect(list().scrollTop).toBe(0);
  show(3);
  expect(list().scrollTop).toBe(ROW);
  show(9);
  expect(list().scrollTop).toBe(7 * ROW);
  show(8);
  expect(list().scrollTop).toBe(7 * ROW);
  show(2);
  expect(list().scrollTop).toBe(2 * ROW);
});

test("a render that changes nothing leaves the reader's own scroll", () => {
  const { show, list } = mount(0);
  list().scrollTop = 4 * ROW;
  show(0);
  expect(list().scrollTop).toBe(4 * ROW);
});

test("other rows, or a shorter list, bring the selected row back", () => {
  const { show, list } = mount(0);
  list().scrollTop = 4 * ROW;
  show(0, TEN.slice(1));
  expect(list().scrollTop).toBe(0);
  show(2, TEN.slice(1));
  height = 40;
  show(2, TEN.slice(1));
  expect(list().scrollTop).toBe(ROW);
});

test("with nothing selected, other rows are shown from the first", () => {
  const { show, list } = mount(9);
  expect(list().scrollTop).toBe(7 * ROW);
  show(-1);
  expect(list().scrollTop).toBe(0);
});

test("a list that closed and opened again is a new one", () => {
  const { show, list } = mount(9);
  show(9, []);
  show(9);
  expect(list().scrollTop).toBe(7 * ROW);
});
