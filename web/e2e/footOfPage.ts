// Writing down a long page keeps the block at the foot of the window, where
// the browser scrolls only far enough for the caret. For specs about what
// opens beside that block, or covers it.
import type { Locator, Page } from "@playwright/test";
import { expect } from "./ownPage";

/** The user agent brings the keyboard bar. */
export const PHONE = {
  viewport: { width: 390, height: 844 },
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) "
    + "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 "
    + "Safari/604.1",
};

export const input = (page: Page) => page.locator("textarea.block-input");

/** Fills the empty page until less than `room` is left under the block. */
export async function writeToTheFoot(page: Page, room: number) {
  await page.getByText("Click to start writing…").click();
  for (let i = 0; i < 45; i++) {
    await page.keyboard.type(`line ${i}`);
    await page.keyboard.press("Enter");
  }
  const { bottom, height } = await input(page).evaluate((el) => ({
    bottom: el.getBoundingClientRect().bottom, height: window.innerHeight,
  }));
  expect(bottom).toBeGreaterThan(height - room);
}

/** Read without scrolling, which a Playwright click would do. A phone's
 * keyboard bar covers the foot of the window. */
export async function expectOnScreen(target: Locator) {
  const { box, seen } = await target.evaluate((el) => {
    const { top, bottom, left, right } = el.getBoundingClientRect();
    const bar = document.querySelector(".keyboard-bar");
    return {
      box: { top, bottom, left, right },
      seen: { foot: bar?.getBoundingClientRect().top ?? window.innerHeight,
              width: document.documentElement.clientWidth },
    };
  });
  const why = `${String(target)} at ${JSON.stringify(box)} is on screen`;
  expect(box.top, why).toBeGreaterThanOrEqual(0);
  expect(box.left, why).toBeGreaterThanOrEqual(0);
  expect(box.bottom, why).toBeLessThanOrEqual(seen.foot);
  expect(box.right, why).toBeLessThanOrEqual(seen.width);
}

/** The line being edited is on screen, focused and not under `popup`. */
export async function expectLineClear(page: Page, popup: Locator) {
  await expect(input(page)).toBeFocused();
  const line = (await input(page).boundingBox())!;
  // Its middle: the browser scrolls to the caret, which is a little shorter
  // than the line, and can leave the line's last pixels below the window.
  const middle = line.y + line.height / 2;
  expect(middle).toBeGreaterThan(0);
  expect(middle).toBeLessThan(page.viewportSize()!.height);
  const box = (await popup.boundingBox())!;
  expect(box.y + box.height <= line.y + 1 || box.y >= line.y + line.height - 1)
    .toBe(true);
}
