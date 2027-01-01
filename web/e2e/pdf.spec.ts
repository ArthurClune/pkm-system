// The embedded PDF viewer end-to-end: upload a real 3-page PDF, link it in a
// block, and drive the react-pdf viewer -- pages rasterize to canvases, the
// indicator follows scroll, and the fullscreen overlay opens/closes.
import { readFileSync } from "node:fs";
import { type Locator, type Page } from "@playwright/test";
import { fill } from "./footOfPage";
import { leaveApp } from "./leaveApp";
import { expect, test } from "./ownPage";

const samplePdf = readFileSync(
  new URL("../../test-data/assets/sample.pdf", import.meta.url),
);

async function login(page: Page) {
  await page.goto("/login");
  await page.fill("#pw", "e2e-pw");
  await page.click("text=log in");
  await page.waitForURL("**/");
  await expect(page.locator(".ws-banner")).toHaveCount(0);
}

const input = (page: Page) => page.locator("textarea.block-input");

test("uploaded multi-page PDF renders, scrolls, and expands", async ({ page, ownPage }) => {
  void ownPage;

  // page.request shares the logged-in cookie jar
  const res = await page.request.post("/api/assets", {
    multipart: {
      file: { name: "sample.pdf", mimeType: "application/pdf", buffer: samplePdf },
    },
  });
  expect(res.ok()).toBe(true);
  const { url } = await res.json() as { url: string };

  await page.getByText("Click to start writing…").click();
  await input(page).fill(`[three-page.pdf](${url})`);
  await input(page).press("Escape");

  // viewer chunk loads, document parses, page 1 rasterizes
  const frame = page.locator(".pdf-frame");
  await expect(frame).toBeVisible();
  await expect(page.locator(".pdf-page-slot canvas").first()).toBeVisible();
  await expect(page.locator(".pdf-page-indicator")).toHaveText("Page 1 of 3");

  // scrolling the frame mounts/rasterizes the rest and moves the indicator
  await frame.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(page.locator(".pdf-page-slot canvas")).toHaveCount(3);
  await expect(page.locator(".pdf-page-indicator")).toHaveText("Page 3 of 3");

  // expand to the fullscreen overlay; Escape collapses it
  await page.getByRole("button", { name: "Expand", exact: true }).click();
  const overlay = page.locator(".pdf-overlay");
  await expect(overlay).toBeVisible();
  await expect(overlay.locator("canvas").first()).toBeVisible();

  // modal a11y: the dialog is aria-modal, focus moves to Close,
  // the page behind can't scroll, and Tab is trapped inside the overlay --
  // Close to the scroll frame (an explicit tab stop, so keyboard users can
  // scroll the PDF), then wrapping from the frame back to the Download link.
  await expect(overlay).toHaveAttribute("aria-modal", "true");
  await expect(overlay.getByRole("button", { name: "Close" })).toBeFocused();
  await expect(page.locator("body")).toHaveCSS("overflow", "hidden");
  await page.keyboard.press("Tab");
  await expect(overlay.locator(".pdf-frame")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(overlay.getByRole("link", { name: "Download" })).toBeFocused();

  // clicking overlay content (not Close) must not collapse the overlay or
  // re-enter block-edit mode -- the whole viewer, including the portalled
  // overlay, is an interactive island.
  await overlay.locator(".pdf-overlay-bar").click();
  await expect(overlay).toBeVisible();
  // the overlay mounts a fresh PdfPages with its own scroll position, so it
  // starts back at page 1 regardless of where the inline frame was scrolled;
  // scope to the overlay's own indicator since the inline footer's indicator
  // is still present (and unaffected) while the overlay is open.
  await expect(overlay.locator(".pdf-page-indicator")).toHaveText("Page 1 of 3");

  await page.keyboard.press("Escape");
  await expect(overlay).toHaveCount(0);
  // closing hands focus back to Expand and unlocks body scrolling (the
  // inline overflow style is removed, not just overridden)
  await expect(page.getByRole("button", { name: "Expand", exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.body.style.overflow)).toBe("");
});

// A page wider than the window moves sideways when a field in a fixed panel
// takes the focus on an iPad.
test("a long file name wraps and never widens the page", async ({ page, ownPage }) => {
  const name = `${"Quarterly_Report_Draft01".repeat(8)}.pdf`;
  const upload = async (buffer: Buffer) => {
    const res = await page.request.post("/api/assets", {
      multipart: { file: { name: "long.pdf", mimeType: "application/pdf", buffer } },
    });
    expect(res.ok()).toBe(true);
    return (await res.json() as { url: string }).url;
  };
  const stem = `pdfname${Date.now()}`;
  await fill(page, ownPage.title, stem, [
    `[${name}](${await upload(samplePdf)})`,
    `[${name}](${await upload(Buffer.from("not a pdf"))})`,
  ]);
  const overflow = () => page.evaluate(() => {
    const { scrollWidth, clientWidth } = document.scrollingElement!;
    return scrollWidth - clientWidth;
  });

  // one viewer, and one plain link for the file that is no PDF
  await expect(page.locator(".pdf-footer")).toBeVisible();
  await expect(page.locator(".pdf-error-note")).toBeVisible();
  expect(await overflow()).toBe(0);
  // the name wraps, and the words beside it stay on one line
  const lines = (at: Locator) => at.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
  });
  const viewer = page.locator(".pdf-footer");
  expect(await lines(viewer.locator(".pdf-download"))).toBeGreaterThan(1);
  expect(await lines(viewer.locator(".pdf-page-indicator"))).toBe(1);

  await page.getByRole("button", { name: "Expand", exact: true }).click();
  const overlay = page.getByRole("dialog");
  await expect(overlay.getByRole("button", { name: "Close" }))
    .toBeInViewport({ ratio: 1 });
  expect(await lines(overlay.getByRole("link", { name: "Download" }))).toBe(1);
});

test.afterEach(async ({ page }) => {
  await leaveApp(page.context());
  // created through search by the macro test below; a 404 here is fine
  await page.request.delete("/api/page/PDF%20Macro");
});

test("Roam-style {{[[pdf]]: …}} macro renders the viewer", async ({ page }) => {
  await login(page);

  const res = await page.request.post("/api/assets", {
    multipart: {
      file: { name: "sample.pdf", mimeType: "application/pdf", buffer: samplePdf },
    },
  });
  expect(res.ok()).toBe(true);
  const { url } = await res.json() as { url: string };

  await page.getByLabel("Search").fill("PDF Macro");
  await page.locator(".search-result", { hasText: 'Create page "PDF Macro"' }).click();
  await expect(page.locator("h1.page-title")).toHaveText("PDF Macro");
  await page.getByText("Click to start writing…").click();
  await input(page).fill(`{{[[pdf]]: ${url}}}`);
  await input(page).press("Escape");

  await expect(page.locator(".pdf-frame")).toBeVisible();
  await expect(page.locator(".pdf-page-slot canvas").first()).toBeVisible();
  // the macro carries no link text: the label is the decoded filename
  await expect(page.locator(".pdf-download")).toHaveText("sample.pdf");
});
