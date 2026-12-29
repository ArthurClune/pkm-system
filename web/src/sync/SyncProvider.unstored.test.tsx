// SyncProvider gives its queue the page's store of text not yet stored, and
// publishes how much of what is unsent has a copy there.
import { act, render } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { clientIdOf, fakeUnstoredEnv, uidOf } from "../test-helpers";
import { memReplica } from "./memReplica";
import { SyncProvider, useSyncActions, useSyncHealth, type SyncHealth }
  from "./SyncProvider";
import type { SyncActions } from "./session";
import { createUnstoredStore } from "./unstoredStore";

const page = vi.hoisted(() => ({ store: null as unknown }));
vi.mock("./appUnstored", () => ({
  get appUnstored() { return page.store; },
}));

/** A provider with a full disk, its socket closed, and what it publishes. */
async function mounted() {
  const env = fakeUnstoredEnv();
  page.store = createUnstoredStore(env.tab(clientIdOf("tab-a")));
  await new Promise((done) => { setTimeout(done, 0); });
  const seen: { actions?: SyncActions; health?: SyncHealth } = {};
  function Grab() {
    seen.actions = useSyncActions();
    seen.health = useSyncHealth();
    return null;
  }
  const replica = memReplica({
    enqueue: async () => { throw new Error("SQLITE_IOERR: disk I/O error"); },
  });
  render(<SyncProvider replica={replica}><Grab /></SyncProvider>);
  const write = async (): Promise<void> => {
    act(() => {
      seen.actions!.enqueue([{ op: "delete", uid: uidOf("tuid-u1") }]);
    });
    await act(async () => { await seen.actions!.settled(); });
  };
  return { env, write, health: () => seen.health };
}

function unloadAsks(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

test("a lane entry with a copy on the device is counted apart, and a reload " +
     "asks nothing", async () => {
  const { write, health } = await mounted();
  await write();
  expect(health()).toMatchObject(
    { pending: 1, unsentInMemory: 0, keptOnDevice: 1 });
  expect(unloadAsks()).toBe(false);
});

test("one the storage had no room for is only in memory, and a reload asks",
async () => {
  const { env, write, health } = await mounted();
  env.full = true;
  await write();
  expect(health()).toMatchObject(
    { pending: 1, unsentInMemory: 1, keptOnDevice: 0 });
  expect(unloadAsks()).toBe(true);
});
