// Retry on a page whose chunk did not load. Safari fails every later import
// of a chunk that failed once, until the document goes; Chromium asks again,
// so here the chunk stays blocked until the page has reloaded.
import type { Page } from "@playwright/test";
import { expect, test } from "./ownPage";

// Its precache would answer for the blocked chunk.
test.use({ serviceWorkers: "block" });

const retry = (page: Page) => page.getByRole("button", { name: "Retry" });
const documentStart = (page: Page) =>
  page.evaluate(() => performance.timeOrigin);

test("Retry reloads the page once the server answers",
  async ({ page, ownPage: _ }) => {
    let blocked = true;
    let online = false;
    await page.route("**/HelpPage-*.js", (route) =>
      blocked ? route.abort() : route.continue());
    await page.route("**/healthz", (route) =>
      online ? route.continue() : route.abort());
    await page.goto("/help");
    const failed = page.getByText("Could not load the page");
    await expect(failed).toBeVisible();
    const start = await documentStart(page);

    const probed = page.waitForRequest("**/healthz");
    await retry(page).click();
    await probed;
    await expect(failed).toBeVisible();
    expect(await documentStart(page)).toBe(start);

    online = true;
    page.once("framenavigated", () => { blocked = false; });
    await retry(page).click();
    await expect(page.getByRole("heading", { level: 2 }).first())
      .toBeVisible();
    expect(await documentStart(page)).not.toBe(start);
    expect(new URL(page.url()).pathname).toBe("/help");
  });
