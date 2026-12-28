// A page template is written only on a page that has no blocks for certain:
// not on one that this device cannot ask the server about, unless it made the
// page itself. The other device's blocks show once the server can be asked.
import { request, type APIRequestContext, type BrowserContext, type Page,
         type WebSocketRoute } from "@playwright/test";
import type { RawTitle } from "../src/api/brands";
import type { BlockNode, PagePayload } from "../src/api/payloads";
import { rawTitleOf } from "../src/test-mint";
import { leaveApp } from "./leaveApp";
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";
import { serverJson } from "./wireJson";

const START = "Click to start writing…";
const pageUrl = (title: RawTitle) => `/api/page/${encodeURIComponent(title)}`;

/** Another device: its requests go through whatever this one's do. */
let elsewhere: APIRequestContext;
const linkedPages: RawTitle[] = [];

test.afterEach(async ({ context }) => {
  await leaveApp(context);
  for (const title of linkedPages.splice(0)) {
    await elsewhere.delete(pageUrl(title));
  }
  await elsewhere.dispose();
});

async function write(title: RawTitle, text: string) {
  const stamp = Date.now().toString(36);
  const res = await elsewhere.post("/api/ops", { data: {
    client_id: "e2e-template-offline",
    batch_id: `e2e-template-offline-${stamp}`,
    ops: [{ op: "create", uid: `to${stamp}`,
            page_title: title, parent_uid: null, order_idx: 0, text }],
  } });
  expect(res.ok()).toBeTruthy();
}

const serverTexts = async (title: RawTitle) =>
  (await serverJson<PagePayload>(await elsewhere.get(pageUrl(title))))
    .blocks.map((b: BlockNode) => b.text);

/** Logs in with a hydrated replica and a precached shell, and opens a scratch
 * page. */
async function start(page: Page, context: BrowserContext,
                     open: () => Promise<RawTitle>) {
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
  const snapshot = page.waitForResponse("**/api/sync/snapshot");
  const changes = page.waitForResponse("**/api/sync/changes*");
  await page.goto("/login");
  await page.fill("#pw", "e2e-pw");
  await page.click("text=log in");
  await page.waitForURL("**/");
  await snapshot;
  await changes;
  await page.waitForFunction(async () => {
    await navigator.serviceWorker.ready;
    return navigator.serviceWorker.controller !== null;
  });
  elsewhere = await request.newContext({
    baseURL: test.info().project.use.baseURL,
    storageState: await context.storageState(),
  });
  const home = await open();
  return {
    home,
    goOffline: async () => {
      offline = true;
      await context.setOffline(true);
      for (const ws of live.splice(0)) await ws.close();
      await expect(page.locator(".ws-banner")).toContainText("Offline");
    },
    goOnline: async () => {
      offline = false;
      await context.setOffline(false);
      await expect(page.locator(".ws-banner"))
        .toHaveCount(0, { timeout: 20_000 });
    },
  };
}

/** Has another device link to a Paper/ page, which the server then makes, and
 * waits until this one has heard of it. */
async function linkedPaper(page: Page, home: RawTitle) {
  const paper = rawTitleOf(`Paper/e2e offline ${Date.now()}`);
  linkedPages.push(paper);
  const heard = page.waitForResponse("**/api/sync/changes*");
  await write(home, `read [[${paper}]]`);
  await heard;
  const link = page.locator("main .page-link", { hasText: paper });
  await expect(link).toBeVisible();
  return { paper, link };
}

const input = (page: Page) => page.locator("textarea.block-input");
const texts = (page: Page) => page.locator("main .block-text");

test("offline, a page made elsewhere gets no template, and shows its blocks "
     + "after the reconnect", async ({ page, context, scratch }) => {
  test.setTimeout(60_000);
  const { home, goOffline, goOnline } =
    await start(page, context, () => scratch.open());
  const { paper, link } = await linkedPaper(page, home);
  await goOffline();
  await write(paper, "from elsewhere");

  await link.click();
  await expect(page.locator("h1.page-title")).toHaveText(paper);
  await page.getByText(START).click();
  await expect(input(page)).toHaveValue("");
  await input(page).fill("written offline");
  await input(page).press("Escape");
  await expect(texts(page)).toHaveText(["written offline"]);

  await goOnline();
  await waitForServerText(page, paper, "written offline");
  await expect(texts(page)).toHaveCount(2);
  await expect(texts(page).filter({ hasText: "from elsewhere" })).toBeVisible();
  expect((await serverTexts(paper)).sort())
    .toEqual(["from elsewhere", "written offline"]);
});

test("offline, a page made here gets its template, also after a reload",
     async ({ page, context, scratch }) => {
  test.setTimeout(60_000);
  const { home, goOffline, goOnline } =
    await start(page, context, () => scratch.open());
  // The replica hears of the scratch page from the feed.
  await expect(page.getByText(START)).toBeEnabled();
  await page.getByText(START).click();
  await input(page).fill("before");
  await input(page).press("Escape");
  await waitForServerText(page, home, "before");
  await goOffline();
  const paper = rawTitleOf(`Paper/e2e made here ${Date.now()}`);
  linkedPages.push(paper);
  await texts(page).first().click();
  await input(page).fill(`read [[${paper}]]`);
  await input(page).press("Escape");
  await expect(page.locator(".ws-banner")).toContainText(/changes? pending/);

  await page.reload();
  await expect(page.locator(".ws-banner")).toContainText("Offline");
  await page.locator("main .page-link", { hasText: paper }).click();
  await expect(page.locator("h1.page-title")).toHaveText(paper);
  await expect(input(page)).toHaveValue("Tags:: #Paper");
  await input(page).press("Escape");

  await goOnline();
  await waitForServerText(page, paper, "Local copy:: ");
  expect(await serverTexts(paper))
    .toEqual(["Tags:: #Paper", "URL:: ", "Date:: ", "Local copy:: "]);
});

for (const where of ["a page", "a sidebar panel"] as const) {
  test(`${where} opened while its read fails shows another device's line soon `
       + "after, with no template", async ({ page, context, scratch }) => {
    const { home } = await start(page, context, () => scratch.open());
    const { paper, link } = await linkedPaper(page, home);
    // The replica answers instead, and has not pulled the line.
    let reads = 0;
    // The second read waits until the page has been seen without the line.
    let seen!: () => void;
    const seenEmpty = new Promise<void>((done) => { seen = done; });
    await page.route("**/api/sync/changes*", (route) => route.abort());
    const isPaper = (url: URL) =>
      decodeURIComponent(url.pathname) === `/api/page/${paper}`;
    await page.route(isPaper, async (route) => {
      reads += 1;
      if (reads === 1) return route.abort();
      await seenEmpty;
      return route.continue();
    });
    await write(paper, "from elsewhere");

    await link.click(where === "a page" ? {} : { modifiers: ["Shift"] });
    const surface = where === "a page" ? page.locator("main")
      : page.getByRole("region", { name: `sidebar: ${paper}` });
    await expect(surface.getByText(START)).toBeVisible();
    seen();
    await expect(surface.locator(".block-text")).toHaveText(["from elsewhere"]);
    expect(reads).toBe(2);
    expect(await serverTexts(paper)).toEqual(["from elsewhere"]);
  });
}
