// The completion menu opens where it can be seen, and on a phone the line
// being edited stays above the bar of editing keys.
import type { Page } from "@playwright/test";
import { rawTitleOf } from "../src/test-mint";
import { expectLineClear, expectOnScreen, input, PHONE,
         writeToTheFoot } from "./footOfPage";
import { expect, test } from "./ownPage";

const menu = (page: Page) => page.getByRole("listbox");
const ROW = 29;
const KEYBOARD = 336;

/** The menu is whole, and touches the block it completes for. */
async function expectBesideLine(page: Page) {
  await expectOnScreen(menu(page));
  await expectLineClear(page, menu(page));
  const box = (await menu(page).boundingBox())!;
  const line = (await input(page).boundingBox())!;
  const gap = Math.max(line.y - box.y - box.height,
                       box.y - line.y - line.height);
  expect(gap).toBeLessThanOrEqual(2);
}

async function isAbove(page: Page) {
  return (await menu(page).boundingBox())!.y
    < (await input(page).boundingBox())!.y;
}

/** What an on-screen keyboard does on iOS: it takes the foot of the visual
 * viewport and leaves the window's own size alone. */
async function openKeyboard(page: Page) {
  await page.evaluate((taken) => {
    const vv = window.visualViewport!;
    Object.defineProperty(vv, "height",
                          { get: () => window.innerHeight - taken });
    vv.dispatchEvent(new Event("resize"));
  }, KEYBOARD);
}

/** Every pixel of the line the caret is in, at the text's end, is above the
 * bar. */
async function expectLineAboveBar(page: Page) {
  await expect.poll(async () => {
    const line = (await input(page).boundingBox())!;
    const bar = (await page.locator(".keyboard-bar").boundingBox())!;
    return bar.y - line.y - line.height;
  }).toBeGreaterThanOrEqual(0);
  expect((await input(page).boundingBox())!.y).toBeGreaterThan(0);
}

test.describe("wide", () => {
  test.use({ viewport: { width: 1100, height: 760 } });

  test("the / menu at the foot of a long page", async ({ page, ownPage: _ }) => {
    await writeToTheFoot(page, 300);
    await page.keyboard.type("/");
    await expect(menu(page)).toBeAttached();
    await expectBesideLine(page);
    expect(await isAbove(page)).toBe(true);
    // Shorter as it is filtered, and still beside the line, on its side.
    const before = (await menu(page).boundingBox())!.height;
    await page.keyboard.type("to");
    await expect.poll(async () => (await menu(page).boundingBox())!.height)
      .toBeLessThan(before);
    await expectBesideLine(page);
    await page.getByRole("option", { name: "to-do" }).click();
    await expect(input(page)).toHaveValue(/^\{\{TODO \| due: [\d-]+\}\} $/);
    await expect(input(page)).toBeFocused();
  });

  test("a menu above its line stays there when it would fit under",
    async ({ page, ownPage: _ }) => {
      await writeToTheFoot(page, 300);
      await page.evaluate((by) => window.scrollBy(0, by), 3 * ROW);
      await page.keyboard.type("/");
      expect(await isAbove(page)).toBe(true);
      await page.keyboard.type("tod");
      await expect(page.getByRole("option")).toHaveCount(2);
      await expectBesideLine(page);
      expect(await isAbove(page)).toBe(true);
    });

  test("the / menu goes under a line with room below",
    async ({ page, ownPage: _ }) => {
      await page.getByText("Click to start writing…").click();
      await page.keyboard.type("/");
      await expectBesideLine(page);
      expect(await isAbove(page)).toBe(false);
    });

  for (const trigger of ["[[", "#"]) {
    test(`the ${trigger} list at the foot of a long page`,
      async ({ page, ownPage: _ }) => {
        const stem = `Lantern${Date.now()}`;
        const titles = [1, 2, 3, 4].map((n) => rawTitleOf(`${stem}n${n}`));
        for (const title of titles) {
          await page.request.post("/api/pages", { data: { title } });
        }
        await writeToTheFoot(page, ROW);
        await page.keyboard.type(`${trigger}${stem}`);
        // Four pages and the row for a new one.
        await expect(page.getByRole("option")).toHaveCount(5);
        await expectBesideLine(page);
        await page.keyboard.type("n3");
        await expect(page.getByRole("option")).toHaveCount(1);
        await expectBesideLine(page);
        await page.keyboard.press("Enter");
        await expect(input(page)).toHaveValue(new RegExp(`${stem}n3`));
        for (const title of titles) {
          await page.request.delete(`/api/page/${encodeURIComponent(title)}`);
        }
      });
  }
});

test.describe("phone", () => {
  test.use(PHONE);

  for (const keyboard of [false, true]) {
    test(`the line stays above the bar, ${keyboard ? "with" : "without"} a `
      + "keyboard", async ({ page, ownPage: _ }) => {
      await writeToTheFoot(page, 300);
      if (keyboard) await openKeyboard(page);
      await expectLineAboveBar(page);
      for (let i = 0; i < 3; i++) {
        await page.keyboard.type("more");
        await page.keyboard.press("Enter");
        await expectLineAboveBar(page);
      }
      const { height } = (await input(page).boundingBox())!;
      await page.keyboard.type("words enough that the line wraps ".repeat(3));
      expect((await input(page).boundingBox())!.height)
        .toBeGreaterThan(2 * height);
      await expectLineAboveBar(page);
      await page.keyboard.type("/");
      await expectBesideLine(page);
    });
  }

  test("the caret's own line, in a block taller than what can be seen",
    async ({ page, ownPage: _ }) => {
      await page.getByText("Click to start writing…").click();
      await input(page).fill("word ".repeat(600));
      await openKeyboard(page);
      await page.keyboard.type("end");
      await expect.poll(() => input(page).evaluate((el) =>
        document.querySelector(".keyboard-bar")!.getBoundingClientRect().top
          - el.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(0);
      // A caret in the first line is not chased to the block's end.
      await input(page).evaluate((el: HTMLTextAreaElement) => {
        window.scrollTo(0, 0);
        el.setSelectionRange(3, 3);
      });
      await page.keyboard.type("x");
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    });

  test("a menu taller than either side of its line is shortened",
    async ({ page, ownPage: _ }) => {
      await writeToTheFoot(page, 300);
      await openKeyboard(page);
      await expectLineAboveBar(page);
      // Brings the line to the middle of what the keyboard leaves.
      await page.evaluate(() => {
        const line = document.querySelector("textarea.block-input")!;
        window.scrollBy(0, line.getBoundingClientRect().top - 220);
      });
      await page.keyboard.type("/");
      await expectBesideLine(page);
    });
});
