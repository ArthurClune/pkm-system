// A reload soon after typing asks nothing and loses nothing, whether the
// replica is still opening, open, or held by a repair: the page keeps a copy
// of what is not yet stored, and the next page load puts it back.
import type { Page } from "@playwright/test";
import { expect, test } from "./ownPage";
import { serverTexts, waitForServerText } from "./server-state";
import { answerDialogs, reloadHoldingWasm, typeLine } from "./unstored";

// Its precache would answer for the held wasm.
test.use({ serviceWorkers: "block" });

const RELOADS = {
  // What the browser's own button does. page.reload() would also wait for
  // the load, which the tests do themselves.
  "the browser's reload": async (page: Page) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.reload");
  },
  "a reload the app makes": (page: Page) =>
    page.evaluate(() => { setTimeout(() => location.reload(), 0); }),
} as const;

/** Refuses the page's next batch, so a repair starts, and holds the repair's
 * snapshot, and with it the replica. The return value lets it go. */
async function holdARepair(page: Page): Promise<() => void> {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let refused = false;
  let asked = false;
  await page.route("**/api/ops", async (route) => {
    if (refused) return route.continue();
    refused = true;
    return route.fulfill({ status: 400, json: { detail: "refused" } });
  });
  await page.route("**/api/sync/snapshot*", async (route) => {
    asked = true;
    await held;
    await route.continue().catch(() => undefined);
  });
  await page.keyboard.type(" refused");
  await expect.poll(() => asked).toBe(true);
  return release;
}

for (const [how, reload] of Object.entries(RELOADS)) {
  for (const [stretch, pause] of [
    ["still being typed", 0],
    ["waiting for the replica", 800],
  ] as const) {
    test(`${how} keeps text ${stretch}, and asks nothing`, async ({ page, ownPage }) => {
      const release = await reloadHoldingWasm(page);
      const dialogs = answerDialogs(page, "leave");
      const text = `typed early ${Date.now()}`;
      await typeLine(page, text);
      await page.waitForTimeout(pause);

      const loaded = page.waitForEvent("domcontentloaded");
      await reload(page);
      await loaded;
      expect(dialogs).toEqual([]);
      expect(await serverTexts(page, ownPage.title)).toEqual([]);
      release();
      await waitForServerText(page, ownPage.title, text);
      await expect(page.locator(".block-text", { hasText: text })).toHaveCount(1);
      expect(await serverTexts(page, ownPage.title)).toEqual([text]);
    });
  }

  for (const [when, pause] of [
    ["at once", 0],
    ["a second later", 1_000],
  ] as const) {
    test(`with the replica open, ${how} ${when} keeps the text and asks nothing`,
      async ({ page, ownPage }) => {
        // Its first pull behind it, the replica is ready.
        await page.reload({ waitUntil: "networkidle" });
        const dialogs = answerDialogs(page, "leave");
        const text = `typed late ${Date.now()}`;
        await typeLine(page, text);
        await page.waitForTimeout(pause);

        const loaded = page.waitForEvent("domcontentloaded");
        await reload(page);
        await loaded;
        expect(dialogs).toEqual([]);
        await waitForServerText(page, ownPage.title, text);
        expect(await serverTexts(page, ownPage.title)).toEqual([text]);
      });
  }
}

test("a reload keeps text typed while a repair holds the replica, and asks nothing",
  async ({ page, ownPage }) => {
    await page.reload({ waitUntil: "networkidle" });
    await typeLine(page, "a stored line");
    await waitForServerText(page, ownPage.title, "a stored line");
    const release = await holdARepair(page);
    const dialogs = answerDialogs(page, "leave");
    await expect(page.locator("textarea.block-input")).toBeFocused();
    const text = ` typed in the repair ${Date.now()}`;
    await page.keyboard.type(text);
    const loaded = page.waitForEvent("domcontentloaded");
    await RELOADS["the browser's reload"](page);
    await loaded;
    expect(dialogs).toEqual([]);
    release();
    await expect.poll(async () =>
      (await serverTexts(page, ownPage.title)).join("\n")).toContain(text);
  });
