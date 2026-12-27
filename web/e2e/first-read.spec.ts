// A page opened while a change made to it from elsewhere is undelivered shows
// its blocks with that change on them, not "Click to start writing…"; one
// left meanwhile and opened again shows other devices' changes too, as does
// one another device writes to while its first read is out. The change is a
// query-table cell, written while no outline of its page is open. The page is
// a book, so taking it for empty would also write the Book template into it.
import type { Page, WebSocketRoute } from "@playwright/test";
import type { RawTitle } from "../src/api/brands";
import { rawTitleOf } from "../src/test-mint";
import { leaveApp } from "./leaveApp";
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";

const PASSWORD = "e2e-pw";
const START = "Click to start writing…";

const seeded: RawTitle[] = [];
const queryBlocks: string[] = [];

// The query block goes first: the server refuses to delete a page that a
// query macro names.
test.afterEach(async ({ page }) => {
  await leaveApp(page.context());
  for (const uid of queryBlocks.splice(0)) {
    const ops = await page.request.post("/api/ops", { data: {
      client_id: "e2e-first-read", batch_id: `e2e-first-read-rm-${uid}`,
      ops: [{ op: "delete", uid }],
    } });
    expect(ops.ok(), `delete block ${uid}: ${ops.status()}`).toBeTruthy();
  }
  for (const title of seeded.splice(0)) {
    const gone = await page.request.delete(`/api/page/${encodeURIComponent(title)}`);
    expect(gone.ok(), `delete ${title}: ${gone.status()}`).toBeTruthy();
  }
});

/** Logs in with a hydrated replica, and opens a scratch page whose query lists
 * one book. Returns the book's page. */
async function openQuery(page: Page, open: () => Promise<RawTitle>) {
  const snapshot = page.waitForResponse("**/api/sync/snapshot");
  const changes = page.waitForResponse("**/api/sync/changes*");
  await page.goto("/login");
  await page.fill("#pw", PASSWORD);
  await page.click("text=log in");
  await page.waitForURL("**/");
  await snapshot;
  await changes;

  const stamp = Date.now();
  const tag = rawTitleOf(`e2e first read ${stamp}`);
  const book = rawTitleOf(`Book/e2e First ${stamp}`);
  const made = await page.request.post("/api/pages", { data: { title: book } });
  expect(made.ok()).toBeTruthy();
  seeded.push(book, tag);
  const home = await open();
  const queryUid = `e2efr${stamp}q`;
  queryBlocks.push(queryUid);
  const hydrated = page.waitForResponse("**/api/sync/changes*");
  const lines = [`Type:: [[${tag}]]`, "Author:: Xavier",
                 "Reading Status:: Unread"];
  const ops = await page.request.post("/api/ops", { data: {
    client_id: "e2e-first-read", batch_id: `e2e-first-read-${stamp}`,
    ops: [
      ...lines.map((text, i) => ({
        op: "create", uid: `e2efr${stamp}${i}`, page_title: book,
        parent_uid: null, order_idx: i, text,
      })),
      { op: "create", uid: queryUid, page_title: home, parent_uid: null,
        order_idx: 0, text: `{{query: {and: [[${tag}]]}}}` },
    ],
  } });
  expect(ops.ok()).toBeTruthy();
  await hydrated;
  await expect(page.getByText("1 of 1 results")).toBeVisible();
  return book;
}

async function editStatus(page: Page) {
  const table = page.locator(".query-block table.data-table");
  await table.getByRole("cell", { name: "Unread", exact: true }).click();
  const editor = page.locator("textarea.cell-editor");
  await editor.fill("Read");
  await editor.press("Enter");
  await expect(editor).toHaveCount(0);
}

async function openBook(page: Page, book: RawTitle) {
  await page.locator(".query-block table.data-table")
    .getByRole("link", { name: book }).click();
  await expect(page.locator("h1.page-title")).toHaveText(book);
}

async function expectChangedPage(page: Page) {
  const blocks = page.locator("main .block-text");
  await expect(blocks).toHaveCount(3);
  await expect(blocks.nth(2)).toContainText("Read");
  await expect(blocks.nth(2)).not.toContainText("Unread");
  await expect(page.getByText(START)).toHaveCount(0);
}

/** Edits the book's status with every delivery failing. The returned call
 * lets the retries through. */
async function editUndelivered(page: Page) {
  let held = true;
  let attempts = 0;
  await page.route("**/api/ops", (route) => {
    if (!held) return route.continue();
    attempts += 1;
    return route.abort();
  });
  await editStatus(page);
  await expect.poll(() => attempts).toBeGreaterThan(0);
  return () => { held = false; };
}

test("online, a page opened before a change to it is delivered shows both",
     async ({ page, scratch }) => {
  const book = await openQuery(page, () => scratch.open());
  const release = await editUndelivered(page);

  await openBook(page, book);
  await expectChangedPage(page);

  release();
  await waitForServerText(page, book, "Reading Status:: Read");
  await expectChangedPage(page);
});

test("a page left before a change to it is delivered shows another device's "
     + "change when opened again", async ({ page, scratch }) => {
  const book = await openQuery(page, () => scratch.open());
  const release = await editUndelivered(page);
  await openBook(page, book);
  await expectChangedPage(page);
  await page.goBack();

  const author = queryBlocks[0].replace(/q$/, "1");
  const elsewhere = await page.request.post("/api/ops", { data: {
    client_id: "e2e-first-read", batch_id: `e2e-first-read-else-${author}`,
    ops: [{ op: "update_text", uid: author, text: "Author:: Yolanda" }],
  } });
  expect(elsewhere.ok()).toBeTruthy();

  await openBook(page, book);
  await expectChangedPage(page);
  await expect(page.locator("main .block-text").nth(1)).toContainText("Yolanda");

  release();
  await waitForServerText(page, book, "Reading Status:: Read");
  await expectChangedPage(page);
  await expect(page.locator("main .block-text").nth(1)).toContainText("Yolanda");
});

test("a page another device writes to while its first read is out shows that",
     async ({ page, scratch }) => {
  const book = await openQuery(page, () => scratch.open());
  let read = () => {};
  const wasRead = new Promise<void>((resolve) => { read = resolve; });
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  // The first answer is the server's from before the write.
  const isBook = (url: URL) =>
    decodeURIComponent(url.pathname) === `/api/page/${book}`;
  await page.route(isBook, async (route) => {
    const response = await route.fetch();
    read();
    await released;
    await route.fulfill({ response });
  });
  await page.locator(".query-block table.data-table")
    .getByRole("link", { name: book }).click();
  await wasRead;
  const heard = page.waitForResponse("**/api/sync/changes*");
  const stamp = Date.now();
  const ops = await page.request.post("/api/ops", { data: {
    client_id: "e2e-first-read", batch_id: `e2e-first-read-out-${stamp}`,
    ops: [{ op: "create", uid: `e2efr${stamp}o`, page_title: book,
            parent_uid: null, order_idx: 3, text: "from elsewhere" }],
  } });
  expect(ops.ok()).toBeTruthy();
  await heard;
  release();
  const blocks = page.locator("main .block-text");
  await expect(blocks).toHaveCount(4);
  await expect(blocks.nth(3)).toHaveText("from elsewhere");
});

test("offline, a page opened after a change to it shows both",
     async ({ page, context, scratch }) => {
  test.setTimeout(60_000);
  let offline = false;
  const live: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/ws$/, (ws) => {
    if (offline) {
      void ws.close();
      return;
    }
    ws.connectToServer();
    live.push(ws);
  });
  const book = await openQuery(page, () => scratch.open());
  // Cells are edited online only, so the link drops after the edit.
  const release = await editUndelivered(page);

  offline = true;
  await context.setOffline(true);
  for (const ws of live.splice(0)) await ws.close();
  await expect(page.locator(".ws-banner")).toContainText("Offline");
  await openBook(page, book);
  await expectChangedPage(page);

  release();
  offline = false;
  await context.setOffline(false);
  await waitForServerText(page, book, "Reading Status:: Read");
  await expectChangedPage(page);
});

test("a page emptied and opened again as the network goes is empty once "
     + "offline, and takes a new line", async ({ page, context, scratch }) => {
  test.setTimeout(60_000);
  let offline = false;
  const live: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/ws$/, (ws) => {
    if (offline) {
      void ws.close();
      return;
    }
    ws.connectToServer();
    live.push(ws);
  });
  await openQuery(page, () => scratch.open());
  const title = await scratch.open("Second ");
  const input = page.locator("textarea.block-input");
  await page.getByText(START).click();
  await input.fill("only line");
  await input.press("Escape");
  await waitForServerText(page, title, "only line");
  const other = await scratch.open("Third ");
  await page.getByText(START).click();
  await input.fill(`see [[${title}]]`);
  await input.press("Escape");
  await waitForServerText(page, other, `see [[${title}]]`);

  const openTitle = () =>
    page.locator("main").getByRole("link", { name: title }).click();
  await openTitle();
  await expect(page.locator("main .block-text")).toHaveText(["only line"]);

  // The network goes, but the socket still counts as connected.
  const requests = /\/api\/(ops|sync\/changes)/;
  let attempts = 0;
  await page.route(requests, () => { attempts += 1; });
  await page.locator("main .block-text").first().click();
  await input.fill("");
  await input.press("Backspace");
  await expect(page.getByText(START)).toBeVisible();
  await expect.poll(() => attempts).toBeGreaterThan(0);
  await page.goBack();
  await expect(page.locator("h1.page-title")).toHaveText(other);
  await openTitle();
  await expect(page.getByText("Loading…")).toBeVisible();

  offline = true;
  await context.setOffline(true);
  for (const ws of live.splice(0)) await ws.close();
  await expect(page.locator(".ws-banner")).toContainText("Offline");
  await page.getByText(START).click();
  await input.fill("written offline");
  await input.press("Escape");
  await expect(page.locator("main .block-text")).toHaveText(["written offline"]);

  await page.unroute(requests);
  offline = false;
  await context.setOffline(false);
  await waitForServerText(page, title, "written offline");
  await expect(page.locator("main .block-text")).toHaveText(["written offline"]);
});

test("a line another device adds stays while it is typed in, though the page "
     + "is read again and cannot be read in full", async ({ page, ownPage }) => {
  test.setTimeout(60_000);
  const { title } = ownPage;
  const texts = page.locator("main .block-text");
  const input = page.locator("textarea.block-input");
  const pulled = page.waitForResponse("**/api/sync/changes*");
  await page.getByText(START).click();
  await input.fill("mine");
  await input.press("Escape");
  await waitForServerText(page, title, "mine");
  await pulled;

  // The network fails, but the socket still counts as connected.
  const failed = { pulls: 0, reads: 0, writes: 0 };
  let down = true;
  await page.route("**/api/sync/changes*", (route) => {
    if (!down) return route.continue();
    failed.pulls += 1;
    return route.abort();
  });
  await page.route((url) => url.pathname.startsWith("/api/page/"), (route) => {
    if (!down) return route.continue();
    failed.reads += 1;
    return route.abort();
  });
  const stamp = Date.now().toString(36);
  const ops = await page.request.post("/api/ops", { data: {
    client_id: "e2e-first-read", batch_id: `e2e-first-read-line-${stamp}`,
    ops: [{ op: "create", uid: `fr${stamp}`, page_title: title,
            parent_uid: null, order_idx: 1, text: "theirs" }],
  } });
  expect(ops.ok()).toBeTruthy();
  await expect(texts).toHaveText(["mine", "theirs"]);

  // A write delivered here has the page read, which fails.
  await texts.first().click();
  await input.fill("mine too");
  await input.press("Escape");
  await expect.poll(() => failed.reads).toBeGreaterThan(0);
  await expect(texts).toHaveText(["mine too", "theirs"]);
  // The next one waits, so the page is read from this device's copy.
  await page.route("**/api/ops", (route) => {
    if (!down) return route.continue();
    failed.writes += 1;
    return route.abort();
  });
  await texts.nth(1).click();
  await input.press("End");
  await input.pressSequentially(" and mine");
  await expect.poll(() => failed.writes).toBeGreaterThan(0);
  // The page's own read is after one of the pulls, which need not be the first.
  const before = failed.pulls;
  await expect.poll(() => failed.pulls, { timeout: 20_000 })
    .toBeGreaterThan(before + 1);
  await page.waitForTimeout(1_000);
  await page.keyboard.type(" and more");
  await expect(input).toHaveValue("theirs and mine and more");

  down = false;
  await waitForServerText(page, title, "theirs and mine and more");
  await input.press("Escape");
  await expect(texts).toHaveText(["mine too", "theirs and mine and more"]);
});
