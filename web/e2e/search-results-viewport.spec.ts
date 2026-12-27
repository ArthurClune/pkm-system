// On a phone the search has a crowded bar to fit in, beside the page's title
// and buttons, and its results need more room than the box has.
import type { Locator, Page } from "@playwright/test";
import { fill, PHONE } from "./footOfPage";
import { expect, test } from "./ownPage";

const LONG = "Lantern festival planning notes for the harbour committee ";

async function edges(target: Locator) {
  const { x, width } = (await target.boundingBox())!;
  return { left: x, right: x + width };
}

const pageMovedSideways = (page: Page) => page.evaluate(() => {
  const { scrollWidth, clientWidth, scrollLeft } = document.scrollingElement!;
  return { by: scrollLeft, canBy: scrollWidth - clientWidth };
});

/** The box, "?" and the page menu, in that order, none over the next. */
async function expectBarInOrder(page: Page) {
  const box = await edges(page.getByRole("textbox", { name: "Search" }));
  const help = await edges(page.getByRole("button", { name: "help" }));
  const menu = await edges(page.getByRole("button", { name: "Page menu" }));
  expect(box.left).toBeGreaterThanOrEqual(0);
  // Its icon and something of what is typed.
  expect(box.right - box.left).toBeGreaterThan(100);
  expect(box.right).toBeLessThanOrEqual(help.left);
  expect(help.right).toBeLessThanOrEqual(menu.left);
  expect(menu.right).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await pageMovedSideways(page)).toEqual({ by: 0, canBy: 0 });
}

/** With the focus the box has all of the title's room, up to its own limit. */
async function expectBoxTookTitle(page: Page) {
  const box = await edges(page.getByRole("textbox", { name: "Search" }));
  const title = await edges(page.locator(".top-bar-title"));
  const help = await edges(page.getByRole("button", { name: "help" }));
  // The bar's gap is 8, on both sides of the box.
  const room = help.left - 8 - (title.left + 8);
  expect(box.right - box.left).toBeCloseTo(Math.min(320, room), 0);
}

for (const { width, height, sidebar } of [
  { width: 390, height: 844, sidebar: false },
  { width: 390, height: 844, sidebar: true },
  { width: 320, height: 568, sidebar: false },
  { width: 568, height: 320, sidebar: false },
  { width: 844, height: 390, sidebar: false },
]) {
  test.describe(`${width}x${height}`, () => {
    test.use({ ...PHONE, viewport: { width, height } });

    test(`the search and its results are whole${
      sidebar ? ", with the sidebar open" : ""}`,
    async ({ page, scratch, ownPage: _ }) => {
      const title = await scratch.open(LONG);
      const word = `lantern${Date.now()}`;
      const stem = `sr${Date.now()}`;
      await fill(page, title, stem, [
        `> The ${word}s are lit at dusk, said the harbour master to the `
          + "whole of the assembled committee",
        `a plain ${word} line`]);
      await page.goto(`/page/${encodeURIComponent(title)}`);
      await expect(page.getByText(`a plain ${word} line`)).toBeVisible();
      if (sidebar) {
        await page.getByRole("button", { name: "Page menu" }).click();
        await page.getByRole("menuitem", { name: "Open in sidebar" }).click();
        await expect(page.locator(".sidebar")).toBeVisible();
      }
      await expectBarInOrder(page);

      const box = page.getByRole("textbox", { name: "Search" });
      await box.focus();
      // The box widens over 0.15s.
      await page.waitForTimeout(300);
      await expectBarInOrder(page);
      await expectBoxTookTitle(page);

      await page.keyboard.type(word);
      const list = page.locator(".search-results");
      await expect(list.locator(".quote")).toHaveCount(1);
      await expect(list.getByText(title)).toHaveCount(2);
      const { left, right } = await edges(list);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(width);
      // Wide enough to read, whatever the box has.
      expect(right - left).toBeGreaterThanOrEqual(Math.min(480, width - 32));
      await expectBarInOrder(page);

      // A real press at its left edge, which fails if anything covers it.
      const quoted = (await list.locator(".search-result")
        .filter({ has: page.locator(".quote") }).boundingBox())!;
      await page.mouse.click(left + 4, quoted.y + 10);
      await expect(page).toHaveURL(new RegExp(`#${stem}000$`));
      await expect(list).toHaveCount(0);
    });
  });
}
