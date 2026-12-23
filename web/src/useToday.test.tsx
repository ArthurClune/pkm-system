import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TodoMeta } from "./components/TodoMeta";
import { isoDateOf } from "./test-mint";
import { useToday } from "./useToday";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 23, 23, 59));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const wakes = [
  ["visibilitychange", () => document.dispatchEvent(
    new Event("visibilitychange"))],
  ["focus", () => window.dispatchEvent(new Event("focus"))],
] as const;

describe("useToday", () => {
  it.each(wakes)("turns Today overdue on %s after midnight", (_, wake) => {
    render(<TodoMeta state="TODO" due={isoDateOf("2026-12-23")} />);
    expect(screen.getByText("Today")).toBeInTheDocument();
    vi.setSystemTime(new Date(2026, 11, 24, 8));
    act(() => { wake(); });
    const late = screen.getByText("Wed 23 Dec");
    expect(late.textContent).toBe("Overdue, due Wed 23 Dec");
    expect(late.className).toBe("todo-due overdue");
  });

  it.each(wakes)("causes no render on %s the same day", (_, wake) => {
    let renders = 0;
    function Probe() {
      renders += 1;
      return <>{useToday()}</>;
    }
    render(<Probe />);
    const before = renders;
    act(() => { wake(); });
    expect(renders).toBe(before);
    expect(screen.getByText("2026-12-23")).toBeInTheDocument();
  });

  it("shares one listener between chips and drops it with the last", () => {
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const focus = (spy: typeof added | typeof removed) =>
      spy.mock.calls.filter((c) => String(c[0]) === "focus").length;
    const due = isoDateOf("2026-12-25");
    const view = render(
      <>
        <TodoMeta state="TODO" due={due} />
        <TodoMeta state="TODO" due={due} />
      </>);
    expect(focus(added)).toBe(1);
    expect(focus(removed)).toBe(0);
    view.unmount();
    expect(focus(removed)).toBe(1);
  });
});
