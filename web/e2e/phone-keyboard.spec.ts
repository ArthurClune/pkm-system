// While a phone's keyboard is up the page has room under it, and the line being
// typed is kept above the bar. Neither may move the page at the wrong moment:
// between a press and its click, or once the reader has scrolled away.
import type { Page } from "@playwright/test";
import { expectLineAboveBar, fill, input, KEYBOARD, openKeyboard, PHONE,
         scrollBy, scrollY, sendOps, writeToTheFoot } from "./footOfPage";
import { expect, test } from "./ownPage";

test.use({ ...PHONE, hasTouch: true });

const room = (page: Page) => page.evaluate(() =>
  document.documentElement.style.getPropertyValue("--keyboard-room"));

async function middleOf(page: Page, line: string) {
  const row = page.locator(".block-text")
    .filter({ hasText: new RegExp(`^${line}$`) });
  const { x, y, height } = (await row.boundingBox())!;
  return [x + 20, y + height / 2] as const;
}

test.describe("another block near the page's end", () => {
  test.beforeEach(async ({ page, ownPage: _ }) => {
    await writeToTheFoot(page, 300);
    await openKeyboard(page);
    await page.keyboard.type("last");
    await expectLineAboveBar(page);
  });

  test("opens on a tap, and the room goes with the last editor",
    async ({ page }) => {
      const at = await scrollY(page);
      await page.touchscreen.tap(...await middleOf(page, "line 41"));
      await expect(input(page)).toHaveValue("line 41");
      expect(await scrollY(page)).toBe(at);
      expect(await room(page)).not.toBe("");
      await input(page).blur();
      await expect.poll(() => room(page)).toBe("");
    });

  test("opens on a slow press", async ({ page }) => {
    const at = await scrollY(page);
    await page.mouse.move(...await middleOf(page, "line 41"));
    await page.mouse.down();
    await expect(input(page)).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(await scrollY(page)).toBe(at);
    await page.mouse.up();
    await expect(input(page)).toHaveValue("line 41");
    expect(await scrollY(page)).toBe(at);
  });

  test("a press beside the blocks ends the editing and the room",
    async ({ page }) => {
      const [, y] = await middleOf(page, "line 41");
      await page.mouse.move(2, y);
      await page.mouse.down();
      await expect(input(page)).toHaveCount(0);
      expect(await room(page)).not.toBe("");
      await page.mouse.up();
      await expect.poll(() => room(page)).toBe("");
    });

  test("the room goes when the page is left", async ({ page }) => {
    await page.evaluate(() => window.history.back());
    await expect(input(page)).toHaveCount(0);
    await expect.poll(() => room(page)).toBe("");
  });
});

test("the last line in a sidebar, and the room as editing moves there",
  async ({ page, scratch, ownPage }) => {
    const stem = `ks${Date.now()}`;
    await fill(page, ownPage.title, stem,
               Array.from({ length: 60 }, (_, i) => `line ${i}`));
    const host = await scratch.open("Host ");
    await fill(page, host, `${stem}h`, [`go to [[${ownPage.title}]]`, "here"]);
    await page.locator(".main-pane .block-text")
      .getByRole("link", { name: ownPage.title })
      .click({ modifiers: ["Shift"] });
    const last = page.locator(".sidebar .block-text", { hasText: /^line 59$/ });
    await expect(last).toBeAttached();
    // With no press, so that one editor mounts before the other has gone.
    await page.locator(".main-pane .block-text", { hasText: "here" })
      .evaluate((el: HTMLElement) => el.click());
    await expect(input(page)).toHaveValue("here");
    await last.evaluate((el: HTMLElement) => el.click());
    await expect(input(page)).toHaveValue("line 59");
    await expect(page.locator(".keyboard-bar")).toHaveCount(1);
    await page.waitForTimeout(100);
    expect(await room(page)).not.toBe("");
    await openKeyboard(page);
    await page.keyboard.type("x");
    await expectLineAboveBar(page);
  });

test.describe("a reader who has scrolled away from the line", () => {
  const AWAY = 100;
  let stem: string;

  test.beforeEach(async ({ page, ownPage }) => {
    stem = `ka${Date.now()}`;
    await fill(page, ownPage.title, stem,
               Array.from({ length: 60 }, (_, i) => `line ${i}`));
    await page.locator(".block-text", { hasText: /^line 58$/ }).click();
    await openKeyboard(page);
    await expectLineAboveBar(page);
    await page.evaluate((y) => window.scrollTo(0, y), AWAY);
  });

  test("stays there on a resize", async ({ page }) => {
    for (const by of [45, 0, -45]) {
      await openKeyboard(page, KEYBOARD + by);
      await page.waitForTimeout(100);
      expect(await scrollY(page)).toBe(AWAY);
    }
  });

  test("stays there when it was while the keyboard came up",
    async ({ page }) => {
      await openKeyboard(page, 0);
      await scrollBy(page, await input(page).evaluate((line) =>
        line.getBoundingClientRect().bottom - 700));
      // In one script, so that nothing queued by the resize runs in between.
      await page.evaluate(({ taken, y }) => {
        const vv = window.visualViewport!;
        Object.defineProperty(vv, "height", {
          configurable: true, get: () => window.innerHeight - taken });
        vv.dispatchEvent(new Event("resize"));
        window.scrollTo(0, y);
      }, { taken: KEYBOARD, y: AWAY });
      await expect(page.locator(".keyboard-bar"))
        .toHaveCSS("bottom", `${KEYBOARD}px`);
      await page.waitForTimeout(100);
      expect(await scrollY(page)).toBe(AWAY);
      await page.keyboard.type("x");
      await expectLineAboveBar(page);
    });

  test("is brought back by a keyboard only where the line was in sight",
    async ({ page }) => {
      await openKeyboard(page, 0);
      await page.evaluate(() => {
        const line = document.querySelector("textarea.block-input")!;
        window.scrollBy(0, line.getBoundingClientRect().bottom - 700);
      });
      // A pan may be told before the resize that came with it.
      await page.evaluate((taken) => {
        const vv = window.visualViewport!;
        Object.defineProperty(vv, "height", {
          configurable: true, get: () => window.innerHeight - taken });
        vv.dispatchEvent(new Event("scroll"));
        vv.dispatchEvent(new Event("resize"));
      }, KEYBOARD);
      await expectLineAboveBar(page);
    });

  test("stays there on an edit from elsewhere, and is back on typing",
    async ({ page }) => {
      await sendOps(page, `${stem}-edit`, [
        { op: "update_text", uid: `${stem}058`, text: "line 58, elsewhere" }]);
      await expect(input(page)).toHaveValue("line 58, elsewhere");
      await page.waitForTimeout(100);
      expect(await scrollY(page)).toBe(AWAY);
      await page.keyboard.type("x");
      await expectLineAboveBar(page);
    });
});

for (const away of [true, false]) {
  test(`a pinch zoom ${away ? "away from" : "with"} the line in sight leaves `
    + "the page where it was", async ({ page, ownPage: _ }) => {
    await writeToTheFoot(page, 300);
    await expectLineAboveBar(page);
    if (away) await page.evaluate(() => window.scrollTo(0, 300));
    const at = await scrollY(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.synthesizePinchGesture",
                   { x: 200, y: 200, scaleFactor: 1.8, relativeSpeed: 400 });
    expect(await page.evaluate(() => window.visualViewport!.scale))
      .toBeGreaterThan(1.5);
    await page.waitForTimeout(200);
    expect(Math.abs(await scrollY(page) - at)).toBeLessThanOrEqual(2);
    if (!away) return;
    await scrollBy(page, -100);
    await page.waitForTimeout(100);
    expect(Math.abs(await scrollY(page) - at + 100)).toBeLessThanOrEqual(2);
  });
}
