import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defer } from "../../test-helpers";

const URL = "http://server.test/";

/** The clock starts its interval as it loads, so each test loads its own. */
const load = () => import("./suiteClock");

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the sync suite's clock", () => {
  it("runs a timer once its time has passed, unless it is cancelled", async () => {
    const { after, suiteNow } = await load();
    const ran: string[] = [];
    after(20, () => { ran.push("kept"); });
    after(20, () => { ran.push("cancelled"); })();
    vi.advanceTimersByTime(15);
    expect(ran).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(ran).toEqual(["kept"]);
    expect(suiteNow()).toBe(115);
  });

  it("stands still until every answer is read to its end", async () => {
    const answers = [defer<Response>(), defer<Response>()];
    const body = new TransformStream<Uint8Array, Uint8Array>();
    let sent = 0;
    vi.stubGlobal("fetch", () => answers[sent++].promise);
    const { serverFetch, suiteNow } = await load();
    const both = [serverFetch(URL), serverFetch(URL)];
    const passes = async (): Promise<boolean> => {
      const before = suiteNow();
      await vi.advanceTimersByTimeAsync(500);
      return suiteNow() > before;
    };
    expect(await passes()).toBe(false);
    answers[0].resolve(new Response("first"));
    expect(await passes()).toBe(false);
    answers[1].resolve(new Response(body.readable));
    expect(await passes()).toBe(false);
    void body.writable.getWriter().close();
    expect(await passes()).toBe(true);
    expect(await (await both[0]).text()).toBe("first");
  });

  it("goes on after a request that failed", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));
    const { serverFetch, suiteNow } = await load();
    await expect(serverFetch(URL)).rejects.toThrow("fetch failed");
    vi.advanceTimersByTime(10);
    expect(suiteNow()).toBe(10);
  });
});
