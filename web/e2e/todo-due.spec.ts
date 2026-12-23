// A todo's due date, by the ways a person sets one: /todo and its picker,
// Cmd-Enter, and the chip at the end of the text, by mouse and by keyboard.
import type { Locator, Page } from "@playwright/test";
import { addDays, isoDate } from "../src/grammar/isoDate";
import { expect, test, type OwnPage } from "./ownPage";
import { waitForServerText } from "./server-state";

const input = (page: Page) => page.locator("textarea.block-input");
const chip = (page: Page) => page.locator(".block-row .todo-due");
const checkbox = (page: Page) => page.locator(".block-row .todo-checkbox");
const duePicker = (page: Page) =>
  page.getByRole("dialog", { name: "due date" });
const todayIso = () => isoDate(new Date());

const undo = (page: Page) => page.keyboard.press("ControlOrMeta+z");

/** Types the page's first block and leaves it saved, as one undo step. */
async function writeBlock(page: Page, ownPage: OwnPage, text: string) {
  await page.getByText("Click to start writing…").click();
  await input(page).fill(text);
  await input(page).press("Escape");
  await waitForServerText(page, ownPage.title, text);
}

async function pickTodoCommand(page: Page) {
  await page.keyboard.type("/todo");
  await expect(page.getByRole("option", { name: "to-do" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(duePicker(page)).toBeVisible();
}

async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 80; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

test("/todo, a day by mouse, then more words", async ({ page, ownPage }) => {
  const tomorrow = addDays(todayIso(), 1);
  await page.getByText("Click to start writing…").click();
  await page.keyboard.type("buy milk ");
  await pickTodoCommand(page);
  await expect(input(page))
    .toHaveValue(`{{TODO | due: ${todayIso()}}} buy milk `);
  await duePicker(page).getByRole("button", { name: "Tomorrow" }).click();
  await expect(duePicker(page)).toHaveCount(0);
  await expect(input(page)).toBeFocused();
  await page.keyboard.type("today");
  const text = `{{TODO | due: ${tomorrow}}} buy milk today`;
  await expect(input(page)).toHaveValue(text);

  await input(page).press("Escape");
  await expect(chip(page)).toContainText("Tomorrow");
  await expect(checkbox(page)).not.toBeChecked();
  await waitForServerText(page, ownPage.title, text);
  await page.reload();
  await expect(chip(page)).toContainText("Tomorrow");
  await expect(page.locator(".block-row .block-text"))
    .toContainText("buy milk today");
});

test("typing on after /todo keeps today and closes the picker",
  async ({ page, ownPage: _ }) => {
    await page.getByText("Click to start writing…").click();
    await pickTodoCommand(page);
    await page.keyboard.type("buy milk");
    await expect(duePicker(page)).toHaveCount(0);
    await expect(input(page))
      .toHaveValue(`{{TODO | due: ${todayIso()}}} buy milk`);
  });

test("a pick in the editor is one undo step", async ({ page, ownPage }) => {
  const dated = `{{TODO | due: 2030-06-10}} buy milk `;
  await writeBlock(page, ownPage, dated);
  await page.locator(".block-row .block-text").click();
  await expect(input(page)).toBeFocused();
  await input(page).evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(el.value.length, el.value.length));
  await pickTodoCommand(page);
  // On a block that is already a todo the command changes nothing itself.
  await expect(input(page)).toHaveValue(dated);
  await waitForServerText(page, ownPage.title, dated);
  await duePicker(page).getByRole("button", { name: "No date" }).click();
  await expect(input(page)).toHaveValue("{{TODO}} buy milk ");
  await undo(page);
  await expect(input(page)).toHaveValue(dated);
});

test("No date on the chip, and one undo", async ({ page, ownPage }) => {
  const dated = `{{TODO | due: ${todayIso()}}} buy  milk `;
  await writeBlock(page, ownPage, dated);
  await chip(page).click();
  // The chip is a button inside the row: its click must not open the editor.
  await expect(input(page)).toHaveCount(0);
  await duePicker(page).getByRole("button", { name: "No date" }).click();
  await expect(chip(page)).toHaveCount(0);
  await expect(checkbox(page)).toBeVisible();
  await waitForServerText(page, ownPage.title, "{{TODO}} buy  milk ");

  await undo(page);
  await expect(chip(page)).toContainText("Today");
  await waitForServerText(page, ownPage.title, dated);
});

test("Cmd-Enter dates a plain block today, and one undo",
  async ({ page, ownPage }) => {
    const plain = "buy  milk ";
    await writeBlock(page, ownPage, plain);
    await page.locator(".block-row .block-text").click();
    await input(page).press("ControlOrMeta+Enter");
    const todo = `{{TODO | due: ${todayIso()}}} ${plain}`;
    await expect(input(page)).toHaveValue(todo);
    await input(page).press("Escape");
    await expect(chip(page)).toContainText("Today");
    await waitForServerText(page, ownPage.title, todo);

    await undo(page);
    await expect(checkbox(page)).toHaveCount(0);
    await waitForServerText(page, ownPage.title, plain);
  });

test("a ticked todo keeps its chip and loses its colour",
  async ({ page, ownPage }) => {
    await writeBlock(page, ownPage, `{{TODO | due: ${todayIso()}}} buy milk`);
    const clear = "rgba(0, 0, 0, 0)";
    await expect(chip(page)).not.toHaveCSS("background-color", clear);
    await checkbox(page).click();
    await expect(checkbox(page)).toBeChecked();
    await expect(chip(page)).toContainText("Today");
    await expect(chip(page)).toHaveCSS("background-color", clear);
  });

test("a click on the checkbox ticks it without opening the block",
  async ({ page, ownPage }) => {
    const todo = `{{TODO | due: ${todayIso()}}} buy milk`;
    await writeBlock(page, ownPage, todo);
    await checkbox(page).click();
    await waitForServerText(page, ownPage.title,
      `{{DONE | due: ${todayIso()}}} buy milk`);
    await expect(input(page)).toHaveCount(0);

    // The box keeps the focus, and undo still works from there.
    await expect(checkbox(page)).toBeFocused();
    await undo(page);
    await expect(checkbox(page)).not.toBeChecked();
    await waitForServerText(page, ownPage.title, todo);
  });

test("the chip by keyboard alone", async ({ page, ownPage }) => {
  await writeBlock(page, ownPage, "{{TODO | due: 2030-06-10}} buy milk");
  await tabTo(page, chip(page));
  await page.keyboard.press("Enter");
  await expect(duePicker(page).getByRole("button", { name: "Today" }))
    .toBeFocused();
  await tabTo(page, duePicker(page)
    .getByRole("button", { name: "15", exact: true }));
  await page.keyboard.press("Enter");
  await expect(duePicker(page)).toHaveCount(0);
  await expect(chip(page)).toHaveText("Sat 15 Jun 2030");
  await expect(chip(page)).toBeFocused();
  await waitForServerText(page, ownPage.title,
    "{{TODO | due: 2030-06-15}} buy milk");
});
