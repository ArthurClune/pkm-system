// Cmd-Z and its redo where they delete a block. What another device wrote in
// it is kept on today's note, and the person's own text never is.
import type { Page } from "@playwright/test";
import type { PagePayload, SearchPayload } from "../src/api/payloads";
import type { BlockUid, RawTitle } from "../src/api/brands";
import { leaveApp } from "./leaveApp";
import { expect, test } from "./ownPage";
import { serverJson } from "./wireJson";

const NOTHING = "Nothing to undo: it has changed since.";

async function elsewhere(page: Page, ops: object[]) {
  const res = await page.request.post("/api/ops", { data: {
    client_id: "e2e-undo-delete", batch_id: `e2e-undo-delete-${Date.now()}`, ops,
  } });
  expect(res.ok()).toBeTruthy();
}

/** The headers of the copies that the server kept of `title`'s blocks. */
async function kept(page: Page, title: RawTitle) {
  const res = await page.request.get(
    `/api/search?q=${encodeURIComponent(title)}`);
  return (await serverJson<SearchPayload>(res)).blocks
    .filter((b) => b.snippet.includes("[[conflict]]"));
}

async function onServer(page: Page, title: RawTitle) {
  return (await serverJson<PagePayload>(await page.request.get(
    `/api/page/${encodeURIComponent(title)}`))).blocks;
}
const textsOf = async (page: Page, title: RawTitle) =>
  (await onServer(page, title)).map((b) => b.text);
const uidWith = async (page: Page, title: RawTitle, text: string) =>
  (await onServer(page, title)).find((b) => b.text === text)!.uid;

let hadConflictPage = false;
test.beforeEach(async ({ page, ownPage }) => {
  expect(ownPage.title).toBeTruthy();
  hadConflictPage = (await page.request.get("/api/page/conflict")).ok();
});
// The copies are on today's note, which every spec shares.
test.afterEach(async ({ page, ownPage }) => {
  await leaveApp(page.context());
  const headers = await kept(page, ownPage.title);
  if (headers.length > 0) {
    await elsewhere(page,
      headers.map(({ uid }: { uid: BlockUid }) => ({ op: "delete", uid })));
  }
  if (!hadConflictPage) await page.request.delete("/api/page/conflict");
});

/** Two lines typed as a person does, each once the server has the last. */
async function typeLines(page: Page, title: RawTitle, first: string,
                         second: string) {
  await page.getByText("Click to start writing…").click();
  const editor = page.locator("textarea.block-input");
  await editor.pressSequentially(first);
  // Saved first, or Enter would be one step with it.
  await expect.poll(() => textsOf(page, title)).toEqual([first]);
  await editor.press("Enter");
  await expect.poll(() => textsOf(page, title)).toEqual([first, ""]);
  await editor.pressSequentially(second);
  await expect.poll(() => textsOf(page, title)).toEqual([first, second]);
}

test("removes a new line that another device changed, and keeps its words",
  async ({ page, ownPage: { title } }) => {
    await typeLines(page, title, "shopping", "buy oat milk");
    await elsewhere(page, [{ op: "update_text",
      uid: await uidWith(page, title, "buy oat milk"), text: "buy goat milk" }]);
    await page.keyboard.press("Escape");
    const texts = page.locator(".block-text");
    await expect(texts).toHaveText(["shopping", "buy goat milk"]);

    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByText(NOTHING)).toBeInViewport();
    expect(await textsOf(page, title)).toEqual(["shopping", "buy goat milk"]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => textsOf(page, title)).toEqual(["shopping"]);

    await page.getByRole("link", { name: "Daily Notes" }).click();
    const today = page.locator(".journal-day").first();
    await expect(today).toContainText(`${title} — deleted while edited elsewhere`);
    await expect(today).toContainText("buy goat milk");
  });

test("undoes a split, and keeps what another device added to its second half",
  async ({ page, ownPage: { title } }) => {
    await page.getByText("Click to start writing…").click();
    const editor = page.locator("textarea.block-input");
    await editor.pressSequentially("one two");
    await expect.poll(() => textsOf(page, title)).toEqual(["one two"]);
    for (let i = 0; i < 4; i++) await editor.press("ArrowLeft");
    await editor.press("Enter");
    await expect.poll(() => textsOf(page, title)).toEqual(["one", " two"]);
    await elsewhere(page, [{ op: "update_text",
      uid: await uidWith(page, title, " two"), text: " two and more" }]);
    await expect(page.getByText("two and more")).toBeVisible();

    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => textsOf(page, title)).toEqual(["one two"]);
    await page.getByRole("link", { name: "Daily Notes" }).click();
    await expect(page.locator(".journal-day").first())
      .toContainText("two and more");
  });

/** Undoes the second of typeLines' lines, makes it again and undoes it.
 * Typing is one step or several, by where its pauses fell. */
async function backAndForth(page: Page, title: RawTitle) {
  const shown = page.locator(".block-text, textarea.block-input");
  const lines = () => shown.evaluateAll((all) => all.map((x) =>
    (x instanceof HTMLTextAreaElement ? x.value : x.textContent)));
  const pressUntil = async (key: string, until: string[]) => {
    for (let i = 0; i < 20; i++) {
      if (JSON.stringify(await lines()) === JSON.stringify(until)) return;
      await page.keyboard.press(key);
      await page.waitForTimeout(50);
    }
    expect(await lines()).toEqual(until);
  };
  await pressUntil("ControlOrMeta+z", ["shopping"]);
  await pressUntil("ControlOrMeta+Shift+z", ["shopping", "buy oat milk"]);
  await pressUntil("ControlOrMeta+z", ["shopping"]);
  await expect.poll(() => textsOf(page, title)).toEqual(["shopping"]);
}

test("keeps no copy when nobody else wrote", async ({ page, ownPage }) => {
  await typeLines(page, ownPage.title, "shopping", "buy oat milk");
  await backAndForth(page, ownPage.title);
  expect(await kept(page, ownPage.title)).toEqual([]);
});

test("keeps no copy of what was typed and undone offline",
  async ({ page, context, ownPage: { title } }) => {
    await page.getByText("Click to start writing…").click();
    const editor = page.locator("textarea.block-input");
    await editor.pressSequentially("shopping");
    await expect.poll(() => textsOf(page, title)).toEqual(["shopping"]);
    await context.setOffline(true);
    await editor.press("Enter");
    await editor.pressSequentially("buy oat milk");
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.locator(".block-row")).toHaveCount(1);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(page.locator(".block-row")).toHaveCount(2);
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.locator(".block-row")).toHaveCount(1);
    await context.setOffline(false);
    // Sent after the rest, so once it is there they are.
    await page.locator(".block-text, textarea.block-input").first().click();
    await editor.fill("shopping list");
    await page.keyboard.press("Escape");
    await expect.poll(() => textsOf(page, title), { timeout: 20_000 })
      .toEqual(["shopping list"]);
    expect(await kept(page, title)).toEqual([]);
  });

test("keeps no copy in a second tab, with a write still on its way",
  async ({ context, ownPage: { title } }) => {
    const page = await context.newPage();
    await page.goto(`/page/${encodeURIComponent(title)}`);
    await expect(page.getByText("Working online only")).toBeVisible();
    await page.route("**/api/ops", async (route) => {
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      await route.continue();
    });
    await typeLines(page, title, "shopping", "buy oat");
    await page.locator("textarea.block-input").pressSequentially(" milk");
    await backAndForth(page, title);
    expect(await kept(page, title)).toEqual([]);
  });
