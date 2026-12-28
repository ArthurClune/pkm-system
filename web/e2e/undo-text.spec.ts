// Cmd-Z on a text that something else changed after the edit it undoes: a
// write of this tab's that is still on its way, a list, or another device.
import type { Page } from "@playwright/test";
import type { PagePayload, SearchPayload } from "../src/api/payloads";
import type { RawTitle } from "../src/api/brands";
import { sha256Hex } from "../src/replica/sha256";
import { rawTitleOf, uidOf } from "../src/test-mint";
import { leaveApp } from "./leaveApp";
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";
import { serverJson } from "./wireJson";

const seeded: RawTitle[] = [];
const queryBlocks: string[] = [];

/** Another client's batch. */
async function elsewhere(page: Page, id: string, ops: object[]) {
  const res = await page.request.post("/api/ops", { data: {
    client_id: "e2e-undo-text", batch_id: `e2e-undo-text-${id}`, ops,
  } });
  expect(res.ok()).toBeTruthy();
}

// The query block goes first: the server refuses to delete a page that a
// query macro names.
test.afterEach(async ({ page }) => {
  if (seeded.length > 0) await leaveApp(page.context());
  for (const uid of queryBlocks.splice(0)) {
    await elsewhere(page, `rm-${uid}`, [{ op: "delete", uid }]);
  }
  for (const title of seeded.splice(0)) {
    const gone =
      await page.request.delete(`/api/page/${encodeURIComponent(title)}`);
    expect(gone.ok(), `delete ${title}: ${gone.status()}`).toBeTruthy();
  }
});

/** The copies of a text on `title` that a conflict left. */
async function conflictCopies(page: Page, title: RawTitle) {
  const res = await page.request.get(
    `/api/search?q=${encodeURIComponent(title)}`);
  return (await serverJson<SearchPayload>(res)).blocks
    .filter((b) => b.snippet.includes("[[conflict]]"));
}

/** The page's blocks, as the server has them. */
async function blocksOf(page: Page, title: RawTitle) {
  return (await serverJson<PagePayload>(await page.request.get(
    `/api/page/${encodeURIComponent(title)}`))).blocks;
}

async function rewrite(page: Page, from: string, to: string) {
  await page.locator(".block-text", { hasText: from }).click();
  await page.locator("textarea.block-input").fill(to);
  await page.keyboard.press("Escape");
}

test("in a second tab, on a slow link, takes in the tab's own waiting write",
  async ({ page: first, context, ownPage }) => {
    const mine = `ut${Date.now()}`;
    const [tag, record] =
      [rawTitleOf(`e2e tag ${mine}`), rawTitleOf(`e2e record ${mine}`)];
    seeded.push(record, tag);
    queryBlocks.push(`${mine}q`);
    const line = (id: string, title: RawTitle, at: number, text: string) => ({
      op: "create", uid: uidOf(`${mine}${id}`), page_title: title,
      parent_uid: null, order_idx: at, text });
    await elsewhere(first, mine, [
      line("a", record, 0, `Type:: [[${tag}]]`),
      line("b", record, 1, "Status:: Unread"),
      line("q", ownPage.title, 0, `{{query: {and: [[${tag}]]}}}`)]);

    // The first tab has this device's copy of the notes, so this one has no
    // copy to ask.
    const page = await context.newPage();
    await page.goto(`/page/${encodeURIComponent(ownPage.title)}`);
    await expect(page.getByText("Working online only")).toBeVisible();
    const table = page.locator(".query-block table.data-table");
    await table.getByRole("link", { name: record }).click();
    await expect(page.locator("h1.page-title")).toHaveText(record);
    await rewrite(page, "Unread", "Status:: Unread soon");
    await waitForServerText(page, record, "Status:: Unread soon");
    await page.goBack();

    const sent: object[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/ops", async (route) => {
      sent.push(
        ...(route.request().postDataJSON() as { ops: object[] }).ops);
      await held;
      await route.continue();
    });
    await table.getByRole("cell", { name: "Unread soon" }).click();
    const editor = page.locator("textarea.cell-editor");
    await editor.fill("Read soon");
    await editor.press("Enter");
    await expect.poll(() => sent.length).toBe(1);
    await page.keyboard.press("ControlOrMeta+z");

    // It is made, and goes to the record's page, before the link lets
    // anything through.
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(record)));
    release();
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]).toMatchObject(
      { base_text_hash: sha256Hex("Status:: Read soon") });
    await expect(page.locator(".block-row")).toHaveCount(2);
    // The word typed is taken back, and the cell's change stays.
    await waitForServerText(page, record, "Status:: Read");
    expect(await conflictCopies(page, record)).toEqual([]);
  });

test("in a second tab, puts two moved blocks back in their places",
  async ({ page: first, context, ownPage }) => {
    const mine = `ut${Date.now()}`;
    const names = ["a", "b", "c", "d", "e"].map((x) => `${mine} ${x}`);
    await elsewhere(first, mine, names.map((text, i) => ({
      op: "create", uid: uidOf(`${mine}m${i}`), page_title: ownPage.title,
      parent_uid: null, order_idx: i, text })));
    const page = await context.newPage();
    await page.goto(`/page/${encodeURIComponent(ownPage.title)}`);
    await expect(page.getByText("Working online only")).toBeVisible();
    const texts = page.locator(".block-text");
    const onServer = async () =>
      (await blocksOf(page, ownPage.title)).map((b) => b.text);
    await expect(texts).toHaveText(names);

    const [a, b, c, d, e] = names;
    await texts.filter({ hasText: b }).click();
    await page.keyboard.press("ControlOrMeta+Shift+ArrowUp");
    await expect.poll(onServer).toEqual([b, a, c, d, e]);
    await page.keyboard.press("ControlOrMeta+Shift+ArrowDown");
    await expect.poll(onServer).toEqual(names);
    await page.keyboard.press("Escape");
    await page.locator("#left-nav").getByRole("link", { name: /^Todos/ })
      .click();
    await expect(page.locator(".todos-page")).toBeVisible();

    // The server has each undo well before it says so, and a page that is
    // asked for just after one has it.
    const delay = (ms: number) =>
      new Promise((resolve) => { setTimeout(resolve, ms); });
    await page.route("**/api/page/**", async (route) => {
      await delay(100);
      await route.continue();
    });
    await page.route("**/api/ops", async (route) => {
      const response = await route.fetch();
      await delay(400);
      await route.fulfill({ response });
    });
    const sent: string[] = [];
    page.on("response", (r) => {
      if (r.url().endsWith("/api/ops")) sent.push(r.url());
    });
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => sent.length).toBe(2);
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(ownPage.title)));
    expect(await onServer()).toEqual(names);
    await page.keyboard.press("Escape");
    await expect(texts).toHaveText(names);
  });

test("does not tick a todo again whose tick was taken back since",
  async ({ page, ownPage }) => {
    const milk = `milk ut${Date.now()}`;
    await page.getByText("Click to start writing…").click();
    await page.locator("textarea.block-input").fill(`{{TODO}} ${milk}`);
    await page.keyboard.press("Escape");
    await waitForServerText(page, ownPage.title, `{{TODO}} ${milk}`);

    // The list, with the note beside it.
    await page.locator("#left-nav").getByRole("link", { name: /^Todos/ })
      .click();
    const row = page.getByRole("row").filter({ hasText: milk });
    await row.getByRole("link", { name: ownPage.title })
      .click({ modifiers: ["Shift"] });
    const note = page.locator(".sidebar-panel");
    await expect(note.locator(".block-text")).toContainText(milk);

    await row.getByRole("checkbox").click();
    await waitForServerText(page, ownPage.title, `{{DONE}} ${milk}`);
    await note.locator(".block-text").click();
    await page.locator("textarea.block-input").fill(`{{DONE}} oat ${milk}`);
    await page.keyboard.press("Escape");
    await page.locator(".todos-notice").getByRole("button", { name: "Undo" })
      .click();
    await waitForServerText(page, ownPage.title, `{{TODO}} oat ${milk}`);

    await page.keyboard.press("ControlOrMeta+z");
    await waitForServerText(page, ownPage.title, `{{TODO}} ${milk}`);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await waitForServerText(page, ownPage.title, `{{TODO}} oat ${milk}`);
  });

test("and its redo leave what another device wrote in the same block",
  async ({ page, ownPage }) => {
    const mine = `ut${Date.now()}`;
    const texts = page.locator(".block-text");
    await page.getByText("Click to start writing…").click();
    await page.locator("textarea.block-input").fill(`buy milk ${mine}`);
    await page.keyboard.press("Escape");
    await rewrite(page, mine, `buy oat milk ${mine}`);
    await waitForServerText(page, ownPage.title, `buy oat milk ${mine}`);
    const [block] = await blocksOf(page, ownPage.title);
    await elsewhere(page, `${mine}-1`, [{ op: "update_text", uid: block.uid,
      text: `buy oat milk ${mine} today` }]);
    await expect(texts).toHaveText(`buy oat milk ${mine} today`);

    await page.keyboard.press("ControlOrMeta+z");
    await waitForServerText(page, ownPage.title, `buy milk ${mine} today`);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await waitForServerText(page, ownPage.title, `buy oat milk ${mine} today`);
    expect(await conflictCopies(page, ownPage.title)).toEqual([]);
  });

const NOTHING = "Nothing to undo: it has changed since.";

test("leaves words that another device changed again, and says so",
  async ({ page, ownPage }) => {
    const mine = `ut${Date.now()}`;
    const texts = page.locator(".block-text");
    await page.getByText("Click to start writing…").click();
    await page.locator("textarea.block-input").fill(`${mine} buy milk`);
    await page.keyboard.press("Escape");
    await rewrite(page, mine, `${mine} buy milk now`);
    await rewrite(page, mine, `${mine} buy oat milk now`);
    await waitForServerText(page, ownPage.title, `${mine} buy oat milk now`);
    const [block] = await blocksOf(page, ownPage.title);
    await elsewhere(page, `${mine}-1`, [{ op: "update_text", uid: block.uid,
      text: `${mine} buy goat milk now` }]);
    await expect(texts).toHaveText(`${mine} buy goat milk now`);

    // Twice, quickly: only the first finds its words changed.
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByText(NOTHING)).toBeInViewport();
    await waitForServerText(page, ownPage.title, `${mine} buy goat milk`);
    expect(await conflictCopies(page, ownPage.title)).toEqual([]);
  });

test("does not join a word that another device put after a space",
  async ({ page, ownPage }) => {
    const mine = `ut${Date.now()}`;
    await page.getByText("Click to start writing…").click();
    await page.locator("textarea.block-input").fill(`${mine} buy mil`);
    await page.keyboard.press("Escape");
    await rewrite(page, mine, `${mine} buy milk `);
    await waitForServerText(page, ownPage.title, `${mine} buy milk `);
    const [block] = await blocksOf(page, ownPage.title);
    await elsewhere(page, `${mine}-1`, [{ op: "update_text", uid: block.uid,
      text: `${mine} buy milk today` }]);
    await expect(page.locator(".block-text"))
      .toHaveText(`${mine} buy milk today`);

    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByText(NOTHING)).toBeInViewport();
    await waitForServerText(page, ownPage.title, `${mine} buy milk today`);
  });

test("says so on the page it goes to, and in sight of a block far down it",
  async ({ page, ownPage }) => {
    const mine = `ut${Date.now()}`;
    await elsewhere(page, mine, Array.from({ length: 60 }, (_, i) => ({
      op: "create", uid: uidOf(`${mine}b${i}`), page_title: ownPage.title,
      parent_uid: null, order_idx: i,
      text: i === 59 ? `${mine} milk` : `line ${i}` })));
    await rewrite(page, mine, `${mine} oat milk`);
    await waitForServerText(page, ownPage.title, `${mine} oat milk`);
    await page.locator("#left-nav").getByRole("link", { name: /^Todos/ })
      .click();
    await expect(page.locator(".todos-page")).toBeVisible();
    await elsewhere(page, `${mine}-1`, [{ op: "update_text",
      uid: uidOf(`${mine}b59`), text: `${mine} goat milk` }]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(ownPage.title)));
    await expect(page.getByText(NOTHING)).toBeInViewport();

    // With the block in sight, and so the top of the page out of it.
    await rewrite(page, mine, `${mine} soya milk`);
    await waitForServerText(page, ownPage.title, `${mine} soya milk`);
    await elsewhere(page, `${mine}-2`, [{ op: "update_text",
      uid: uidOf(`${mine}b59`), text: `${mine} rice milk` }]);
    await expect(page.locator(".block-text", { hasText: `${mine} rice milk` }))
      .toBeInViewport();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByText(NOTHING)).toBeInViewport();
  });

/** Many lines, one of which says "milk", the page open on them. */
async function longPage(page: Page, title: RawTitle, mine: string,
                        milkAt: number) {
  await elsewhere(page, mine, Array.from({ length: 60 }, (_, i) => ({
    op: "create", uid: uidOf(`${mine}b${i}`), page_title: title,
    parent_uid: null, order_idx: i,
    text: i === milkAt ? `${mine} milk` : `line ${i}` })));
  await expect(page.locator(".block-text", { hasText: `${mine} milk` }))
    .toHaveCount(1);
}

/** What the caret's line, in a block of one line, has over it. */
const covered = (page: Page) => page.evaluate(() => {
  const notice = document.querySelector(".edit-notice");
  const input = document.querySelector("textarea.block-input");
  if (!notice || !input) return `${notice ? "no editor" : "no notice"}`;
  const [over, line] = [notice, input].map((el) => el.getBoundingClientRect());
  return line.top < over.bottom && line.bottom > over.top
    ? `"${(input as HTMLTextAreaElement).value}" at ${line.top}` : null;
});

for (const [name, viewport] of [
  ["a desktop's width", { width: 1200, height: 800 }],
  ["a phone's width", { width: 390, height: 844 }],
] as const) {
  test(`its notice leaves the caret's line in sight, at ${name}`,
    async ({ page, ownPage }) => {
      await page.setViewportSize(viewport);
      const mine = `ut${Date.now()}`;
      await longPage(page, ownPage.title, mine, 40);
      await page.locator(".block-text", { hasText: `${mine} milk` }).click();
      const editor = page.locator("textarea.block-input");
      await editor.fill(`${mine} oat milk`);
      await waitForServerText(page, ownPage.title, `${mine} oat milk`);
      await elsewhere(page, `${mine}-1`, [{ op: "update_text",
        uid: uidOf(`${mine}b40`), text: `${mine} goat milk` }]);
      await expect(editor).toHaveValue(`${mine} goat milk`);
      for (const top of [14, 46]) {
        await editor.fill(`${mine} oat${top} milk`);
        await waitForServerText(page, ownPage.title, `${mine} oat${top} milk`);
        await elsewhere(page, `${mine}-${top}`, [{ op: "update_text",
          uid: uidOf(`${mine}b40`), text: `${mine} goat${top} milk` }]);
        await expect(editor).toHaveValue(`${mine} goat${top} milk`);
        await expect(page.getByText(NOTHING)).toHaveCount(0);
        // Where the notice comes.
        await editor.evaluate((el, y) =>
          window.scrollBy(0, el.getBoundingClientRect().top - y), top);
        await page.keyboard.press("ControlOrMeta+z");
        await expect(page.getByText(NOTHING)).toBeInViewport();
        await expect.poll(() => covered(page), `at ${top}`).toBeNull();
      }

      const hidden: (string | null)[] = [];
      for (let i = 39; i >= 0; i--) {
        await page.keyboard.press("ArrowUp");
        await expect(editor).toHaveValue(`line ${i}`);
        hidden.push(await covered(page));
      }
      expect(hidden.filter((line) => line !== null)).toEqual([]);
    });
}

test("its notice goes with the next edit, and with the next undo",
  async ({ page, ownPage }) => {
    const mine = `ut${Date.now()}`;
    await longPage(page, ownPage.title, mine, 3);
    const refused = async (n: number) => {
      await rewrite(page, `${mine} `, `${mine} oat${n} milk`);
      await waitForServerText(page, ownPage.title, `${mine} oat${n} milk`);
      await elsewhere(page, `${mine}-${n}`, [{ op: "update_text",
        uid: uidOf(`${mine}b3`), text: `${mine} goat${n} milk` }]);
      await expect(page.locator(".block-text",
                                { hasText: `${mine} goat${n} milk` }))
        .toBeVisible();
      await page.keyboard.press("ControlOrMeta+z");
      await expect(page.getByText(NOTHING)).toBeVisible();
    };
    await refused(1);
    const editor = page.locator("textarea.block-input");
    await page.keyboard.press("End");
    await page.keyboard.type(" now");
    await expect(page.getByText(NOTHING)).toHaveCount(0);

    await page.getByText("line 5", { exact: true }).click();
    await editor.fill("line five");
    await page.keyboard.press("Escape");
    await waitForServerText(page, ownPage.title, "line five");
    await refused(2);
    // A quicker press leaves it to be read.
    await page.waitForTimeout(1100);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByText("line 5", { exact: true })).toBeVisible();
    await expect(page.getByText(NOTHING)).toHaveCount(0);
  });

test("and redo go back and forth between the same two texts",
  async ({ page, ownPage }) => {
    const mine = `ut${Date.now()}`;
    const line = page.locator(".block-text", { hasText: mine });
    const editor = page.locator("textarea.block-input");
    await elsewhere(page, mine, [{ op: "create", uid: uidOf(`${mine}a`),
      page_title: ownPage.title, parent_uid: null, order_idx: 0,
      text: `${mine} buy` }]);
    await rewrite(page, mine, `${mine} buy milk`);
    await waitForServerText(page, ownPage.title, `${mine} buy milk`);
    await elsewhere(page, `${mine}-1`, [{ op: "update_text",
      uid: uidOf(`${mine}a`), text: `${mine} buy milk today` }]);
    await expect(line).toHaveText(`${mine} buy milk today`);
    for (const _ of [1, 2]) {
      await page.keyboard.press("ControlOrMeta+z");
      await expect(editor).toHaveValue(`${mine} buy today`);
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await expect(editor).toHaveValue(`${mine} buy milk today`);
    }
    await waitForServerText(page, ownPage.title, `${mine} buy milk today`);
    expect(await conflictCopies(page, ownPage.title)).toEqual([]);
  });

test("and redo give back a paste whose second line another device deleted",
  async ({ page, ownPage }) => {
    const mine = `ut${Date.now()}`;
    const editor = page.locator("textarea.block-input");
    const line = page.locator(".block-text", { hasText: mine });
    const added = page.locator(".block-text", { hasText: "rye bread" });
    await elsewhere(page, mine, [{ op: "create", uid: uidOf(`${mine}a`),
      page_title: ownPage.title, parent_uid: null, order_idx: 0,
      text: `${mine} list ` }]);
    await line.click();
    await page.keyboard.press("End");
    await editor.evaluate((el, text) => {
      // Pastes as an outline. The real key would paste the clipboard too.
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "v",
        metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      const data = new DataTransfer();
      data.setData("text/plain", text);
      el.dispatchEvent(new ClipboardEvent("paste", {
        clipboardData: data, bubbles: true, cancelable: true }));
    }, "oat milk\nrye bread");
    await waitForServerText(page, ownPage.title, "rye bread");
    await page.keyboard.press("Escape");
    const [first, second] = await blocksOf(page, ownPage.title);
    expect(first.text).toBe(`${mine} list oat milk`);
    await elsewhere(page, `${mine}-1`, [
      { op: "delete", uid: second.uid },
      { op: "update_text", uid: first.uid, text: `${first.text} today` }]);
    await expect(line).toHaveText(`${mine} list oat milk today`);
    await expect(added).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+z");
    await waitForServerText(page, ownPage.title, `${mine} list  today`);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await waitForServerText(page, ownPage.title,
                            `${mine} list oat milk today`);
    await waitForServerText(page, ownPage.title, "rye bread");
    await expect(page.locator(".edit-notice")).toHaveCount(0);
  });

test("can be made again when the server refused it and its redo",
  async ({ page, ownPage }) => {
    const mine = `ut${Date.now()}`;
    const editor = page.locator("textarea.block-input");
    await elsewhere(page, mine, [{ op: "create", uid: uidOf(`${mine}a`),
      page_title: ownPage.title, parent_uid: null, order_idx: 0,
      text: `${mine} one` }]);
    await rewrite(page, mine, `${mine} one two`);
    await waitForServerText(page, ownPage.title, `${mine} one two`);
    const held: (() => void)[] = [];
    let refused = 0;
    await page.route("**/api/ops", async (route) => {
      if (refused === 2) return route.continue();
      refused += 1;
      if (refused === 1) await new Promise<void>((go) => { held.push(go); });
      return route.fulfill({ status: 400, json: { detail: "refused" } });
    });
    await page.keyboard.press("ControlOrMeta+z");
    await expect(editor).toHaveValue(`${mine} one`);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(editor).toHaveValue(`${mine} one two`);
    await expect.poll(() => held.length).toBe(1);
    held[0]();
    await expect.poll(() => refused).toBe(2);
    await expect(page.getByText("Local state repaired")).toBeVisible();
    await expect(editor).toHaveValue(`${mine} one two`);
    await page.keyboard.press("ControlOrMeta+z");
    await waitForServerText(page, ownPage.title, `${mine} one`);
  });
