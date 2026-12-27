// The banner stack is in the page's flow above what is read, and "Offline"
// shows there until the socket is up. A reload, and back or forward, must put
// the text where it was whether or not a banner shows meanwhile.
import type { Locator, Page } from "@playwright/test";
import { fill } from "./footOfPage";
import { expect, test } from "./ownPage";

const banner = (page: Page) => page.locator(".ws-banner");

/** The socket opens once told to, from the next load on. */
async function holdSocket(page: Page) {
  let open = () => {};
  let held = Promise.resolve();
  await page.routeWebSocket(/\/api\/ws/, async (ws) => {
    await held;
    ws.connectToServer();
  });
  return {
    hold: () => { held = new Promise((r) => { open = r; }); },
    release: () => { open(); },
  };
}

const topOf = (line: Locator) =>
  line.evaluate((el) => el.getBoundingClientRect().top);

/** The recorded offset is read off a scroll event, a frame later. */
const frames = (page: Page) => page.evaluate(() => new Promise((done) => {
  requestAnimationFrame(() => requestAnimationFrame(done));
}));

async function expectAt(line: Locator, top: number) {
  await expect.poll(async () => Math.abs(await topOf(line) - top))
    .toBeLessThanOrEqual(1);
}

/** Reloads with the socket held: `line` is where it was under the banner, and
 * once that has gone. */
async function reloadAt(page: Page, line: Locator,
                        socket: Awaited<ReturnType<typeof holdSocket>>) {
  const top = await topOf(line);
  socket.hold();
  await page.reload();
  await expect(banner(page)).toBeVisible();
  await expectAt(line, top);
  socket.release();
  await expect(banner(page)).toHaveCount(0);
  await frames(page);
  await expectAt(line, top);
}

test("reloads of /help while the banner shows", async ({ page, ownPage: _ }) => {
  const socket = await holdSocket(page);
  await page.goto("/help");
  await expect(banner(page)).toHaveCount(0);
  const todos = page.getByRole("heading", { level: 2, name: "Todos" });
  await todos.evaluate((el) => el.scrollIntoView());
  await frames(page);
  for (let i = 0; i < 3; i++) await reloadAt(page, todos, socket);
});

test("a page: a reload, back, and the top", async ({ page, ownPage, scratch }) => {
  const stem = `sub${Date.now().toString(36)}`;
  await fill(page, ownPage.title, stem,
             Array.from({ length: 80 }, (_, i) => `${stem} line ${i}`));
  const other = await scratch.open("other ");
  const socket = await holdSocket(page);
  const path = `/page/${encodeURIComponent(ownPage.title)}`;
  await page.goto(path);
  await expect(banner(page)).toHaveCount(0);
  const line = page.getByText(`${stem} line 50`, { exact: true });
  await line.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await frames(page);
  await reloadAt(page, line, socket);

  // Left with no banner, and come back to under one.
  const top = await topOf(line);
  await page.goto(`/page/${encodeURIComponent(other)}`);
  await expect(page.locator("h1.page-title")).toHaveText(other);
  socket.hold();
  await page.goBack();
  await expect(banner(page)).toBeVisible();
  await expectAt(line, top);
  socket.release();
  await expect(banner(page)).toHaveCount(0);
  await expectAt(line, top);

  // At the top, the banner is not scrolled past. A wheel, because the page
  // holds the offset it restored until the reader takes over.
  await page.mouse.move(600, 400);
  await page.mouse.wheel(0, -9999);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await frames(page);
  socket.hold();
  await page.reload();
  await expect(page.getByText(`${stem} line 0`, { exact: true }))
    .toBeVisible();
  await expect(banner(page)).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  socket.release();
  await expect(banner(page)).toHaveCount(0);
});
