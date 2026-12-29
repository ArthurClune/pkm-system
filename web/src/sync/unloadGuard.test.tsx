// The guard interrupts an unload only while something would be lost, and its
// listener is attached only then (one attached for the page's whole life
// disables Firefox's back/forward cache).
import { act, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { clientIdOf, fakeUnstoredEnv, uidOf } from "../test-helpers";
import { listeners } from "./listeners";
import { memReplica } from "./memReplica";
import { createOpQueue, type OpQueue } from "./opQueue";
import { guardUnload, useUnloadGuard } from "./unloadGuard";
import { createUnstoredStore } from "./unstoredStore";

function fakeQueue(risk: boolean) {
  const changed = listeners<void>();
  return {
    atRisk: () => risk,
    onAtRisk: changed.add,
    set(next: boolean) { risk = next; changed.emit(undefined); },
  };
}

function Harness({ queue, keepsUp = () => false }: {
  queue: Pick<OpQueue, "atRisk" | "onAtRisk">; keepsUp?: () => boolean;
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

/** A mounted guard over a queue whose replica never answers. */
async function guardedQueue(keepsUp: () => boolean) {
  const owner = clientIdOf("tab-a");
  const env = fakeUnstoredEnv();
  const unstored = createUnstoredStore(env.tab(owner));
  await new Promise((done) => { setTimeout(done, 0); });
  const queue = createOpQueue(
    memReplica({ enqueue: () => new Promise(() => undefined) }), { unstored });
  render(<Harness queue={queue} keepsUp={keepsUp} />);
  const write = () => queue.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]);
  return { env, queue, write };
}

test("a batch with a copy on the device is not asked about, and attaches " +
     "no listener", async () => {
  const added = vi.spyOn(window, "addEventListener");
  const { queue, write } = await guardedQueue(() => false);
  write();
  expect([queue.waiting(), queue.atRisk()]).toEqual([true, false]);
  expect(unloadAsks()).toBe(false);
  expect(added.mock.calls.map(([type]) => String(type)))
    .not.toContain("beforeunload");
});

test("a batch the storage had no room for is asked about, unless it is " +
     "about to be stored", async () => {
  let keepsUp = true;
  const { env, queue, write } = await guardedQueue(() => keepsUp);
  env.full = true;
  write();
  expect(queue.atRisk()).toBe(true);
  expect(unloadAsks()).toBe(false);
  keepsUp = false;
  expect(unloadAsks()).toBe(true);
});
