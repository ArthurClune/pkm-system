import { type Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { rawTitleOf } from "../src/test-mint";
import type { RawTitle } from "../src/api/brands";

// The top-bar search field grows to a fixed 320px on focus, which must not
// push it past a phone's window. This looks only at the box's own edges;
// search-results-viewport.spec.ts has the rest of the bar and the results.

const PASSWORD = "e2e-pw";

async function login(page: Page) {
  await page.goto("/login");
  await page.fill("#pw", PASSWORD);
  await page.click("text=log in");
  await page.waitForURL("**/");
  await expect(page.locator(".ws-banner")).toHaveCount(0);
}

/** Creates a uniquely-named page via POST (never writes to today's
 * journal) and navigates to it -- a page route puts the full top bar
 * (title + search + help + page menu) on screen at once. */
async function createAndVisitPage(page: Page, title: RawTitle) {
  const createRes = await page.request.post("/api/pages", { data: { title } });
  expect(createRes.ok()).toBeTruthy();
  await page.goto(`/page/${encodeURIComponent(title)}`);
  await expect(page.locator("h1.page-title")).toHaveText(title);
}

for (const viewport of [{ width: 320, height: 660 }, { width: 390, height: 844 }]) {
  test(`focused search stays within a ${viewport.width}px viewport`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const stamp = Date.now();
    await login(page);
    await createAndVisitPage(page, rawTitleOf(`SearchViewport${viewport.width}_${stamp}`));

    const input = page.getByRole("textbox", { name: "Search" });
    await input.focus();
    await expect(input).toBeFocused();
    // .top-bar-search-input animates its width over 0.15s; reading
    // the box immediately catches an in-flight value that's still short of
    // the final (overflowing, pre-fix) width and would pass either way.
    await page.waitForTimeout(300);

    const box = await input.boundingBox();
    if (!box) throw new Error("search input has no bounding box");
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  });
}
