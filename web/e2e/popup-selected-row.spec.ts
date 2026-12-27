// Arrowing through a completion list keeps the selected row in sight, in the
// block editor's popup and in a table cell's.
import type { Locator, Page } from "@playwright/test";
import type { RawTitle } from "../src/api/brands";
import { rawTitleOf } from "../src/test-mint";
import { input, openKeyboard, PHONE, scrollBy, scrollY,
         sendOps, writeToTheFoot } from "./footOfPage";
import { expect, test } from "./ownPage";

const list = (page: Page) => page.getByRole("listbox");
const rows = (page: Page) => page.getByRole("option");

/** Row `index` is the selected one, and all of it shows in the list, but for
 * the part of a pixel a scroll can be rounded by. */
async function expectSelectedInSight(page: Page, index: number) {
  await expect(rows(page).nth(index)).toHaveAttribute("aria-selected", "true");
  const hidden = await list(page).evaluate((el) => {
    const row = el.querySelector('[aria-selected="true"]')!
      .getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return Math.max(box.top - row.top, row.bottom - box.bottom);
  });
  expect(hidden, `px of row ${index} out of sight`).toBeLessThan(1);
}

const listScroll = (page: Page) => list(page).evaluate((el) => el.scrollTop);

const overflows = (target: Locator) =>
  target.evaluate((el) => el.scrollHeight > el.clientHeight);

/** To the last row and back, from row `first`. */
async function arrowThrough(page: Page, first = 0) {
  expect(await overflows(list(page))).toBe(true);
  const at = await scrollY(page);
  const last = await rows(page).count() - 1;
  for (let i = first + 1; i <= last; i++) {
    await page.keyboard.press("ArrowDown");
    await expectSelectedInSight(page, i);
  }
  await page.keyboard.press("ArrowDown");
  await expectSelectedInSight(page, last);
  for (let i = last - 1; i >= Math.max(first, 0); i--) {
    await page.keyboard.press("ArrowUp");
    await expectSelectedInSight(page, i);
  }
  expect(await listScroll(page)).toBe(0);
  expect(await scrollY(page)).toBe(at);
}

/** Pages enough that their list scrolls in a low window. */
async function withPages(page: Page, use: (stem: string) => Promise<void>) {
  const stem = `Harbour${Date.now()}`;
  const titles = Array.from({ length: 10 }, (_, n) => rawTitleOf(`${stem}n${n}`));
  for (const title of titles) {
    await page.request.post("/api/pages", { data: { title } });
  }
  await use(stem);
  for (const title of titles) {
    await page.request.delete(`/api/page/${encodeURIComponent(title)}`);
  }
}

test.describe("block editor", () => {
  test.use({ viewport: { width: 1100, height: 560 } });

  test("the / menu, above its line and below it",
    async ({ page, ownPage: _ }) => {
      await page.getByText("Click to start writing…").click();
      await page.keyboard.type("/");
      await arrowThrough(page);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Backspace");
      for (let i = 0; i < 30; i++) await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      await arrowThrough(page);
    });

  for (const trigger of ["[[", "#"]) {
    test(`the ${trigger} list`, async ({ page, ownPage: _ }) => {
      await withPages(page, async (stem) => {
        await page.getByText("Click to start writing…").click();
        await page.keyboard.type(`${trigger}${stem}`);
        // Ten pages and the row for a new one.
        await expect(rows(page)).toHaveCount(11);
        await arrowThrough(page);
      });
    });
  }

  test("a menu partly out of the window does not scroll the page",
    async ({ page, ownPage: _ }) => {
      await writeToTheFoot(page, 300);
      await page.keyboard.type("/");
      await expect(list(page)).toBeVisible();
      const foot = async () => {
        const { y, height } = (await list(page).boundingBox())!;
        return y + height - page.viewportSize()!.height;
      };
      await scrollBy(page, await foot() - 100);
      expect(await foot()).toBeGreaterThan(90);
      await arrowThrough(page);
    });

  test("a mouse resting on the menu does not take the selection",
    async ({ page, ownPage: _ }) => {
      await page.getByText("Click to start writing…").click();
      await page.keyboard.type("/");
      const { x, y, height } = (await list(page).boundingBox())!;
      await page.mouse.move(x + 40, y + height / 2);
      await arrowThrough(page);
    });

  test("a menu the reader scrolls stays where they put it",
    async ({ page, ownPage: _ }) => {
      await page.getByText("Click to start writing…").click();
      await page.keyboard.type("/");
      const { x, y } = (await list(page).boundingBox())!;
      await page.mouse.move(x + 40, y + 40);
      await page.mouse.wheel(0, 90);
      await expect.poll(() => listScroll(page)).toBe(90);
      // Renders the editor again, and places the menu again.
      await page.evaluate(() =>
        window.visualViewport!.dispatchEvent(new Event("resize")));
      await page.evaluate(() => new Promise(requestAnimationFrame));
      expect(await listScroll(page)).toBe(90);
    });
});

test.describe("phone", () => {
  test.use(PHONE);

  test("a menu the keyboard shortens keeps the selected row in sight",
    async ({ page, ownPage: _ }) => {
      // To the middle of what the keyboard leaves.
      await page.getByText("Click to start writing…").click();
      while ((await input(page).boundingBox())!.y < 210) {
        await page.keyboard.press("Enter");
      }
      await page.keyboard.type("/");
      const before = (await list(page).boundingBox())!.height;
      for (let i = 1; i <= 9; i++) await page.keyboard.press("ArrowDown");
      await expectSelectedInSight(page, 9);
      await openKeyboard(page);
      await expect.poll(async () => (await list(page).boundingBox())!.height)
        .toBeLessThan(before);
      await expectSelectedInSight(page, 9);
      await expect(input(page)).toBeFocused();
    });
});

test.describe("table cell", () => {
  test.use({ viewport: { width: 1100, height: 560 } });

  const seeded: RawTitle[] = [];
  const queries: string[] = [];

  // A page that a query names cannot be deleted before the query is.
  test.afterEach(async ({ page }) => {
    for (const uid of queries.splice(0)) {
      await sendOps(page, `rm-${uid}`, [{ op: "delete", uid }]);
    }
    for (const title of seeded.splice(0)) {
      const gone = await page.request.delete(
        `/api/page/${encodeURIComponent(title)}`);
      expect(gone.ok(), `delete ${title}`).toBeTruthy();
    }
  });

  test("the column's values, and the [[ list", async ({ page, ownPage }) => {
    const stamp = Date.now();
    const tag = `e2e popup rows ${stamp}`;
    const query = `e2epr${stamp}q`;
    const records = Array.from({ length: 16 }, (_, n) => ({
      title: rawTitleOf(`Book/e2e Quay ${stamp} ${n}`),
      // Values are offered once two rows share one.
      author: `Author ${String(Math.max(n, 1)).padStart(2, "0")}`,
    }));
    await sendOps(page, `e2e-popup-rows-${stamp}`, [
      ...records.flatMap(({ title, author }, n) =>
        [`Type:: [[${tag}]]`, `Author:: ${author}`].map((text, i) => ({
          op: "create", uid: `e2epr${stamp}${n}x${i}`, page_title: title,
          parent_uid: null, order_idx: i, text,
        }))),
      { op: "create", uid: query, page_title: ownPage.title,
        parent_uid: null, order_idx: 0, text: `{{query: {and: [[${tag}]]}}}` },
    ]);
    seeded.push(...records.map(({ title }) => title), rawTitleOf(tag));
    queries.push(query);
    await page.reload();

    await page.getByRole("cell", { name: "Author 02", exact: true }).click();
    const editor = page.locator("textarea.cell-editor");
    await editor.fill("");
    await expect(rows(page)).toHaveCount(15);
    // Nothing is selected until an arrow is pressed.
    await arrowThrough(page, -1);

    for (let i = 0; i < 14; i++) await page.keyboard.press("ArrowDown");
    expect(await listScroll(page)).toBeGreaterThan(0);
    await page.keyboard.type("Author");
    await expect(page.locator(".ac-row.selected")).toHaveCount(0);
    expect(await listScroll(page)).toBe(0);
    await list(page).hover();
    await page.mouse.wheel(0, 60);
    await expect.poll(() => listScroll(page)).toBe(60);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(await listScroll(page)).toBe(60);

    await editor.fill("");
    await page.keyboard.type(`[[Book/e2e Quay ${stamp}`);
    await expect(rows(page)).toHaveCount(11);
    await arrowThrough(page);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
  });
});
