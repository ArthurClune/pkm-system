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

describe("useToday at midnight", () => {
  const HOUR = 60 * 60 * 1000;

  function Probe() {
    return <>{useToday()}</>;
  }
  const shows = (day: string) =>
    expect(screen.getByText(day)).toBeInTheDocument();
  const advance = (ms: number) =>
    act(() => { vi.advanceTimersByTime(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 23, 23, 59, 30));
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("turns the day with no event, night after night", () => {
    render(<Probe />);
    advance(30_000 - 1);
    shows("2026-12-23");
    advance(1);
    shows("2026-12-24");
    advance(24 * HOUR);
    shows("2026-12-25");
  });

  it("keeps one timer for all subscribers, and none without them", () => {
    const before = vi.getTimerCount();
    const view = render(<><Probe /><Probe /></>);
    expect(vi.getTimerCount()).toBe(before + 1);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(vi.getTimerCount()).toBe(before + 1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(before);
    render(<Probe />);
    expect(vi.getTimerCount()).toBe(before + 1);
  });

  // As after a night asleep, which a timer does not count.
  it("turns the day within the hour of a clock that jumped, unasked", () => {
    vi.setSystemTime(new Date(2026, 11, 23, 9));
    let renders = 0;
    function Counted() {
      renders += 1;
      return <Probe />;
    }
    render(<Counted />);
    advance(5 * HOUR);
    shows("2026-12-23");
    expect(renders).toBe(1);
    vi.setSystemTime(new Date(2026, 11, 24, 8));
    advance(HOUR);
    shows("2026-12-24");
  });

  it("waits again when the timer comes before the day has turned", () => {
    render(<Probe />);
    vi.setSystemTime(new Date(2026, 11, 23, 23, 59));
    advance(30_000);
    shows("2026-12-23");
    advance(30_000);
    shows("2026-12-24");
  });

  it("re-aims at the next midnight after waking on a later day", () => {
    render(<Probe />);
    vi.setSystemTime(new Date(2026, 11, 26, 23));
    act(() => { window.dispatchEvent(new Event("focus")); });
    shows("2026-12-26");
    advance(HOUR);
    shows("2026-12-27");
  });

  it.each([
    ["23 hour", [2027, 2, 27], 23, "2027-03-28", "2027-03-29"],
    ["25 hour", [2026, 9, 24], 25, "2026-10-25", "2026-10-26"],
  ] as const)("turns at local midnight across a %s day",
    (_, [year, month, day], hours, short, next) => {
      vi.stubEnv("TZ", "Europe/London");
      vi.setSystemTime(new Date(year, month, day, 23, 59, 30));
      render(<Probe />);
      advance(30_000);
      shows(short);
      advance(hours * HOUR - 1);
      shows(short);
      advance(1);
      shows(next);
    });
});
