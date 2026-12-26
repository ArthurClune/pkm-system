// The date picker opens where it can be seen. Writing down a long page keeps
// the block at the foot of the window, where the browser scrolls only far
// enough for the caret, so a picker under the block would be off screen.
import type { Page } from "@playwright/test";
import { expectLineClear, expectOnScreen, input, PHONE,
         writeToTheFoot } from "./footOfPage";
import { expect, test } from "./ownPage";

const CHOICES = ["Today", "Tomorrow", "Next week", "No date"];

const PICKER_HEIGHT = 340;

async function pickCommand(page: Page, command: string, option: string) {
  await page.keyboard.type(command);
  await expect(page.getByRole("option", { name: option })).toBeAttached();
  await page.keyboard.press("Enter");
}

/** `wholeDialog` is for a window with room for all of the picker: the
 * choices sit at its top, so they can be in view while the grid is not. */
async function expectTodoPickerWorks(
  page: Page, { wholeDialog = false } = {},
) {
  await writeToTheFoot(page, PICKER_HEIGHT);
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
  await writeToTheFoot(page, PICKER_HEIGHT);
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
  test.use(PHONE);
  test("/todo on a phone, above the bar", async ({ page, ownPage: _ }) => {
    await expectTodoPickerWorks(page, { wholeDialog: true });
    await expect(page.locator(".keyboard-bar")).toBeVisible();
  });
  test("/date on a phone, above the bar", async ({ page, ownPage: _ }) => {
    await expectDatePickerWorks(page);
    await expect(page.locator(".keyboard-bar")).toBeVisible();
  });
});
