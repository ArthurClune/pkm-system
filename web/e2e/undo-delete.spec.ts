// Cmd-Z and its redo where they delete a block. What another device wrote in
// it is kept on today's note, and the person's own text never is.
import type { Page } from "@playwright/test";
import type { PagePayload, SearchPayload } from "../src/api/payloads";
import type { BlockUid, RawTitle } from "../src/api/brands";
import { rawTitleOf, uidOf } from "../src/test-mint";
import { leaveApp } from "./leaveApp";
import { expect, test } from "./ownPage";
import { serverJson } from "./wireJson";

const NOTHING = "Nothing to undo: it has changed since.";

let batches = 0;
async function elsewhere(page: Page, ops: object[]) {
  const res = await page.request.post("/api/ops", { data: {
    client_id: "e2e-undo-delete", ops,
    batch_id: `e2e-undo-delete-${Date.now()}-${batches++}`,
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

/** The one copy that the server kept of `title`'s blocks: its header, and
 * what is under it. */
async function oneCopy(page: Page, title: RawTitle) {
  const headers = await kept(page, title);
  expect(headers).toHaveLength(1);
  const [{ uid, page_title: day }] = headers;
  const { text, children } =
    (await onServer(page, day)).find((b) => b.uid === uid)!;
  return { text, texts: children.map((b) => b.text) };
}

async function onServer(page: Page, title: RawTitle) {
  return (await serverJson<PagePayload>(await page.request.get(
    `/api/page/${encodeURIComponent(title)}`))).blocks;
}
const textsOf = async (page: Page, title: RawTitle) =>
  (await onServer(page, title)).map((b) => b.text);
const uidWith = async (page: Page, title: RawTitle, text: string) =>
  (await onServer(page, title)).find((b) => b.text === text)!.uid;

/** What is under a block at the top of the page. */
const under = async (page: Page, title: RawTitle, uid: BlockUid) =>
  (await onServer(page, title)).find((b) => b.uid === uid)
    ?.children.map((b) => b.text);

/** Pages that a test made besides its own. */
const movedTo: RawTitle[] = [];
const queryBlocks: string[] = [];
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
  // The server refuses to delete a page that a query names.
  for (const uid of queryBlocks.splice(0)) {
    await elsewhere(page, [{ op: "delete", uid }]);
  }
  for (const made of movedTo.splice(0)) {
    await page.request.delete(`/api/page/${encodeURIComponent(made)}`);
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

for (const [where, isSecond] of [["", false], [" in a second tab", true]] as const) {
  test(`keeps what another device wrote in a line that it moved away${where}`,
    async ({ page: first, context, ownPage: { title } }) => {
      const other = rawTitleOf(`${title} moved`);
      movedTo.push(other);
      const page = isSecond ? await context.newPage() : first;
      if (isSecond) {
        await page.goto(`/page/${encodeURIComponent(title)}`);
        await expect(page.getByText("Working online only")).toBeVisible();
      }
      await typeLines(page, title, "shopping", "buy milk");
      const uid = await uidWith(page, title, "buy milk");
      await elsewhere(page, [
        { op: "move", uid, page_title: other, parent_uid: null, order_idx: 0 },
        { op: "update_text", uid, text: "buy milk and tea" }]);
      await page.keyboard.press("Escape");
      await expect(page.locator(".block-text")).toHaveText(["shopping"]);
      // The first tab's worker hashes on this device's copy of the notes,
      // which can get the move after the page has shown it.
      await page.waitForTimeout(1000);

      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(async () => textsOf(page, other))
        .not.toEqual(["buy milk and tea"]);
      const copy = await oneCopy(page, title);
      expect(copy.text).toContain(`[[${other}]] — overwritten by`);
      expect(copy.texts).toEqual(["buy milk and tea"]);
    });
}

test("keeps what another device put under a line that a redo deletes elsewhere",
  async ({ page, ownPage: { title } }) => {
    const other = rawTitleOf(`${title} moved`);
    movedTo.push(other);
    await typeLines(page, title, "shopping", "list");
    const list = await uidWith(page, title, "list");
    const [tea, milk] = ["tea", "milk"].map((name) =>
      uidOf(`e2eud${Date.now()}${name}`));
    await elsewhere(page, [{ op: "create", uid: tea, page_title: title,
      parent_uid: list, order_idx: 0, text: "tea" }]);
    const texts = page.locator(".block-text");
    await page.keyboard.press("Escape");
    await expect(texts).toHaveText(["shopping", "list", "tea"]);

    await texts.nth(2).click();
    await page.locator("textarea.block-input").press("Control+Meta+ArrowUp");
    await expect(page.locator(".block-row.selected")).toHaveCount(1);
    await page.keyboard.press("Backspace");
    await expect.poll(() => under(page, title, list)).toEqual([]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => under(page, title, list)).toEqual(["tea"]);
    await elsewhere(page, [{ op: "create", uid: milk, page_title: title,
      parent_uid: tea, order_idx: 0, text: "milk" }]);
    await page.keyboard.press("Escape");
    await expect(texts).toHaveText(["shopping", "list", "tea", "milk"]);

    // Its undo of "list" is on its way while the other device moves "tea".
    let held = 0;
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/ops", async (route) => {
      held += 1;
      await released;
      await route.continue();
    });
    const rows = page.locator(".block-row");
    for (let i = 0; i < 20 && await rows.count() > 1; i++) {
      await page.keyboard.press("ControlOrMeta+z");
      await page.waitForTimeout(100);
    }
    await expect.poll(() => held).toBeGreaterThan(0);
    await elsewhere(page, [{ op: "move", uid: tea, page_title: other,
      parent_uid: null, order_idx: 0 }]);
    release();
    await expect.poll(() => textsOf(page, title)).toEqual(["shopping"]);

    for (let i = 0; i < 20 && (await textsOf(page, other)).length > 0; i++) {
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await page.waitForTimeout(200);
    }
    expect(await textsOf(page, other)).toEqual([]);
    const copy = (await kept(page, title)).find((b) =>
      b.snippet.includes("moved]] — deleted while edited elsewhere"));
    expect(copy, "no copy was kept").toBeDefined();
    const [tree] = (await onServer(page, copy!.page_title))
      .find((b) => b.uid === copy!.uid)!.children;
    expect([tree.text, ...tree.children.map((b) => b.text)])
      .toEqual(["tea", "milk"]);
  });

test("keeps another device's words that a cell's Undo put back",
  async ({ page, ownPage: { title } }) => {
    const tag = rawTitleOf(`e2e cells ${Date.now()}`);
    movedTo.push(tag);
    const queryUid = `e2eud${Date.now()}q`;
    queryBlocks.push(queryUid);
    const list = rawTitleOf(`${title} list`);
    movedTo.unshift(list);
    await elsewhere(page, [{ op: "create", uid: queryUid, page_title: list,
      parent_uid: null, order_idx: 0, text: `{{query: {and: [[${tag}]]}}}` }]);
    await typeLines(page, title, `Type:: [[${tag}]] in [[${list}]]`,
                    "Author:: Ada");
    await elsewhere(page, [{ op: "update_text",
      uid: await uidWith(page, title, "Author:: Ada"),
      text: "Author:: Ada and Bo" }]);
    await page.keyboard.press("Escape");
    await expect(page.getByText("Ada and Bo")).toBeVisible();

    await page.locator(".block-text").getByRole("link", { name: list }).click();
    const table = page.locator(".query-block table.data-table");
    await table.getByRole("cell", { name: "Ada and Bo" }).click();
    const editor = page.locator("textarea.cell-editor");
    await editor.fill("Ada");
    await editor.press("Enter");
    await expect.poll(() => textsOf(page, title)).toContain("Author:: Ada");
    await page.locator(".table-notice")
      .getByRole("button", { name: "Undo" }).click();
    await expect.poll(() => textsOf(page, title))
      .toContain("Author:: Ada and Bo");

    await page.goBack();
    await expect(page.locator(".block-row")).toHaveCount(2);
    for (let i = 0; i < 20 && await page.locator(".block-row").count() > 1; i++) {
      await page.keyboard.press("ControlOrMeta+z");
      await page.waitForTimeout(100);
    }
    await expect.poll(() => textsOf(page, title)).toHaveLength(1);
    expect((await oneCopy(page, title)).texts).toEqual([" and Bo"]);
  });
