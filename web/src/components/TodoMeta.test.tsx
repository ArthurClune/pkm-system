import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tokenizeBlock } from "../grammar/tokenize";
import { isoDateOf as iso } from "../test-mint";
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
