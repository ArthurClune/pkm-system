// Writing down a long page keeps the block at the foot of the window, where
// the browser scrolls only far enough for the caret. For specs about what
// opens beside that block, or covers it.
import type { Locator, Page } from "@playwright/test";
import type { RawTitle } from "../src/api/brands";
import { expect } from "./ownPage";

/** The user agent brings the keyboard bar. */
export const PHONE = {
  viewport: { width: 390, height: 844 },
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) "
    + "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 "
    + "Safari/604.1",
};

export const input = (page: Page) => page.locator("textarea.block-input");

/** Gives `title` a block for each of `texts`; the first has the uid
 * `${stem}000`. */
export async function fill(page: Page, title: RawTitle, stem: string,
                           texts: string[]) {
  await sendOps(page, stem, texts.map((text, i) => ({
    op: "create", uid: stem + String(i).padStart(3, "0"), page_title: title,
    parent_uid: null, order_idx: i, text,
  })));
}

/** As another device would. `batch` is unique. */
export async function sendOps(page: Page, batch: string, ops: object[]) {
  const response = await page.request.post("/api/ops", { data: {
    client_id: "e2e-elsewhere", batch_id: batch, ops,
  } });
  expect(response.ok()).toBeTruthy();
}

export const KEYBOARD = 336;

/** What an on-screen keyboard does on iOS: it takes the foot of the visual
 * viewport and leaves the window's own size alone. */
export async function openKeyboard(page: Page, height = KEYBOARD) {
  await page.evaluate((taken) => {
    const vv = window.visualViewport!;
    Object.defineProperty(vv, "height", {
      configurable: true, get: () => window.innerHeight - taken });
    vv.dispatchEvent(new Event("resize"));
  }, height);
}

/** Every pixel of the line the caret is in, at the text's end, is above the
 * bar. */
export async function expectLineAboveBar(page: Page) {
  await expect.poll(async () => {
    const line = (await input(page).boundingBox())!;
    const bar = (await page.locator(".keyboard-bar").boundingBox())!;
    return bar.y - line.y - line.height;
  }).toBeGreaterThanOrEqual(0);
  expect((await input(page).boundingBox())!.y).toBeGreaterThan(0);
}

export const scrollBy = (page: Page, by: number) =>
  page.evaluate((px) => window.scrollBy(0, px), by);

export const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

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
