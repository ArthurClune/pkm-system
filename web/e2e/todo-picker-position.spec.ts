// The date picker opens where it can be seen. Writing down a long page keeps
// the block at the foot of the window, where the browser scrolls only far
// enough for the caret, so a picker under the block would be off screen.
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./ownPage";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) "
  + "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 "
  + "Safari/604.1";
const CHOICES = ["Today", "Tomorrow", "Next week", "No date"];

const input = (page: Page) => page.locator("textarea.block-input");

const PICKER_HEIGHT = 340;

/** Fills the page until there is no room for the picker under the block. */
async function writeToTheFoot(page: Page) {
  await page.getByText("Click to start writing…").click();
  for (let i = 0; i < 45; i++) {
    await page.keyboard.type(`line ${i}`);
    await page.keyboard.press("Enter");
  }
  const { bottom, height } = await input(page).evaluate((el) => ({
    bottom: el.getBoundingClientRect().bottom, height: window.innerHeight,
  }));
  expect(bottom).toBeGreaterThan(height - PICKER_HEIGHT);
}

async function pickCommand(page: Page, command: string, option: string) {
  await page.keyboard.type(command);
  await expect(page.getByRole("option", { name: option })).toBeAttached();
  await page.keyboard.press("Enter");
}

/** Read without scrolling, which a Playwright click would do. A phone's
 * keyboard bar covers the foot of the window. */
async function expectOnScreen(target: Locator) {
  const seen = await target.evaluate((el) => {
    const { top, bottom, left, right } = el.getBoundingClientRect();
    const bar = document.querySelector(".keyboard-bar");
    const foot = bar?.getBoundingClientRect().top ?? window.innerHeight;
    return top >= 0 && left >= 0 && bottom <= foot
      && right <= document.documentElement.clientWidth;
  });
  expect(seen, `${String(target)} is on screen`).toBe(true);
}

/** The line being edited is on screen, focused and not under the picker. */
async function expectLineClear(page: Page, dialog: Locator) {
  await expect(input(page)).toBeFocused();
  const line = (await input(page).boundingBox())!;
  // Its middle: the browser scrolls to the caret, which is a little shorter
  // than the line, and can leave the line's last pixels below the window.
  const middle = line.y + line.height / 2;
  expect(middle).toBeGreaterThan(0);
  expect(middle).toBeLessThan(page.viewportSize()!.height);
  const box = (await dialog.boundingBox())!;
  expect(box.y + box.height <= line.y + 1 || box.y >= line.y + line.height - 1)
    .toBe(true);
}

/** `wholeDialog` is for a window with room for all of the picker: the
 * choices sit at its top, so they can be in view while the grid is not. */
async function expectTodoPickerWorks(
  page: Page, { wholeDialog = false } = {},
) {
  await writeToTheFoot(page);
  await pickCommand(page, "/todo", "to-do");
  const dialog = page.getByRole("dialog", { name: "due date" });
  await expect(dialog).toBeAttached();
  for (const name of CHOICES) {
    await expectOnScreen(dialog.getByRole("button", { name }));
  }
  if (wholeDialog) await expectOnScreen(dialog);
  await expectLineClear(page, dialog);
  await dialog.getByRole("button", { name: "No date" }).click();
  await expect(input(page)).toHaveValue("{{TODO}} ");
  await expect(input(page)).toBeFocused();
  await expect(dialog).toHaveCount(0);
}

async function expectDatePickerWorks(page: Page) {
  await writeToTheFoot(page);
  await pickCommand(page, "/date", "link to a date…");
  const dialog = page.getByRole("dialog", { name: "pick a date" });
  await expect(dialog).toBeAttached();
  await expectOnScreen(dialog);
  await expectLineClear(page, dialog);
  await dialog.getByRole("button", { name: "15", exact: true }).click();
  await expect(input(page)).toHaveValue(/^\[\[[A-Z][a-z]+ 15th, \d{4}\]\]$/);
}

test.describe("wide", () => {
  test.use({ viewport: { width: 1100, height: 760 } });
  test("/todo at the foot of a long page", async ({ page, ownPage: _ }) => {
    await expectTodoPickerWorks(page);
  });
  test("/date at the foot of a long page", async ({ page, ownPage: _ }) => {
    await expectDatePickerWorks(page);
  });
});

test.describe("a window too short for either side", () => {
  test.use({ viewport: { width: 1100, height: 320 } });
  test("/todo scrolls its choices into view", async ({ page, ownPage: _ }) => {
    await expectTodoPickerWorks(page);
  });
});

test.describe("phone", () => {
  // The user agent brings the keyboard bar.
  test.use({ viewport: { width: 390, height: 844 }, userAgent: IPHONE });
  test("/todo on a phone, above the bar", async ({ page, ownPage: _ }) => {
    await expectTodoPickerWorks(page, { wholeDialog: true });
    await expect(page.locator(".keyboard-bar")).toBeVisible();
  });
  test("/date on a phone, above the bar", async ({ page, ownPage: _ }) => {
    await expectDatePickerWorks(page);
    await expect(page.locator(".keyboard-bar")).toBeVisible();
  });
});
