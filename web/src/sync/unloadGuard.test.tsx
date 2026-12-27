// The guard interrupts an unload only while something would be lost, and its
// listener is attached only then (one attached for the page's whole life
// disables Firefox's back/forward cache).
import { act, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { listeners } from "./listeners";
import { guardUnload, useUnloadGuard } from "./unloadGuard";

function fakeQueue(risk: boolean) {
  const changed = listeners<void>();
  return {
    atRisk: () => risk,
    onAtRisk: changed.add,
    set(next: boolean) { risk = next; changed.emit(undefined); },
  };
}

function Harness({ queue, keepsUp = () => false }: {
  queue: ReturnType<typeof fakeQueue>; keepsUp?: () => boolean;
}) {
  useUnloadGuard(queue, keepsUp);
  return null;
}

function unloadAsks(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

afterEach(() => vi.restoreAllMocks());

test("asks while the queue is at risk, and not before or after", () => {
  const queue = fakeQueue(false);
  render(<Harness queue={queue} />);
  expect(unloadAsks()).toBe(false);
  act(() => queue.set(true));
  expect(unloadAsks()).toBe(true);
  act(() => queue.set(false));
  expect(unloadAsks()).toBe(false);
});

test("a batch that is about to be stored is not asked about", () => {
  render(<Harness queue={fakeQueue(true)} keepsUp={() => true} />);
  expect(unloadAsks()).toBe(false);
});

test("asks about a write made before it mounted, and lets go on unmount", () => {
  const { unmount } = render(<Harness queue={fakeQueue(true)} />);
  expect(unloadAsks()).toBe(true);
  unmount();
  expect(unloadAsks()).toBe(false);
});

test("one listener serves every owner, attached until the last lets go", () => {
  const removed = vi.spyOn(window, "removeEventListener");
  const [a, b] = [Symbol("a"), Symbol("b")];
  guardUnload(a, () => true);
  guardUnload(b, () => false);
  expect(unloadAsks()).toBe(true);
  guardUnload(a, null);
  expect(removed).not.toHaveBeenCalled();
  expect(unloadAsks()).toBe(false);
  guardUnload(b, null);
  expect(removed).toHaveBeenCalledTimes(1);
});

test("an owner that saves as the page goes does not make another ask", () => {
  const [draft, queue] = [Symbol("draft"), Symbol("queue")];
  guardUnload(draft, () => {
    guardUnload(draft, null);
    guardUnload(queue, () => true); // the write it made is not stored yet
    return false;
  });
  expect(unloadAsks()).toBe(false);
  expect(unloadAsks()).toBe(true); // still waiting by the next one
  guardUnload(queue, null);
});
