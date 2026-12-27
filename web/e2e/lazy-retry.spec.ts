// A part of the app whose chunk did not load offers Retry, and once a retry
// has failed too, a reload of the page. Safari fails every later import of a
// chunk that failed once, until the document goes. Chromium asks again, so
// here the chunk stays blocked until the page has reloaded.
import type { Page } from "@playwright/test";
import { fill, PHONE } from "./footOfPage";
import { expect, test } from "./ownPage";

// Its precache would answer for the blocked chunk.
test.use({ serviceWorkers: "block" });

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const RELOAD = "Reload the page";

/** Counts the documents the page loads from now on. */
function countLoads(page: Page): () => number {
  let loads = 0;
  page.on("domcontentloaded", () => { loads += 1; });
  return () => loads;
}

/** Blocks the chunk `name`, and the server's /healthz until `online`. */
async function block(page: Page, name: string) {
  const state = { chunk: true, online: false, asked: 0 };
  await page.route(`**/${name}-*.js`, (route) => {
    state.asked += 1;
    return state.chunk ? route.abort() : route.continue();
  });
  await page.route("**/healthz", (route) =>
    state.online ? route.continue() : route.abort());
  return state;
}

test.describe("beside an open assistant", () => {
  test.use({ viewport: { width: 1900, height: 900 } });

  test("only the reload button reloads, and an unsent message outlives Retry",
    async ({ page, ownPage: _ }) => {
      const blocked = await block(page, "HelpPage");
      blocked.online = true;
      await page.goto("/help");
      const failed = page.getByText("Could not load the page");
      await expect(failed).toBeVisible();
      await expect(button(page, RELOAD)).toHaveCount(0);
      const loads = countLoads(page);
      await page.keyboard.press("Control+j");
      const message = page.getByRole("region", { name: "Assistant" })
        .getByPlaceholder(/ask about your notes/i);
      await message.fill("a question not sent yet");

      for (const again of [1, 2]) {
        const asked = blocked.asked;
        await button(page, "Retry").click();
        await expect.poll(() => blocked.asked).toBeGreaterThan(asked);
        await expect(button(page, RELOAD), `retry ${again}`).toBeVisible();
      }
      // Time enough for a reload nobody asked for.
      await page.waitForTimeout(500);
      expect(loads()).toBe(0);
      await expect(message).toHaveValue("a question not sent yet");

      blocked.online = false;
      await button(page, RELOAD).click();
      await expect(page.getByText("Server unreachable."))
        .toBeVisible();
      expect(loads()).toBe(0);
      await expect(message).toHaveValue("a question not sent yet");

      blocked.online = true;
      page.once("framenavigated", () => { blocked.chunk = false; });
      await button(page, RELOAD).click();
      await expect(page.getByRole("heading", { level: 2 }).first())
        .toBeVisible();
      expect(loads()).toBe(1);
      expect(new URL(page.url()).pathname).toBe("/help");
    });
});

test.describe("the due strip on a phone", () => {
  test.use({ ...PHONE, viewport: { width: 360, height: 780 } });

  test("stays one line, and reloads only for its button",
    async ({ page, ownPage }) => {
      await fill(page, ownPage.title, `lzr${Date.now().toString(36)}`,
                 ["{{TODO | due: 2020-01-01}} oil the gate"]);
      const blocked = await block(page, "DueStripBox");
      await page.goto("/");
      const line = page.locator(".due-strip-failed").first();
      await expect(line).toContainText("Could not load what is due.");
      const height = (await line.boundingBox())!.height;
      const loads = countLoads(page);

      blocked.online = true;
      await button(page, "Retry").first().click();
      await expect(button(page, RELOAD).first()).toBeVisible();
      await expect(line).toContainText("Todos not loaded.");
      expect((await line.boundingBox())!.height).toBe(height);
      await page.waitForTimeout(500);
      expect(loads()).toBe(0);

      blocked.online = false;
      await button(page, RELOAD).first().click();
      await expect(line).toContainText("Server unreachable.");
      expect((await line.boundingBox())!.height).toBe(height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth
        - document.documentElement.clientWidth)).toBe(0);
      expect(loads()).toBe(0);

      blocked.online = true;
      page.once("framenavigated", () => { blocked.chunk = false; });
      await button(page, RELOAD).first().click();
      await expect(page.getByRole("region", { name: "Due", exact: true }))
        .toBeVisible();
      expect(loads()).toBe(1);
    });
});
