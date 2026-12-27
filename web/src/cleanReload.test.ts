import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HEALTH_PROBE_TIMEOUT_MS, cleanReload,
         reloadPage } from "./cleanReload";

afterEach(() => vi.unstubAllGlobals());

interface Stubs {
  health?: (url: string, init?: RequestInit) => Promise<Response>;
  unregister?: () => Promise<boolean>;
  deleteCache?: (name: string) => Promise<boolean>;
  serviceWorker?: boolean;
}

function stub({ health = async () => new Response("ok"),
                unregister = async () => true,
                deleteCache = async () => true,
                serviceWorker = true }: Stubs = {}) {
  const fetchMock = vi.fn(health);
  const unregisterMock = vi.fn(unregister);
  const deleteMock = vi.fn(deleteCache);
  const location = { assign: vi.fn(), reload: vi.fn() };
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("location", location);
  vi.stubGlobal("caches", {
    keys: async () => ["workbox-precache-v2", "pkm-assets"],
    delete: deleteMock,
  });
  vi.stubGlobal("navigator", {
    ...navigator,
    serviceWorker: serviceWorker
      ? { getRegistrations: async () => [{ unregister: unregisterMock },
                                          { unregister: unregisterMock }] }
      : undefined,
  });
  return { fetchMock, unregisterMock, deleteMock, location };
}

it("with the server up, drops the service worker and caches, then loads /",
   async () => {
  const s = stub();
  await cleanReload();
  expect(s.fetchMock).toHaveBeenCalledWith(
    "/healthz", expect.objectContaining({ cache: "no-store" }));
  expect(s.unregisterMock).toHaveBeenCalledTimes(2);
  expect(s.deleteMock.mock.calls.map((c) => c[0]))
    .toEqual(["workbox-precache-v2", "pkm-assets"]);
  expect(s.location.assign).toHaveBeenCalledWith("/");
  expect(s.location.reload).not.toHaveBeenCalled();
});

it("with the server unreachable, only reloads, keeping the offline shell",
   async () => {
  const s = stub({ health: async () => { throw new TypeError("Failed"); } });
  await cleanReload();
  expect(s.unregisterMock).not.toHaveBeenCalled();
  expect(s.deleteMock).not.toHaveBeenCalled();
  expect(s.location.assign).not.toHaveBeenCalled();
  expect(s.location.reload).toHaveBeenCalledOnce();
});

it("with the server answering an error, only reloads", async () => {
  const s = stub({ health: async () => new Response("", { status: 502 }) });
  await cleanReload();
  expect(s.unregisterMock).not.toHaveBeenCalled();
  expect(s.deleteMock).not.toHaveBeenCalled();
  expect(s.location.reload).toHaveBeenCalledOnce();
});

it("still loads / when unregistering and deleting fail", async () => {
  const s = stub({
    unregister: async () => { throw new Error("no"); },
    deleteCache: async () => { throw new Error("no"); },
  });
  await cleanReload();
  expect(s.location.assign).toHaveBeenCalledWith("/");
});

it("without the service worker API, still clears caches and loads /",
   async () => {
  const s = stub({ serviceWorker: false });
  await cleanReload();
  expect(s.deleteMock).toHaveBeenCalledTimes(2);
  expect(s.location.assign).toHaveBeenCalledWith("/");
});

it("treats a health probe that never answers as unreachable", async () => {
  vi.useFakeTimers();
  try {
    // settles only when the probe's own signal aborts it
    const s = stub({
      health: (_url, init) => new Promise<Response>((_ok, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason);
        });
      }),
    });
    const done = cleanReload();
    await vi.advanceTimersByTimeAsync(HEALTH_PROBE_TIMEOUT_MS);
    await done;
    expect(s.location.reload).toHaveBeenCalledOnce();
    expect(s.unregisterMock).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

describe("reloadPage", () => {
  it("reloads in place, keeping the service worker and the caches",
     async () => {
    const s = stub();
    expect(await reloadPage(() => true)).toBe(true);
    expect(s.location.reload).toHaveBeenCalledOnce();
    expect(s.location.assign).not.toHaveBeenCalled();
    expect(s.unregisterMock).not.toHaveBeenCalled();
    expect(s.deleteMock).not.toHaveBeenCalled();
  });

  it.each<[string, Stubs["health"]]>([
    ["does not answer", async () => { throw new TypeError("Failed"); }],
    ["answers an error", async () => new Response("", { status: 502 })],
  ])("does nothing when the server %s", async (_, health) => {
    const s = stub({ health });
    expect(await reloadPage(() => true)).toBe(false);
    expect(s.location.reload).not.toHaveBeenCalled();
  });

  describe("with a chunk's preload link on the page", () => {
    const CHUNK = "http://localhost/app-assets/Part-1.js";
    beforeEach(() => {
      const link = document.createElement("link");
      link.rel = "modulepreload";
      link.href = CHUNK;
      document.head.append(link);
    });
    afterEach(() => { document.head.replaceChildren(); });

    it("asks for the chunk again before it reloads", async () => {
      let answer!: (r: Response) => void;
      const chunk = new Promise<Response>((ok) => { answer = ok; });
      const s = stub({ health: (url) =>
        url === CHUNK ? chunk : Promise.resolve(new Response("ok")) });
      const done = reloadPage(() => true);
      await vi.waitFor(() => {
        expect(s.fetchMock.mock.calls.map((c) => c[0]))
          .toEqual([CHUNK, "/healthz"]);
      });
      expect(s.location.reload).not.toHaveBeenCalled();
      answer(new Response(""));
      expect(await done).toBe(true);
      expect(s.location.reload).toHaveBeenCalledOnce();
    });

    it("asks whether it is still wanted after the last wait", async () => {
      let answer!: (r: Response) => void;
      const chunk = new Promise<Response>((ok) => { answer = ok; });
      const s = stub({ health: (url) =>
        url === CHUNK ? chunk : Promise.resolve(new Response("ok")) });
      let wanted = true;
      const done = reloadPage(() => wanted);
      await vi.waitFor(() => { expect(s.fetchMock).toHaveBeenCalledTimes(2); });
      wanted = false;
      answer(new Response(""));
      await done;
      expect(s.location.reload).not.toHaveBeenCalled();
    });

    it("waits once, though the server and the chunk are both slow",
       async () => {
      vi.useFakeTimers();
      try {
        const s = stub({ health: (url, init) =>
          new Promise<Response>((ok, reject) => {
            if (url !== CHUNK) {
              setTimeout(() => ok(new Response("ok")),
                         HEALTH_PROBE_TIMEOUT_MS - 1);
            }
            init?.signal?.addEventListener("abort", () => {
              reject(init.signal?.reason);
            });
          }) });
        void reloadPage(() => true);
        await vi.advanceTimersByTimeAsync(HEALTH_PROBE_TIMEOUT_MS);
        expect(s.location.reload).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it("reloads though the chunk never answers", async () => {
      vi.useFakeTimers();
      try {
        const s = stub({ health: (url, init) => url === CHUNK
          ? new Promise<Response>((_ok, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(init.signal?.reason);
              });
            })
          : Promise.resolve(new Response("ok")) });
        const done = reloadPage(() => true);
        await vi.advanceTimersByTimeAsync(HEALTH_PROBE_TIMEOUT_MS);
        expect(await done).toBe(true);
        expect(s.location.reload).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
