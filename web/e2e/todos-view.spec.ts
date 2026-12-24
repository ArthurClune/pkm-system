// The Todos page: what a todo written on a page does there, by mouse and by
// keyboard, and the line that adds one. Other specs' todos are listed too, so
// rows are found by this test's own words and the overdue count is compared
// with what it was.
import type { Page } from "@playwright/test";
import type { BlockUid } from "../src/api/brands";
import type { PagePayload } from "../src/api/payloads";
import { addDays, dateOfIso, isoDate } from "../src/grammar/isoDate";
import { rawTitleOf } from "../src/test-mint";
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";
import { serverJson } from "./wireJson";

const TODO = rawTitleOf("TODO");
const today = () => isoDate(new Date());

const nav = (page: Page) => page.locator("#left-nav");
const row = (page: Page, words: string) =>
  page.locator(".todo-row", { hasText: words });
const section = (page: Page, name: string) =>
  page.getByRole("region", { name, exact: true });
const notice = (page: Page) => page.locator(".todos-notice");
const addLine = (page: Page) =>
  page.getByRole("textbox", { name: "Add a todo" });

async function todoPage(page: Page): Promise<PagePayload | null> {
  const res = await page.request.get("/api/page/TODO");
  return res.ok() ? await serverJson<PagePayload>(res) : null;
}

/** The badge's count; none also while the feed has yet to load. */
async function overdue(page: Page): Promise<number> {
  const count = nav(page).locator(".nav-count");
  return await count.count() === 0 ? 0 : Number(await count.innerText());
}

/** Words no other test uses. */
let mine: string;
/** Whether the TODO page was there before the test. */
let hadTodoPage: boolean;

test.beforeEach(async ({ page, ownPage: _ }) => {
  mine = `tv${Date.now()}`;
  hadTodoPage = await todoPage(page) !== null;
});

test.afterEach(async ({ page }) => {
  const added = ((await todoPage(page))?.blocks ?? [])
    .filter((b) => b.text.includes(mine));
  if (added.length === 0) return;
  const res = hadTodoPage
    ? await page.request.post("/api/ops", { data: {
      client_id: "todos-view-cleanup", batch_id: `cleanup-${mine}`,
      ops: added.map((b): { op: "delete"; uid: BlockUid } =>
        ({ op: "delete", uid: b.uid })),
    } })
    : await page.request.delete("/api/page/TODO");
  expect(res.ok()).toBeTruthy();
});

/** Types `lines` into the empty scratch page, a block each. */
async function write(page: Page, lines: string[]) {
  await page.getByText("Click to start writing…").click();
  const input = page.locator("textarea.block-input");
  for (const [i, line] of lines.entries()) {
    if (i > 0) await page.keyboard.press("Enter");
    await expect(input).toHaveValue("");
    await input.fill(line);
  }
  await page.keyboard.press("Escape");
}

test("tick, undo and date a page's todos from the list",
  async ({ page, ownPage }) => {
    // The page's list and the badge come from one feed, in one commit.
    await nav(page).getByRole("link", { name: /^Todos/ }).click();
    await expect(addLine(page)).toBeVisible();
    await expect(page.locator(".todos-page .loading")).toHaveCount(0);
    const before = await overdue(page);
    await page.goBack();
    const late = `{{TODO | due: ${addDays(today(), -1)}}} late ${mine}`;
    const undated = `{{TODO}} someday ${mine}`;
    await write(page, [late, undated]);
    await waitForServerText(page, ownPage.title, undated);
    await expect.poll(() => overdue(page)).toBe(before + 1);

    await nav(page).getByRole("link", { name: /^Todos/ }).click();
    await expect(page).toHaveURL(/\/todos$/);
    await expect(section(page, "Overdue").locator(".todo-row", { hasText: mine }))
      .toHaveCount(1);

    await row(page, `late ${mine}`).getByRole("checkbox").click();
    await expect(section(page, "Done this week")).toContainText(`late ${mine}`);
    await waitForServerText(
      page, ownPage.title, late.replace("{{TODO", "{{DONE"));
    await expect.poll(() => overdue(page)).toBe(before);

    await notice(page).getByRole("button", { name: "Undo" }).click();
    await expect(section(page, "Overdue")).toContainText(`late ${mine}`);
    await waitForServerText(page, ownPage.title, late);
    await expect.poll(() => overdue(page)).toBe(before + 1);

    await row(page, `someday ${mine}`)
      .getByRole("button", { name: "Tomorrow" }).click();
    await expect(section(page, "Next 7 days")).toContainText(`someday ${mine}`);
    await waitForServerText(page, ownPage.title,
      `{{TODO | due: ${addDays(today(), 1)}}} someday ${mine}`);

    await row(page, `someday ${mine}`)
      .getByRole("link", { name: ownPage.title }).click();
    await expect(page.locator(".block-row .todo-due")).toHaveCount(2);
  });

test("by keyboard, the focus goes with the row", async ({ page, ownPage }) => {
  await write(page, [`{{TODO}} someday ${mine}`]);
  await waitForServerText(page, ownPage.title, `{{TODO}} someday ${mine}`);
  await page.goto("/todos");
  const mineRow = row(page, mine);
  await mineRow.getByRole("button", { name: "Today" }).focus();
  await page.keyboard.press("Enter");
  await expect(section(page, "Today")).toContainText(mine);
  const chip = mineRow.getByRole("button", { name: "Due Today, change date" });
  await expect(chip).toBeFocused();

  await page.keyboard.press("Enter");
  await page.getByRole("dialog", { name: "due date" })
    .getByRole("button", { name: "No date" }).focus();
  await page.keyboard.press("Enter");
  await expect(section(page, "No date")).toContainText(mine);
  await expect(mineRow.getByRole("button", { name: "Today" })).toBeFocused();

  await mineRow.getByRole("checkbox").focus();
  await page.keyboard.press("Space");
  await expect(section(page, "Done this week")).toContainText(mine);
  await expect(mineRow.getByRole("checkbox")).toBeFocused();
  await expect(mineRow.getByRole("checkbox")).toBeChecked();

  await notice(page).getByRole("button", { name: "Undo" }).focus();
  await page.keyboard.press("Enter");
  await expect(section(page, "No date")).toContainText(mine);
  await expect(mineRow.getByRole("checkbox")).toBeFocused();
});

test("Cmd-Z undoes the list's own changes, and an add from its line",
  async ({ page, ownPage }) => {
    await write(page, [`{{TODO}} someday ${mine}`]);
    await waitForServerText(page, ownPage.title, `{{TODO}} someday ${mine}`);
    await nav(page).getByRole("link", { name: "Todos" }).click();
    await row(page, mine).getByRole("checkbox").click();
    await expect(section(page, "Done this week")).toContainText(mine);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(section(page, "No date")).toContainText(mine);
    await waitForServerText(page, ownPage.title, `{{TODO}} someday ${mine}`);
    await expect(page).toHaveURL(/\/todos$/);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(section(page, "Done this week")).toContainText(mine);

    await addLine(page).click();
    await page.keyboard.type(`ring ${mine}`);
    await page.keyboard.press("Enter");
    await expect(row(page, `ring ${mine}`)).toHaveCount(1);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(row(page, `ring ${mine}`)).toHaveCount(0);
    await expect(addLine(page)).toHaveValue("");

    // In a line that was cleared, the browser brings the words back.
    await page.keyboard.type("precious words");
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await expect(addLine(page)).toHaveValue("");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(addLine(page)).toHaveValue("precious words");
    await expect(section(page, "Done this week")).toContainText(mine);

    // With the list left, the undo is shown on the Todos page.
    await row(page, mine).getByRole("link", { name: ownPage.title }).click();
    await expect(page.locator(".block-row", { hasText: mine })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page).toHaveURL(/\/todos$/);
    await expect(notice(page)).toContainText(`Undone: "someday ${mine}"`);
    await expect(section(page, "No date")).toContainText(mine);
  });

test("added todos go to the end of TODO in the order typed",
  async ({ page }) => {
    await page.goto("/todos");
    await addLine(page).click();
    // Real keys, the second line begun before the first can have landed.
    await page.keyboard.type(`ring ${mine} friday`);
    await expect(page.locator(".add-todo .todo-due")).not.toHaveText("Today");
    await page.keyboard.press("Enter");
    await page.keyboard.type(`enjoy ${mine} in the sun`);
    await page.getByRole("button", { name: 'Keep "sun" as text' }).click();
    await page.keyboard.press("Enter");
    await expect(addLine(page)).toHaveValue("");
    await expect(addLine(page)).toBeFocused();
    await expect(notice(page)).toContainText(`enjoy ${mine} in the sun`);
    await expect(row(page, mine)).toHaveCount(2);

    // The next Friday, never today.
    const days = [1, 2, 3, 4, 5, 6, 7].map((n) => addDays(today(), n));
    const friday = days.find((day) => dateOfIso(day).getDay() === 5);
    const enjoy = `{{TODO | due: ${today()}}} enjoy ${mine} in the sun`;
    await waitForServerText(page, TODO, enjoy);
    const texts = (await todoPage(page))?.blocks.map((b) => b.text) ?? [];
    expect(texts.slice(-2)).toEqual(
      [`{{TODO | due: ${friday}}} ring ${mine}`, enjoy]);

    // The page itself opens as any other does.
    await row(page, `ring ${mine}`)
      .getByRole("link", { name: "TODO", exact: true }).click();
    await expect(page).toHaveURL(/\/page\/TODO/);
    await expect(page.locator(".block-row", { hasText: `ring ${mine}` }))
      .toBeVisible();
  });
