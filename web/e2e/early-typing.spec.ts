// Text typed before the replica has opened is only in the tab, so a reload
// asks first. Once the replica keeps up, a reload asks nothing, and text
// typed just before one is saved. The wasm is held to keep the replica from
// opening, as a slow connection does.
import type { Page } from "@playwright/test";
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";

// Its precache would answer for the held wasm.
test.use({ serviceWorkers: "block" });

const RELOADS = {
  // What the browser's own button does. Not page.reload(), which waits for
  // a load that a dismissed dialog prevents.
  "the browser's reload": async (page: Page) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.reload");
  },
  "a reload the app makes": (page: Page) =>
    page.evaluate(() => { setTimeout(() => location.reload(), 0); }),
} as const;

/** Reloads the page with the wasm held; the return value lets it go. */
async function reloadHoldingWasm(page: Page): Promise<() => void> {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let asked = 0;
  await page.route("**/*.wasm", async (route) => {
    asked += 1;
    await held;
    // The page that asked may have gone.
    await route.continue().catch(() => undefined);
  });
  await page.reload();
  await expect.poll(() => asked).toBeGreaterThan(0);
  return release;
}

/** Answers every dialog, and records its kind. */
function answerDialogs(page: Page, answer: "stay" | "leave"): string[] {
  const seen: string[] = [];
  page.on("dialog", (dialog) => {
    seen.push(dialog.type());
    void (answer === "stay" ? dialog.dismiss() : dialog.accept());
  });
  return seen;
}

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

async function typeLine(page: Page, text: string) {
  await page.getByText("Click to start writing…").click();
  await page.keyboard.type(text);
}

for (const [how, reload] of Object.entries(RELOADS)) {
  for (const [stretch, pause] of [
    ["still being typed", 0],
    ["waiting for the replica", 800],
  ] as const) {
    test(`${how} asks about text ${stretch}`, async ({ page, ownPage }) => {
      const release = await reloadHoldingWasm(page);
      const dialogs = answerDialogs(page, "stay");
      const text = `typed early ${Date.now()}`;
      await typeLine(page, text);
      await page.waitForTimeout(pause);

      await reload(page);
      await expect.poll(() => dialogs).toEqual(["beforeunload"]);
      await expect(page.locator("textarea.block-input")).toHaveValue(text);

      release();
      await waitForServerText(page, ownPage.title, text);
      await reload(page);
      await expect(page.locator(".block-text", { hasText: text })).toBeVisible();
      expect(dialogs).toEqual(["beforeunload"]);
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
        // The new block is itself a write. No person types a line and
        // reloads before it is stored; the next test does.
        await page.getByText("Click to start writing…").click();
        await page.waitForTimeout(300);
        await page.keyboard.type(text);
        await page.waitForTimeout(pause);

        const loaded = page.waitForEvent("domcontentloaded");
        await reload(page);
        await loaded;
        expect(dialogs).toEqual([]);
        await waitForServerText(page, ownPage.title, text);
      });
  }

  test(`${how} never loses text unasked, however soon it comes`,
    async ({ page, ownPage }) => {
      await page.reload({ waitUntil: "networkidle" });
      const dialogs = answerDialogs(page, "stay");
      const text = `typed at once ${Date.now()}`;
      await typeLine(page, text);
      // With no dialog the new page delivers it; with one, this page does.
      await reload(page);
      await waitForServerText(page, ownPage.title, text);
      expect(dialogs.length).toBeLessThanOrEqual(1);
    });
}

test("a reload asks about text typed while a repair holds the replica",
  async ({ page, ownPage }) => {
    await page.reload({ waitUntil: "networkidle" });
    await typeLine(page, "a stored line");
    await waitForServerText(page, ownPage.title, "a stored line");
    const release = await holdARepair(page);
    const dialogs = answerDialogs(page, "stay");
    await expect(page.locator("textarea.block-input")).toBeFocused();
    const text = ` typed in the repair ${Date.now()}`;
    await page.keyboard.type(text);
    await RELOADS["the browser's reload"](page);
    await expect.poll(() => dialogs).toEqual(["beforeunload"]);
    await expect(page.locator("textarea.block-input")).toHaveValue(new RegExp(text));
    release();
    await expect.poll(async () => (await page.request.get(
      `/api/page/${encodeURIComponent(ownPage.title)}`)).text()).toContain(text);
  });
