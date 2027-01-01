// A page renamed on another device while this one has it open: the view goes
// to the new title, with the caret where it was, and what is typed next lands
// there. The bug this guards against made the old page again.
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { RawTitle } from "../src/api/brands";
import { pagePath } from "../src/paths";
import { rawTitleOf } from "../src/test-mint";
import { leaveApp } from "./leaveApp";
import { expect, test as base } from "./ownPage";
import { serverTexts, waitForServerText } from "./server-state";
import { steerSocket } from "./steerSocket";

interface Elsewhere {
  /** A page with one block for each text, or only a title for one. Deleted
   * after the test, under whatever title `rename` has given it. */
  make(name: string, ...texts: string[]): Promise<RawTitle>;
  rename(from: RawTitle, to: string, merge?: boolean): Promise<RawTitle>;
  api: APIRequestContext;
}

// Another device: this context's own requests fail while it is offline.
const test = base.extend<{ elsewhere: Elsewhere }>({
  elsewhere: async ({ page, browser, ownPage }, use) => {
    expect(ownPage.title).toBeTruthy(); // it has logged in
    const other = await browser.newContext({
      storageState: await page.context().storageState() });
    const api = other.request;
    const suffix = Date.now().toString(36);
    const titles = new Set<RawTitle>();
    const named = (name: string) => {
      const title = rawTitleOf(`${name} ${suffix}`);
      titles.add(title);
      return title;
    };
    let uids = 0;
    await use({
      api,
      make: async (name, ...texts) => {
        const title = named(name);
        if (texts.length === 0) return title;
        expect((await api.post("/api/pages", { data: { title } })).ok()).toBe(true);
        const ops = texts.map((text, i) => ({
          op: "create", uid: `otr${suffix}${uids++}`, page_title: title,
          parent_uid: null, order_idx: i, text }));
        const made = await api.post("/api/ops", { data: {
          client_id: "another-device", batch_id: `otr-${suffix}-${uids}`, ops } });
        expect(made.ok()).toBe(true);
        return title;
      },
      rename: async (from, to, merge = false) => {
        const title = named(to);
        const done = await api.post(`/api/page/${encodeURIComponent(from)}/rename`,
          { data: { new_title: title, allow_merge: merge } });
        expect(done.ok()).toBe(true);
        return title;
      },
    });
    await leaveApp(page.context());
    for (const title of titles) {
      await api.delete(`/api/page/${encodeURIComponent(title)}`);
    }
    await other.close();
  },
});

const input = (within: Page | Locator) => within.locator("textarea.block-input");

async function openAt(page: Page, title: RawTitle, text: string) {
  await page.goto(pagePath(title));
  await page.locator("main .block-text", { hasText: text }).click();
  await expect(input(page)).toBeFocused();
}

const caret = (page: Page) => input(page).evaluate(
  (el) => (el as HTMLTextAreaElement).selectionStart);

async function expectAt(page: Page, title: RawTitle) {
  await expect(page).toHaveURL((url) => url.pathname === pagePath(title));
  await expect(page.locator("h1.page-title")).toHaveText(title);
}

/** The view is at `title` with the caret in `text`, `at` characters in. */
async function expectFollowed(page: Page, title: RawTitle, text: string, at: number) {
  await expectAt(page, title);
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveValue(text);
  expect(await caret(page)).toBe(at);
}

/** Types a new line, which lands on `title` and makes no page of `old`. */
async function expectTypedOn(page: Page, api: APIRequestContext,
                             title: RawTitle, old: RawTitle, texts: string[]) {
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("a line after");
  await expect.poll(() => serverTexts(api, title)).toEqual([...texts, "a line after"]);
  const gone = await api.get(`/api/page/${encodeURIComponent(old)}`);
  expect(gone.status()).toBe(404);
}

/** A tab beside `page`, which holds the replica: this one has none, and
 * reads the feed from where that stands once it knows. */
async function secondTab(page: Page, title: RawTitle, text: string): Promise<Page> {
  const tab = await page.context().newPage();
  const probed = tab.waitForResponse(
    (r) => r.url().includes("since=9223372036854775807"));
  await openAt(tab, title, text);
  await probed;
  await tab.waitForLoadState("networkidle"); // it reads the page once more
  return tab;
}

test("an open page follows a rename, with the caret", async ({ page, elsewhere }) => {
  const old = await elsewhere.make("Heron", "first", "second");
  await openAt(page, old, "second");
  await input(page).evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(3, 3));
  const title = await elsewhere.rename(old, "Grey Heron");
  await expectFollowed(page, title, "second", 3);
  await expectTypedOn(page, elsewhere.api, title, old, ["first", "second"]);
});

test("text being typed as the rename arrives goes to the new title",
     async ({ page, elsewhere }) => {
  const old = await elsewhere.make("Plover", "first");
  await openAt(page, old, "first");
  await page.keyboard.press("End");
  await page.keyboard.type(" and [[half a li"); // held: it is never saved alone
  const title = await elsewhere.rename(old, "Golden Plover");
  await expect(page.locator("h1.page-title")).toHaveText(title);
  await expect(input(page)).toBeFocused();
  await page.keyboard.type("nk]] more");
  await waitForServerText(page, title, "first and [[half a link]] more");
  await expect(page).toHaveURL((url) => url.pathname === pagePath(title));
  await expectTypedOn(page, elsewhere.api, title, old,
                      ["first and [[half a link]] more"]);
  await elsewhere.api.delete(`/api/page/${encodeURIComponent("half a link")}`);
});

test("a second tab, which has no replica, follows too", async ({ page, elsewhere }) => {
  const old = await elsewhere.make("Snipe", "first");
  const second = await secondTab(page, old, "first");
  await second.keyboard.press("End");
  const title = await elsewhere.rename(old, "Jack Snipe");
  await expectFollowed(second, title, "first", 5);
  await expectTypedOn(second, elsewhere.api, title, old, ["first"]);
});

test("a side panel follows, and keeps the caret", async ({ page, elsewhere }) => {
  const old = await elsewhere.make("Dunlin", "first");
  const host = await elsewhere.make("Shore", `see [[${old}]]`);
  await page.goto(pagePath(host));
  await page.getByRole("link", { name: old }).click({ modifiers: ["Shift"] });
  const panel = page.locator(".sidebar-panel");
  await panel.locator(".block-text", { hasText: "first" }).click();
  await page.keyboard.press("End");
  const title = await elsewhere.rename(old, "Small Dunlin");
  await expect(panel.locator(".sidebar-panel-title")).toHaveText(title);
  await expect(input(panel)).toBeFocused();
  await expectTypedOn(page, elsewhere.api, title, old, ["first"]);
  await expect(page).toHaveURL((url) => url.pathname === pagePath(host));
});

for (const delay of [60, 150]) {
  test(`lines typed on in a side panel stay lines, at ${delay} ms a key`,
       async ({ page, elsewhere }) => {
    const old = await elsewhere.make("Godwit", "first");
    const host = await elsewhere.make("Strand", `see [[${old}]]`);
    await page.goto(pagePath(host));
    await page.getByRole("link", { name: old }).click({ modifiers: ["Shift"] });
    const panel = page.locator(".sidebar-panel");
    await panel.locator(".block-text", { hasText: "first" }).click();
    await expect(input(panel)).toBeFocused();
    await page.waitForLoadState("networkidle");
    await page.keyboard.press("End");
    await page.keyboard.type(" one", { delay });
    const renamed = elsewhere.rename(old, "Black Godwit");
    await page.keyboard.type(" two three four", { delay });
    await page.keyboard.press("Enter", { delay });
    await page.keyboard.type("second line here", { delay });
    await page.keyboard.press("Enter", { delay });
    await page.keyboard.type("third line here", { delay });
    const title = await renamed;
    await expect.poll(() => serverTexts(elsewhere.api, title)).toEqual(
      ["first one two three four", "second line here", "third line here"]);
    await expect(panel.locator(".sidebar-panel-title")).toHaveText(title);
  });
}

test("a line still on its way as the rename arrives stays, and can be typed in",
     async ({ page, elsewhere }) => {
  const old = await elsewhere.make("Whimbrel", "first");
  await openAt(page, old, "first");
  await page.waitForLoadState("networkidle");
  await page.keyboard.press("End");
  await page.route("**/api/ops", async (route) => {
    await new Promise((done) => setTimeout(done, 1500));
    await route.continue();
  });
  const sent = page.waitForRequest((r) => r.url().endsWith("/api/ops"));
  await page.keyboard.press("Enter");
  await sent;
  const title = await elsewhere.rename(old, "Little Whimbrel");
  await expect(page.locator("h1.page-title")).toHaveText(title);
  await page.keyboard.type("second", { delay: 60 });
  await expect.poll(() => serverTexts(elsewhere.api, title), { timeout: 15_000 })
    .toEqual(["first", "second"]);
  await expectFollowed(page, title, "second", 6);
});

test("a page merged into another is followed there", async ({ page, elsewhere }) => {
  const old = await elsewhere.make("Ruff", "from ruff");
  await elsewhere.make("Reeve", "from reeve");
  await openAt(page, old, "from ruff");
  await page.keyboard.press("End");
  const title = await elsewhere.rename(old, "Reeve", true);
  await expectFollowed(page, title, "from ruff", 9);
  await expectTypedOn(page, elsewhere.api, title, old, ["from reeve", "from ruff"]);
});

test("a new page of the old title is not taken for the one that left it",
     async ({ page, elsewhere }) => {
  const old = await elsewhere.make("Knot", "first");
  await openAt(page, old, "first");
  await page.keyboard.press("End");
  const title = await elsewhere.rename(old, "Red Knot");
  await elsewhere.make("Knot", "another page");
  await expectFollowed(page, title, "first", 5);
  await page.keyboard.press("Enter");
  await page.keyboard.type("two");
  await waitForServerText(page, title, "two");
  // And the user can open the new one, and write there.
  await openAt(page, old, "another page");
  await page.keyboard.press("End");
  await page.keyboard.type(" too");
  await waitForServerText(page, old, "another page too");
  expect(await serverTexts(elsewhere.api, title)).toEqual(["first", "two"]);
});

for (const tab of ["the first tab", "a second tab"]) {
  test(`${tab} learns of a rename as it connects again`,
       async ({ page, elsewhere }) => {
    const socket = await steerSocket(page.context(), false);
    const old = await elsewhere.make("Teal", "first");
    let view = page;
    if (tab === "the first tab") await openAt(page, old, "first");
    else view = await secondTab(page, old, "first");
    await view.keyboard.press("End");
    await view.waitForLoadState("networkidle");
    await socket.goOffline();
    await expect(view.locator(".ws-banner", { hasText: /^Offline/ }))
      .toBeVisible({ timeout: 30_000 });
    const title = await elsewhere.rename(old, "Green Teal");
    await socket.goOnline();
    await expect(page.locator(".ws-banner")).toHaveCount(0, { timeout: 30_000 });
    if (view === page) await expectFollowed(view, title, "first", 5);
    else {
      await expectAt(view, title);
      // With no replica the text box is read-only offline, and closes only if
      // the page is read again meanwhile.
      await view.locator("main").locator(".block-text, textarea.block-input").click();
    }
    await expectTypedOn(view, elsewhere.api, title, old, ["first"]);
  });
}

test("an edit made before a rename is undone on the page",
     async ({ page, elsewhere }) => {
  const old = await elsewhere.make("Curlew", "first");
  await openAt(page, old, "first");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("second");
  await waitForServerText(page, old, "second");
  await page.locator("h1.page-title").click();
  const title = await elsewhere.make("Curlew Sands");
  await page.locator("input.page-title-input").fill(title);
  await page.locator("input.page-title-input").press("Enter");
  await expect(page).toHaveURL((url) => url.pathname === pagePath(title));
  await expect(page.locator("main .block-text", { hasText: "second" })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => serverTexts(elsewhere.api, title)).toEqual(["first", ""]);
  const gone = await elsewhere.api.get(`/api/page/${encodeURIComponent(old)}`);
  expect(gone.status()).toBe(404);
});

test("the view stays where it was scrolled to, and Back leaves the page",
     async ({ page, ownPage, elsewhere }) => {
  const texts = Array.from({ length: 80 }, (_, i) => `line ${i}`);
  const old = await elsewhere.make("Avocet", ...texts);
  await page.goto(pagePath(old));
  await expect(page.locator("main .block-text", { hasText: "line 79" })).toBeAttached();
  await page.mouse.wheel(0, 900);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(800);
  const before = await page.evaluate(() => window.scrollY);
  const title = await elsewhere.rename(old, "Pied Avocet");
  await expect(page.locator("h1.page-title")).toHaveText(title);
  await expect(page).toHaveURL((url) => url.pathname === pagePath(title));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(before);
  await page.goBack();
  await expect(page.locator("h1.page-title")).toHaveText(ownPage.title);
});
