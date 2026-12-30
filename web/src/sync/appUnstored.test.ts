// The page's own store, built over whatever storage and locks the browser has.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { BlockOp } from "../api/ops";
import { batchIdOf, clientIdOf, fakeUnstoredEnv, uidOf } from "../test-helpers";

const OPS: BlockOp[] = [{ op: "delete", uid: uidOf("tuid-u1") }];
const B1 = batchIdOf("b1");

const stubLocks = (locks: unknown): void => {
  vi.stubGlobal("navigator", { locks });
};

/** Whether a page load in this browser keeps a batch once it has its lock. */
async function keeps(): Promise<boolean> {
  const { appUnstored } = await import("./appUnstored");
  await new Promise((done) => { setTimeout(done, 0); });
  return appUnstored.putBatch(B1, OPS, null);
}

beforeEach(() => { vi.resetModules(); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("keeps a batch under this page load's name", async () => {
  stubLocks(fakeUnstoredEnv().tab(clientIdOf("any")).locks);
  await expect(keeps()).resolves.toBe(true);
  const { clientId } = await import("./opQueue");
  const { entryKey } = await import("./unstoredCore");
  expect(localStorage.getItem(entryKey(clientId, B1))).not.toBeNull();
});

test("hears another tab's writes", async () => {
  const env = fakeUnstoredEnv();
  stubLocks(env.tab(clientIdOf("any")).locks);
  const { appUnstored } = await import("./appUnstored");
  const { entryKey, serialiseEntry } = await import("./unstoredCore");
  const heard = vi.fn();
  const stop = appUnstored.onLaterClaim((claim) => {
    heard(claim.entries.map((e) => e.id));
    claim.release();
  });
  const key = entryKey(clientIdOf("tab-b"), B1);
  localStorage.setItem(key, serialiseEntry({
    kind: "batch", id: B1, order: 1, replica: true, seen: null, ops: OPS,
    takesIn: null,
  }));
  window.dispatchEvent(new StorageEvent("storage", { key }));
  await vi.waitFor(() => { expect(heard).toHaveBeenCalledWith([B1]); });
  stop();
});

describe("a page load whose request for its lock failed", () => {
  const visibility = (state: DocumentVisibilityState) => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  };

  test.each([
    ["the page is shown again", () =>
      window.dispatchEvent(new Event("pageshow")), true],
    ["the tab is", () => visibility("visible"), true],
    ["it is hidden", () => visibility("hidden"), false],
  ])("when %s", async (_when, happen, kept) => {
    const { locks } = fakeUnstoredEnv().tab(clientIdOf("any"));
    const request = vi.fn(locks.request).mockRejectedValueOnce(
      new DOMException("no", "InvalidStateError"));
    stubLocks({ request });
    await expect(keeps()).resolves.toBe(false);
    happen();
    await expect(keeps()).resolves.toBe(kept);
    expect(request).toHaveBeenCalledTimes(kept ? 2 : 1);
  });
});

test("keeps nothing in a browser with no Web Locks", async () => {
  stubLocks(undefined);
  await expect(keeps()).resolves.toBe(false);
});

test("keeps nothing where reading localStorage throws", async () => {
  stubLocks(fakeUnstoredEnv().tab(clientIdOf("any")).locks);
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  });
  await expect(keeps()).resolves.toBe(false);
});

test("keeps nothing where reading the locks throws", async () => {
  vi.stubGlobal("navigator", {
    get locks(): unknown { throw new DOMException("no", "SecurityError"); },
  });
  await expect(keeps()).resolves.toBe(false);
});
