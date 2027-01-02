// The block text limits: the editor refuses an edit that would store a text
// the server refuses (past 1,000,000 code points, [[ nested past 32 levels,
// or a ref to a page title it refuses), says why in the page's notice slot,
// keeps the textarea's text and sends nothing. An edit up to the limit is
// saved.
import { type Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { waitForServerText } from "./server-state";
import { rawTitleOf } from "../src/test-mint";
import type { RawTitle } from "../src/api/brands";

const PASSWORD = "e2e-pw";
const NESTING = "Links can't nest more than 32 levels deep.";
const SYNTAX =
  "A page title can't start with >, contain #, [[, ]] or `, or end in [ or ].";
const LENGTH = "A block can't be longer than 1,000,000 characters.";

const nest = (n: number) => "[[a//".repeat(n) + "x" + "]]".repeat(n);

async function login(page: Page) {
  await page.goto("/login");
  await page.fill("#pw", PASSWORD);
  await page.click("text=log in");
  await page.waitForURL("**/");
  await expect(page.locator(".ws-banner")).toHaveCount(0);
}

const created: RawTitle[] = [];
test.afterEach(async ({ page }) => {
  for (const title of created.splice(0)) {
    await page.request.delete(`/api/page/${encodeURIComponent(title)}`);
  }
});

const input = (page: Page) => page.locator("textarea.block-input");

/** A fresh page holding one block, `seed`, focused with the caret at its
 * end. Returns every op text the SPA sends from then on. */
async function openSeeded(page: Page, name: string) {
  await login(page);
  const stamp = Date.now().toString(36);
  const title = rawTitleOf(`${name} ${stamp}`);
  const seed = `seed ${stamp}`;
  created.push(title);
  expect((await page.request.post("/api/pages", { data: { title } })).ok())
    .toBeTruthy();
  expect((await page.request.post("/api/ops", { data: {
    client_id: "e2e-text-limits", batch_id: `e2e-text-limits-${stamp}`,
    ops: [{ op: "create", uid: `tl${stamp}`, page_title: title,
            parent_uid: null, order_idx: 0, text: seed }],
  } })).ok()).toBeTruthy();

  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/ops")) {
      const body = request.postDataJSON() as
        { ops?: { text?: string }[] } | null;
      for (const op of body?.ops ?? []) {
        if (op.text !== undefined) sent.push(op.text);
      }
    }
  });

  await page.goto(`/page/${encodeURIComponent(title)}`);
  await page.getByText(seed, { exact: true }).click();
  await expect(input(page)).toHaveValue(seed);
  await page.keyboard.press("End");
  return { title, seed, sent };
}

test("typing that nests links past 32 is refused with the notice",
     async ({ page }) => {
  const { title, seed, sent } = await openSeeded(page, "Nest Cap");

  await page.keyboard.insertText(nest(33));

  await expect(page.getByRole("status").filter({ hasText: NESTING }))
    .toBeVisible();
  await expect(input(page)).toHaveValue(seed);
  await expect(input(page)).toBeFocused();
  // the caret is back where the refused insertion began
  expect(await input(page).evaluate(
    (el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]))
    .toEqual([seed.length, seed.length]);

  // An accepted edit after the blur queues behind anything the refused one
  // could have sent, so once it is saved `sent` holds every text since.
  await page.keyboard.press("Escape");
  await page.getByText(seed, { exact: true }).click();
  await page.keyboard.press("End");
  await page.keyboard.insertText("!");
  await page.keyboard.press("Escape");
  await waitForServerText(page, title, `${seed}!`);
  expect(sent).toEqual([`${seed}!`]);
});

test("typing links nested 32 deep is saved", async ({ page }) => {
  const { title, seed } = await openSeeded(page, "Nest Limit");

  await page.keyboard.insertText(nest(32));

  await expect(input(page)).toHaveValue(seed + nest(32));
  await page.keyboard.press("Escape");
  await waitForServerText(page, title, seed + nest(32));
  await expect(page.getByRole("status").filter({ hasText: NESTING }))
    .toHaveCount(0);
});

test("a real [ keypress that would nest links past 32 is refused",
     async ({ page }) => {
  // Keys, not insertText: auto-pair edits through keydown, a path an
  // inserted string never takes.
  const { title, seed, sent } = await openSeeded(page, "Nest Keys");
  await page.keyboard.insertText(nest(32));
  await page.keyboard.press("Escape");
  await waitForServerText(page, title, seed + nest(32));

  await page.getByText(seed, { exact: false }).first().click();
  await expect(input(page)).toHaveValue(seed + nest(32));
  await page.keyboard.press("End");
  for (let i = 0; i < 64; i++) await page.keyboard.press("ArrowLeft");
  const inner = seed.length + 5 * 32 + 1; // after the innermost "x"
  expect(await input(page).evaluate(
    (el: HTMLTextAreaElement) => el.selectionStart)).toBe(inner);

  await page.keyboard.press("["); // "[]" inside the run: accepted
  const paired = (seed + nest(32)).slice(0, inner) + "[]"
    + (seed + nest(32)).slice(inner);
  await expect(input(page)).toHaveValue(paired);
  await page.keyboard.press("["); // "[[]]" would be the 33rd run
  await expect(page.getByRole("status").filter({ hasText: NESTING }))
    .toBeVisible();
  await expect(input(page)).toHaveValue(paired);
  await expect(page.getByRole("listbox")).toHaveCount(0);

  await page.keyboard.press("y");
  const typed = paired.slice(0, inner + 1) + "y" + paired.slice(inner + 1);
  await expect(input(page)).toHaveValue(typed);
  // the caret sits inside a run, where the first Escape only closes the
  // completion popup
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(input(page)).toHaveCount(0);
  await waitForServerText(page, title, typed);
  expect(sent.some((t) => t.includes("x[[]]"))).toBe(false);
});

test("a link typed with # is refused when the draft is saved, and kept",
     async ({ page }) => {
  // Real keys: auto-pair turns [[ into [[]], and the title the caret is in
  // is judged only once the draft is saved.
  const { title, seed, sent } = await openSeeded(page, "Title Syntax");
  const notice = page.getByRole("status").filter({ hasText: SYNTAX });

  await page.keyboard.type("[[a#b");
  await expect(input(page)).toHaveValue(`${seed}[[a#b]]`);
  await expect(notice).toHaveCount(0);

  // stepping over the closers leaves the link and arms the save
  await page.keyboard.type("]]");
  await expect(notice).toBeVisible();
  await expect(input(page)).toHaveValue(`${seed}[[a#b]]`);
  await expect(input(page)).toBeFocused();

  // a keystroke keeping the link is refused, and the caret stays at the end
  await page.keyboard.press("!");
  await expect(input(page)).toHaveValue(`${seed}[[a#b]]`);
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Backspace");
  await expect(input(page)).toHaveValue(`${seed}[[ab]]`);

  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(input(page)).toHaveCount(0);
  await waitForServerText(page, title, `${seed}[[ab]]`);
  await expect(notice).toHaveCount(0);
  expect(sent.some((t) => t.includes("#") || t.includes("!"))).toBe(false);
});

test("leaving the page with a refused draft shows its text in the app "
     + "notice, and sends nothing", async ({ page }) => {
  const { seed, sent } = await openSeeded(page, "Title Dropped");

  await page.keyboard.type("[[a#b");
  await page.keyboard.press("Control+Shift+D");
  await page.waitForURL((url) => url.pathname === "/");

  const banner = page.locator(".dropped-draft");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(`${seed}[[a#b]]`);
  await expect(banner).toContainText(SYNTAX);
  expect(sent.some((t) => t.includes("#"))).toBe(false);
  await banner.getByRole("button", { name: "Dismiss" }).click();
  await expect(banner).toHaveCount(0);
});

test("a link whose title holds [ typed with real keys is saved",
     async ({ page }) => {
  const { title, seed } = await openSeeded(page, "Title Bracket");

  await page.keyboard.type("[[Meeting [draft] notes]]");
  await expect(input(page)).toHaveValue(`${seed}[[Meeting [draft] notes]]`);
  await expect(page.getByRole("status")).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(input(page)).toHaveCount(0);
  await waitForServerText(page, title, `${seed}[[Meeting [draft] notes]]`);
});

test("a pasted link to a title with # is refused, nothing is sent",
     async ({ page }) => {
  const { seed, sent } = await openSeeded(page, "Title Paste");

  const intercepted = await input(page).evaluate(
    (el: HTMLTextAreaElement) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", "see [[C#]]");
      return !el.dispatchEvent(new ClipboardEvent("paste", {
        clipboardData: dt, bubbles: true, cancelable: true,
      }));
    });

  expect(intercepted).toBe(true);
  await expect(page.getByRole("status").filter({ hasText: SYNTAX }))
    .toBeVisible();
  await expect(input(page)).toHaveValue(seed);
  expect(sent).toEqual([]);
});

test("a paste past the length cap shows the notice and does not paste",
     async ({ page }) => {
  const { seed, sent } = await openSeeded(page, "Length Cap");

  // Synthetic, so no real clipboard is read; built in the page so a
  // megabyte does not cross the protocol.
  const intercepted = await input(page).evaluate(
    (el: HTMLTextAreaElement, length: number) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", "y".repeat(length));
      return !el.dispatchEvent(new ClipboardEvent("paste", {
        clipboardData: dt, bubbles: true, cancelable: true,
      }));
    }, 1_000_001);

  expect(intercepted).toBe(true);
  await expect(page.getByRole("status").filter({ hasText: LENGTH }))
    .toBeVisible();
  await expect(input(page)).toHaveValue(seed);
  expect(sent).toEqual([]);
});
