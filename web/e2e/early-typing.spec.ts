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
