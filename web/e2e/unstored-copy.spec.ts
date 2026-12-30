// Text typed and not yet stored comes back at a later page load, however the
// page that held it went: the tab closed, its process killed, or the browser
// opened again with no network. early-typing.spec.ts has the plain reloads.
import type { Page } from "@playwright/test";
import type { RawTitle } from "../src/api/brands";
import { rawTitleOf } from "../src/test-mint";
import { expect, test } from "./ownPage";
import { serverTexts, waitForServerText } from "./server-state";
import { steerSocket } from "./steerSocket";
import { answerDialogs, blockWorker, expectDelivered, keptBy, keptDrafts,
         keptKeys, recordPosts, reloadHoldingWasm, typeLine } from "./unstored";

const START = "Click to start writing…";
const pageUrl = (title: RawTitle) => `/page/${encodeURIComponent(title)}`;
const editor = (page: Page) => page.locator("textarea.block-input");

/** Closes the tab as its user does, so that the page may ask. */
async function closeTab(page: Page) {
  const closed = page.waitForEvent("close");
  await page.close({ runBeforeUnload: true });
  await closed;
}

/** Kills the page's process, so that it runs no event. */
async function killPage(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const crashed = page.waitForEvent("crash");
  // Its answer never comes from a process that is gone.
  cdp.send("Page.crash").catch(() => undefined);
  await crashed;
  await page.close();
}

test.describe("with no service worker", () => {
  // Its precache would answer for the held wasm.
  test.use({ serviceWorkers: "block" });

  for (const [how, end] of [
    ["a tab closed", closeTab],
    ["a page killed", killPage],
  ] as const) {
    test(`${how} while the replica opens leaves its text to the next page`,
      async ({ page, context, ownPage }) => {
        const posts = recordPosts(context);
        const release = await reloadHoldingWasm(page);
        const dialogs = answerDialogs(page, "leave");
        const text = `typed and gone ${Date.now()}`;
        await typeLine(page, text);
        await end(page);
        expect(dialogs).toEqual([]);

        const next = await context.newPage();
        await next.goto(pageUrl(ownPage.title));
        expect(await serverTexts(next.request, ownPage.title)).toEqual([]);
        release();
        await expectDelivered(next, posts, ownPage.title, [text]);
        await expect(next.locator(".block-text", { hasText: text })).toHaveCount(1);
      });
  }

  for (const [when, pause] of [["at once", 0], ["once sent to it", 800]] as const) {
    test(`a reload ${when} keeps text typed while the worker is busy`,
      async ({ page, context, ownPage }) => {
        const posts = recordPosts(context);
        // Its first pull behind it, the replica is ready.
        await page.reload({ waitUntil: "networkidle" });
        const dialogs = answerDialogs(page, "leave");
        const text = `typed at a busy worker ${Date.now()}`;
        await blockWorker(page, 2_000);
        await typeLine(page, text);
        await page.waitForTimeout(pause);
        // A worker that is no longer busy would have stored it.
        expect(await keptKeys(page)).not.toEqual([]);
        await page.reload();
        // The old page's worker can outlive it by longer than the new one
        // tries for the replica's files. That page has no replica, and leaves
        // the text to the next.
        const line = page.locator(".block-text", { hasText: text });
        const onlineOnly = page.locator(".ws-banner", { hasText: "Working online only" });
        await expect(line.or(onlineOnly).first()).toBeVisible();
        if (await onlineOnly.isVisible()) {
          expect(await keptKeys(page)).not.toEqual([]);
          await page.reload();
        }
        await expect(line).toHaveCount(1);
        expect(dialogs).toEqual([]);
        await expectDelivered(page, posts, ownPage.title, [text]);
      });
  }

  test("text comes back when the page before still has its lock as this one starts",
    async ({ page, context, ownPage }) => {
      const posts = recordPosts(context);
      const release = await reloadHoldingWasm(page);
      const text = `typed before ${Date.now()}`;
      await typeLine(page, text);
      // First in the queue for the page's lock, so it has it from the moment
      // the page goes. /healthz is the app's origin and runs none of it.
      const holder = await context.newPage();
      await holder.goto("/healthz");
      await holder.evaluate((name) => {
        void navigator.locks.request(name, () => {
          document.title = "holding";
          return new Promise<void>((letGo) => {
            document.addEventListener("click", () => letGo());
          });
        });
      }, `pkm.unstored.${await keptBy(page)}`);
      expect(await holder.title()).not.toBe("holding");

      await page.reload();
      await expect.poll(() => holder.title()).toBe("holding");
      release();
      const after = `typed after ${Date.now()}`;
      await typeLine(page, after);
      await waitForServerText(page, ownPage.title, after);
      expect(await serverTexts(page.request, ownPage.title)).toEqual([after]);

      await holder.locator("html").click();
      await expectDelivered(page, posts, ownPage.title, [text, after]);
      await expect(page.getByText(text)).toHaveCount(1);
    });

  test("a tab with no replica, closed offline, leaves its text to the first tab",
    async ({ page, context, scratch, ownPage }) => {
      void ownPage;
      const posts = recordPosts(context);
      const socket = await steerSocket(context, false);
      const title = await scratch.open();
      await page.waitForLoadState("networkidle");
      const second = await context.newPage();
      await second.goto(pageUrl(title));
      // The first tab has the replica's files.
      await expect(second.locator(".ws-banner")).toContainText("Working online only");
      const dialogs = answerDialogs(second, "leave");
      await second.route("**/api/ops", (route) => route.abort());
      const text = `typed in the second tab ${Date.now()}`;
      await typeLine(second, text);
      await socket.goOffline();
      const banner = second.locator(".ws-banner").first();
      await expect(banner).toContainText(
        /You are offline: \d+ unsent changes? (is|are) kept on this device, and /);
      await expect(second.locator(".ws-banner", { hasText: "only in memory" })).toHaveCount(0);
      await closeTab(second);
      expect(dialogs).toEqual([]);

      await socket.goOnline();
      await expectDelivered(page, posts, title, [text]);
      await expect(page.locator(".block-text", { hasText: text })).toHaveCount(1);
    });

  test("with no room for a copy the browser asks, and the page that stays saves it",
    async ({ page, context, ownPage }) => {
      const posts = recordPosts(context);
      await context.addInitScript(() => {
        Storage.prototype.setItem = () => {
          throw new DOMException("full", "QuotaExceededError");
        };
      });
      const release = await reloadHoldingWasm(page);
      const dialogs = answerDialogs(page, "stay");
      const text = `typed with no room ${Date.now()}`;
      await typeLine(page, text);
      await page.close({ runBeforeUnload: true });
      await expect.poll(() => dialogs).toEqual(["beforeunload"]);
      await expect(editor(page)).toHaveValue(text);
      release();
      await expectDelivered(page, posts, ownPage.title, [text]);
    });

  for (const [how, flush] of [
    ["blur", (page: Page) => editor(page).press("Escape")],
    ["the tab hiding", (page: Page) => page.evaluate(() => {
      Object.defineProperty(document, "visibilityState",
                            { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    })],
  ] as const) {
    test(`text typed before the storage filled outlives its flush by ${how}`,
      async ({ page, context, ownPage }) => {
        const posts = recordPosts(context);
        const release = await reloadHoldingWasm(page);
        const text = `typed with room ${Date.now()}`;
        await typeLine(page, text);
        const kept = await keptKeys(page);
        expect(await keptDrafts(page)).toBe(1);
        await page.evaluate(() => {
          Storage.prototype.setItem = () => {
            throw new DOMException("full", "QuotaExceededError");
          };
        });
        await flush(page);
        // Nothing new fits, so only what was there can bring the text back.
        expect((await keptKeys(page)).sort()).toEqual(kept.sort());
        expect(await keptDrafts(page)).toBe(1);
        await killPage(page);

        const next = await context.newPage();
        await next.goto(pageUrl(ownPage.title));
        release();
        await expectDelivered(next, posts, ownPage.title, [text]);
      });
  }

  test("a half-typed link makes no page when the browser asks and the page stays",
    async ({ page, context, ownPage }) => {
      const posts = recordPosts(context);
      await page.reload({ waitUntil: "networkidle" });
      const dialogs = answerDialogs(page, "stay");
      const half = rawTitleOf(`Halfway ${Date.now()}`);
      await typeLine(page, `see [[${half}`);
      // The app has nothing to ask about here, so something else asks.
      await page.evaluate(() => {
        window.addEventListener("beforeunload", (event) => event.preventDefault(),
                                { once: true });
      });
      await page.close({ runBeforeUnload: true });
      await expect.poll(() => dialogs).toEqual(["beforeunload"]);

      const made = async () =>
        (await page.request.get(`/api/page/${encodeURIComponent(half)}`)).ok();
      // Past the time in which a draft that is not held is saved.
      await page.waitForTimeout(900);
      expect(await made()).toBe(false);
      await expect.poll(() => serverTexts(page.request, ownPage.title)).toEqual([""]);

      // Undone, so that no page is left behind, and the line is still a draft.
      await expect(editor(page)).toHaveValue(new RegExp(`^see \\[\\[${half}`));
      await editor(page).fill("see nothing");
      await editor(page).press("Escape");
      await expectDelivered(page, posts, ownPage.title, ["see nothing"]);
      expect(await made()).toBe(false);
    });
});

test("text not stored when the browser went offline shows at an offline start, "
  + "and arrives on reconnect", async ({ page, context, scratch, ownPage }) => {
  test.setTimeout(60_000);
  void ownPage;
  const posts = recordPosts(context);
  const socket = await steerSocket(context, false);
  const hydrated = page.waitForResponse("**/api/sync/changes*");
  const title = await scratch.open();
  await hydrated;
  // The offline start is served from the precache.
  await page.waitForFunction(async () => {
    await navigator.serviceWorker.ready;
    return navigator.serviceWorker.controller !== null;
  });
  await page.waitForLoadState("networkidle");
  await expect(page.getByRole("button", { name: START })).toBeEnabled();
  await socket.goOffline();
  await expect(page.locator(".ws-banner")).toContainText("Offline");

  await blockWorker(page, 5_000);
  const text = `typed offline ${Date.now()}`;
  await typeLine(page, text);
  await killPage(page);

  const next = await context.newPage();
  await next.goto(pageUrl(title));
  await expect(next.locator(".block-text", { hasText: text })).toHaveCount(1);
  await expect(next.locator(".ws-banner")).toContainText(/\d+ changes? pending/);
  await socket.goOnline();
  await expectDelivered(next, posts, title, [text]);
  await expect(next.locator(".ws-banner")).toHaveCount(0, { timeout: 20_000 });
});
