// The Todos page: what a todo written on a page does there, by mouse and by
// keyboard. Other specs' todos are listed too, so rows are found by this
// test's own words and the overdue count is compared with what it was.
import type { Page } from "@playwright/test";
import type { BlockUid, RawTitle } from "../src/api/brands";
import { addDays, isoDate } from "../src/grammar/isoDate";
import { uidOf } from "../src/test-mint";
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";

const today = () => isoDate(new Date());

const nav = (page: Page) => page.locator("#left-nav");
const row = (page: Page, words: string) =>
  page.locator(".todo-item", { hasText: words });
/** A group of the table, by its name. */
const section = (page: Page, name: string) =>
  page.getByRole("rowgroup", { name, exact: true });
const sortBy = (page: Page, column: "Topic" | "Due") =>
  page.locator(".todo-table thead").getByRole("button", { name: column })
    .click();
const duePicker = (page: Page) =>
  page.getByRole("dialog", { name: "due date" });
const topicPicker = (page: Page) =>
  page.getByRole("dialog", { name: "topic", exact: true });
const notice = (page: Page) => page.locator(".todos-notice");

/** The badge's count; none also while the feed has yet to load. */
async function overdue(page: Page): Promise<number> {
  const count = nav(page).locator(".nav-count");
  return await count.count() === 0 ? 0 : Number(await count.innerText());
}

/** Words no other test uses. */
let mine: string;

test.beforeEach(({ ownPage: _ }) => { mine = `tv${Date.now()}`; });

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
    await expect(page.locator(".todos-page")).toBeVisible();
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
    await sortBy(page, "Due");
    await expect(section(page, "Overdue").locator(".todo-item", { hasText: mine }))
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
      .getByRole("button", { name: "Set date" }).click();
    await duePicker(page).getByRole("button", { name: "Tomorrow" }).click();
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
  await sortBy(page, "Due");
  const mineRow = row(page, mine);
  await mineRow.getByRole("button", { name: "Set date" }).focus();
  await page.keyboard.press("Enter");
  await expect(duePicker(page).getByRole("button", { name: "Today" }))
    .toBeFocused();
  await page.keyboard.press("Enter");
  await expect(section(page, "Today")).toContainText(mine);
  const chip = mineRow.getByRole("button", { name: "Due Today, change date" });
  await expect(chip).toBeFocused();

  await page.keyboard.press("Enter");
  await duePicker(page).getByRole("button", { name: "No date" }).focus();
  await page.keyboard.press("Enter");
  await expect(section(page, "No date")).toContainText(mine);
  await expect(mineRow.getByRole("button", { name: "Set date" }))
    .toBeFocused();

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

test("Cmd-Z undoes the list's own changes, there and from another page",
  async ({ page, ownPage }) => {
    await write(page, [`{{TODO}} someday ${mine}`]);
    await waitForServerText(page, ownPage.title, `{{TODO}} someday ${mine}`);
    await nav(page).getByRole("link", { name: "Todos" }).click();
    await sortBy(page, "Due");
    await row(page, mine).getByRole("checkbox").click();
    await expect(section(page, "Done this week")).toContainText(mine);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(section(page, "No date")).toContainText(mine);
    await waitForServerText(page, ownPage.title, `{{TODO}} someday ${mine}`);
    await expect(page).toHaveURL(/\/todos$/);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(section(page, "Done this week")).toContainText(mine);

    // With the list left, the undo is shown on the Todos page.
    await row(page, mine).getByRole("link", { name: ownPage.title }).click();
    await expect(page.locator(".block-row", { hasText: mine })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page).toHaveURL(/\/todos$/);
    await expect(notice(page)).toContainText(`Undone: "someday ${mine}"`);
    await expect(section(page, "No date")).toContainText(mine);
  });

/** Another client's batch. */
async function elsewhere(page: Page, id: string, ops: object[]) {
  const res = await page.request.post("/api/ops", { data: {
    client_id: "e2e-todos-view", batch_id: `${mine}-batch-${id}`, ops,
  } });
  expect(res.ok()).toBeTruthy();
}

const lineUid = (at: number) => uidOf(`e2e${mine}l${at}`);

/** Writes a line on the scratch page with todos under it. */
async function writeUnder(page: Page, title: RawTitle, line: string,
                          todos: string[], at: number) {
  const parent = lineUid(at);
  const block = (uid: BlockUid, text: string, order: number,
                 under: BlockUid | null = null) => ({
    op: "create", uid, page_title: title, parent_uid: under,
    order_idx: order, text,
  });
  await elsewhere(page, String(at), [
    block(parent, line, at),
    ...todos.map((t, i) => block(uidOf(`${parent}t${i}`), t, i, parent))]);
}

test("todos show by the line they are under, and a topic can be picked",
  async ({ page, ownPage }) => {
    const [work, home] = [`Work ${mine}`, `Home ${mine}`];
    await writeUnder(page, ownPage.title, work,
                     [`{{TODO}} slides ${mine}`, `{{TODO}} budget ${mine}`], 1);
    await writeUnder(page, ownPage.title, `[[${home}]]`,
                     [`{{TODO}} radiators ${mine}`], 2);
    await page.goto("/todos");
    await expect(section(page, work).locator(".todo-item")).toHaveCount(2);
    await expect(section(page, home)).toContainText(`radiators ${mine}`);

    const slides = row(page, `slides ${mine}`);
    const pickHome = async () => {
      await slides.getByRole("button", { name: /change topic$/ }).click();
      await topicPicker(page).getByRole("button", { name: home, exact: true })
        .click();
      await expect(section(page, home)).toContainText(`slides ${mine}`);
      await waitForServerText(page, ownPage.title,
                              `{{TODO | topic: ${home}}} slides ${mine}`);
    };
    await pickHome();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(section(page, work)).toContainText(`slides ${mine}`);
    await waitForServerText(page, ownPage.title, `{{TODO}} slides ${mine}`);

    await pickHome();
    await page.reload();
    await expect(section(page, home)).toContainText(`slides ${mine}`);
  });

for (const by of ["keyboard", "mouse"]) {
  test(`a topic being typed survives its line renamed elsewhere, by ${by}`,
    async ({ page, ownPage }) => {
      const [work, attic] = [`Work ${mine}`, `Attic ${mine}`];
      const [slides, big] = [`slides ${mine}`, `Big move ${mine}`];
      await writeUnder(page, ownPage.title, work,
                       [`{{TODO}} ${slides}`, `{{TODO}} budget ${mine}`], 1);
      await page.goto("/todos");
      const cell = row(page, slides).getByRole("button", { name: /topic$/ });
      if (by === "mouse") await cell.click();
      else {
        await cell.focus();
        await page.keyboard.press("Enter");
      }
      const field = topicPicker(page).getByRole("textbox");
      if (by === "mouse") await field.click();
      await page.keyboard.type("Big");
      await expect(field).toHaveValue("Big");

      await elsewhere(page, "rename",
                      [{ op: "update_text", uid: lineUid(1), text: attic }]);
      await expect(cell).toHaveText(attic);
      await expect(field).toBeFocused();
      // Its row has not gone to a group of the new name yet.
      await expect(section(page, work)).toContainText(slides);

      await page.keyboard.type(` move ${mine}`);
      await page.keyboard.press("Enter");
      await expect(section(page, big)).toContainText(slides);
      await expect(section(page, attic)).toContainText(`budget ${mine}`);
      await expect(row(page, slides).getByRole("checkbox")).not.toBeChecked();
      await expect(cell).toBeFocused();
      await waitForServerText(page, ownPage.title,
                              `{{TODO | topic: ${big}}} ${slides}`);
    });
}

for (const width of [1200, 390]) {
  test(`a long topic is cut and widens nothing at ${width}px`,
    async ({ page, ownPage }) => {
      await page.setViewportSize({ width, height: 800 });
      const long = `Notes ${mine} from a meeting ${"with many words ".repeat(12)}`
        + "x".repeat(200);
      await writeUnder(page, ownPage.title, long, [`{{TODO}} notes ${mine}`], 1);
      await page.goto("/todos");
      const cell = row(page, `notes ${mine}`)
        .getByRole("button", { name: /change topic$/ });
      await expect(cell).toHaveAttribute("title", long);
      const { cut, over } = await cell.evaluate((el) => ({
        cut: el.scrollWidth > el.clientWidth,
        over: document.documentElement.scrollWidth - window.innerWidth,
      }));
      expect(cut).toBe(true);
      expect(over).toBeLessThanOrEqual(0);
    });
}
