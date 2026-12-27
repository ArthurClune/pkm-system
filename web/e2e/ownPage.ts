// Extends the shared `test` with scratch pages: a uniquely named page created
// through the API, opened in the browser and deleted after the test. Specs
// write here instead of into today's journal, which every spec shares.
//
// The browser leaves a scratch page before it is deleted, so a test may end
// with its typing unsent. A spec that deletes a page of its own must do the
// same, or wait for its text with `waitForServerText`.
//
// `ownPage` logs in and opens one page before the test body. A spec that must
// install routes or WebSocket handlers before the first load, or that logs in
// itself, uses `scratch.open()` after its own login instead.
import type { RawTitle } from "../src/api/brands";
import { rawTitleOf } from "../src/test-mint";
import { expect, test as base } from "./fixtures";

const PASSWORD = "e2e-pw";

export type OwnPage = { title: RawTitle };
export type Scratch = { open: (prefix?: string) => Promise<RawTitle> };

export const test = base.extend<{ scratch: Scratch; ownPage: OwnPage }>({
  scratch: async ({ page }, use, testInfo) => {
    const titles: RawTitle[] = [];
    const slug = testInfo.title.replace(/[^A-Za-z0-9]+/g, " ").trim().slice(0, 30);
    await use({
      open: async (prefix = "") => {
        const title = rawTitleOf(`${prefix}e2e ${slug} ${Date.now()}`);
        const created = await page.request.post("/api/pages", { data: { title } });
        expect(created.ok()).toBeTruthy();
        titles.push(title);
        await page.goto(`/page/${encodeURIComponent(title)}`);
        return title;
      },
    });
    // A late write to a deleted page lands on today's journal, which later
    // specs open.
    if (titles.length > 0) await page.goto("about:blank");
    for (const title of titles) {
      await page.request.delete(`/api/page/${encodeURIComponent(title)}`);
    }
  },

  ownPage: async ({ page, scratch }, use) => {
    await page.goto("/login");
    await page.fill("#pw", PASSWORD);
    await page.click("text=log in");
    await page.waitForURL("**/");
    // wait until the websocket is up (editing unpauses)
    await expect(page.locator(".ws-banner")).toHaveCount(0);
    await use({ title: await scratch.open() });
  },
});

export { expect };
