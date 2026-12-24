// The due strip on today's note and on a later day's: the same todo in the
// strip and in its block. Other specs' todos are listed too, so rows are found
// by this test's own words.
import type { Locator, Page } from "@playwright/test";
import type { BlockUid, RawTitle } from "../src/api/brands";
import type { PagePayload } from "../src/api/payloads";
import { addDays, dateOfIso, isoDate } from "../src/grammar/isoDate";
import { titleForDate } from "../src/replica/daily";
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";
import { serverJson } from "./wireJson";

const today = () => isoDate(new Date());

const strip = (page: Page) =>
  page.getByRole("region", { name: "Due", exact: true });
const stripRow = (page: Page, words: string) =>
  strip(page).locator(".todo-row", { hasText: words });
const blockRow = (page: Page, words: string) =>
  page.locator(".block-row", { hasText: words });
const input = (page: Page) => page.locator("textarea.block-input");
const notice = (page: Page) => page.locator(".due-strip-notice");
const box = (row: Locator) => row.getByRole("checkbox");

/** Words no other test uses. */
let mine: string;
/** The daily notes a test wrote to. */
let notes: RawTitle[];
/** Those among them that no other spec uses. */
let own: RawTitle[];

test.beforeEach(() => {
  mine = `ds${Date.now()}`;
  notes = [];
  own = [];
});

test.afterEach(async ({ page }) => {
  for (const title of own) {
    const res = await page.request.delete(
      `/api/page/${encodeURIComponent(title)}`);
    // 404: the test ended before it wrote.
    expect([200, 404], `DELETE ${title}`).toContain(res.status());
  }
  for (const title of notes.filter((t) => !own.includes(t))) {
    const res = await page.request.get(
      `/api/page/${encodeURIComponent(title)}`);
    if (!res.ok()) continue;
    const written = (await serverJson<PagePayload>(res)).blocks
      .filter((b) => b.text.includes(mine));
    if (written.length === 0) continue;
    const deleted = await page.request.post("/api/ops", { data: {
      client_id: "due-strip-cleanup", batch_id: `cleanup-${mine}-${title}`,
      ops: written.map((b): { op: "delete"; uid: BlockUid } =>
        ({ op: "delete", uid: b.uid })),
    } });
    expect(deleted.ok()).toBeTruthy();
  }
});

/** Types `text` as a new last block of the note on screen. */
async function write(page: Page, title: RawTitle, text: string) {
  notes.push(title);
  const note = page.locator(".journal-day, .page").first();
  const start = note.getByText("Click to start writing…");
  const last = note.locator(".block-row .block-text").last();
  await expect(start.or(last)).toBeVisible();
  if (await start.isVisible()) {
    await start.click();
  } else {
    await last.click();
    await input(page).press("End");
    await page.keyboard.press("Enter");
  }
  await expect(input(page)).toHaveValue("");
  await input(page).fill(text);
  await input(page).press("Escape");
  await waitForServerText(page, title, text);
}

/** Opens the block and puts the caret at `at`, counted from the end. */
async function edit(page: Page, words: string, at = 0) {
  await blockRow(page, words).locator(".block-text").click();
  await expect(input(page)).toBeFocused();
  await input(page).evaluate((el: HTMLTextAreaElement, back) => {
    el.setSelectionRange(el.value.length - back, el.value.length - back);
  }, at);
}

test("a todo from another page is ticked in the strip and in its block",
  async ({ page, ownPage }) => {
    const text = `{{TODO | due: ${today()}}} call ${mine}`;
    await page.getByText("Click to start writing…").click();
    await input(page).fill(text);
    await input(page).press("Escape");
    await waitForServerText(page, ownPage.title, text);

    await page.goto("/");
    await expect(stripRow(page, mine)).toContainText("written in");
    await box(stripRow(page, mine)).click();
    await expect(stripRow(page, mine)).toHaveCount(0);
    await expect(notice(page)).toContainText(`Done: "call ${mine}"`);
    const done = text.replace("{{TODO", "{{DONE");
    await waitForServerText(page, ownPage.title, done);

    await page.goto(`/page/${encodeURIComponent(ownPage.title)}`);
    await expect(box(blockRow(page, mine))).toBeChecked();
    await expect(strip(page)).toHaveCount(0);
    await box(blockRow(page, mine)).click();
    await waitForServerText(page, ownPage.title, text);
    await page.goto("/");
    await expect(stripRow(page, mine)).toHaveCount(1);
  });

test("today's own todo: ticked both ways, then dated while typed in",
  async ({ page, ownPage: _ }) => {
    await page.goto("/");
    const title = titleForDate(dateOfIso(today()));
    const text = `{{TODO | due: ${today()}}} water ${mine}`;
    await write(page, title, text);
    await expect(stripRow(page, mine)).toHaveCount(1);

    await box(stripRow(page, mine)).click();
    await expect(box(blockRow(page, mine))).toBeChecked();
    await expect(stripRow(page, mine)).toHaveCount(0);
    await notice(page).getByRole("button", { name: "Undo" }).click();
    await expect(box(blockRow(page, mine))).not.toBeChecked();
    await expect(stripRow(page, mine)).toHaveCount(1);

    // By key, also from a line that is being edited.
    await box(stripRow(page, mine)).click();
    await expect(stripRow(page, mine)).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(stripRow(page, mine)).toHaveCount(1);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(stripRow(page, mine)).toHaveCount(0);
    await edit(page, mine);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(stripRow(page, mine)).toHaveCount(1);
    await expect(box(blockRow(page, mine))).not.toBeChecked();

    await box(blockRow(page, mine)).click();
    await expect(stripRow(page, mine)).toHaveCount(0);
    await box(blockRow(page, mine)).click();
    await expect(stripRow(page, mine)).toHaveCount(1);

    await edit(page, mine);
    await page.keyboard.type(" and the ferns");
    await stripRow(page, mine).getByRole("button", { name: "Tomorrow" })
      .click();
    await expect(stripRow(page, mine)).toHaveCount(0);
    await waitForServerText(page, title,
      `{{TODO | due: ${addDays(today(), 1)}}} water ${mine} and the ferns`);
    await expect(blockRow(page, mine)).toContainText("and the ferns");
    await expect(blockRow(page, mine)).toContainText("Tomorrow");
  });

test("a later day's note: typed words and a new date are both kept",
  async ({ page, ownPage: _ }) => {
    const day = addDays(today(), 40);
    const title = titleForDate(dateOfIso(day));
    own.push(title);
    await page.goto(`/page/${encodeURIComponent(title)}`);
    await expect(strip(page)).toHaveCount(0);
    const text = `{{TODO | due: ${day}}} pack ${mine}`;
    await write(page, title, text);
    await expect(strip(page)).toContainText("1 due");

    // With the last digit of the date gone, the block is no todo for a while.
    await edit(page, mine, `}} pack ${mine}`.length);
    await page.keyboard.press("Backspace");
    await waitForServerText(page, title, text.replace(`${day}}}`,
      `${day.slice(0, -1)}}}`));
    await expect(stripRow(page, mine)).toHaveCount(1);
    await page.keyboard.type(day.slice(-1));
    await expect(input(page)).toHaveValue(text);

    await page.keyboard.press("End");
    await page.keyboard.type(" and shoes");
    // Its date, then a day in the picker, the block still open.
    await stripRow(page, mine).getByRole("button", { name: /change date$/ })
      .click();
    await page.getByRole("dialog", { name: "due date" })
      .getByRole("button", { name: "Tomorrow" }).click();
    await waitForServerText(page, title,
      `{{TODO | due: ${addDays(today(), 1)}}} pack ${mine} and shoes`);
    await expect(blockRow(page, mine)).toContainText("and shoes");
    await expect(stripRow(page, mine)).toHaveCount(0);
    await notice(page).getByRole("button", { name: "Dismiss" }).click();
    await expect(strip(page)).toHaveCount(0);
  });
