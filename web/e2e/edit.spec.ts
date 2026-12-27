import { type Page } from "@playwright/test";
import { trackResponses } from "./fixtures";
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";
import { serverJson } from "./wireJson";
import { rawTitleOf, uidOf } from "../src/test-mint";
import type { BlockUid } from "../src/api/brands";
import type { BlockNode, PagePayload } from "../src/api/payloads";

const PASSWORD = "e2e-pw";

async function login(page: Page) {
  await page.goto("/login");
  await page.fill("#pw", PASSWORD);
  await page.click("text=log in");
  await page.waitForURL("**/");
  // wait until the websocket is up (editing unpauses)
  await expect(page.locator(".ws-banner")).toHaveCount(0);
}

const input = (page: Page) => page.locator("textarea.block-input");

// the End key does not move the caret in text fields on macOS — set it
const caretToEnd = (page: Page) =>
  input(page).evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(el.value.length, el.value.length));

test("core editing loop: create, split, indent, persist, link, backlink", async ({ page, ownPage }) => {
  const pageTitle = ownPage.title;

  // a freshly created page is empty -> the start-writing affordance
  await page.getByText("Click to start writing…").click();
  await input(page).fill("first block");
  await input(page).press("Enter"); // split at end -> new empty sibling
  await input(page).fill("second block");
  await input(page).press("Tab");   // indent under "first block"
  // wait for the indent to settle: the textarea remounts under the new
  // parent and a post-paint effect re-focuses it and resets the caret —
  // pressing End before that effect races it (toBeVisible is not enough)
  await expect(page.locator(".block-children textarea.block-input")).toBeFocused();

  // link via [[ autocomplete: pick the New page row
  await caretToEnd(page);
  await input(page).pressSequentially(" ");
  await input(page).press("[");
  await input(page).press("[");
  await input(page).pressSequentially("E2E Target");
  await page.getByRole("option", { name: /New page: E2E Target/ }).click();
  await expect(input(page)).toHaveValue("second block [[E2E Target]]");
  await input(page).press("Escape"); // blur: flushes the draft op

  // wait for the server's own copy of the page to contain the final edit
  // before reloading — a ".ws-banner" check here is vacuous while connected
  // (see server-state.ts) and reload() can race the last batch's delivery
  await waitForServerText(page, pageTitle, "second block [[E2E Target]]");

  // persisted across a full reload, structure intact
  await page.reload();
  const day = page.locator(".block-tree");
  await expect(day.locator(".block-text", { hasText: "first block" })).toBeVisible();
  const child = day.locator(".block-children .block-text", { hasText: "second block" });
  await expect(child).toBeVisible();

  // the link navigates; the daily page shows up as a backlink
  await child.getByRole("link", { name: "E2E Target" }).click();
  await expect(page).toHaveURL(/\/page\/E2E%20Target/);
  await expect(page.locator(".backlinks")).toContainText("Linked references (1)");
  await expect(page.locator(".backlink-text")).toContainText("second block");
});

test("Tab and Shift-Tab move a multi-block selection one level", async ({ page }) => {
  const title = rawTitleOf(`MultiIndent${Date.now()}`);
  await login(page);
  const createRes = await page.request.post("/api/pages", { data: { title } });
  expect(createRes.ok()).toBeTruthy();
  await page.goto(`/page/${encodeURIComponent(title)}`);
  await page.getByText("Click to start writing…").click();

  await input(page).fill("indent parent");
  await input(page).press("Enter");
  await input(page).fill("indent first");
  await input(page).press("Enter");
  await input(page).fill("indent second");

  const topRows = page.locator(".block-tree > .block > .block-row");
  await expect(topRows).toHaveCount(3);
  const parentUid = await topRows.nth(0).getAttribute("data-uid");
  const firstUid = await topRows.nth(1).getAttribute("data-uid");
  const secondUid = await topRows.nth(2).getAttribute("data-uid");
  expect(parentUid).not.toBeNull();
  expect(firstUid).not.toBeNull();
  expect(secondUid).not.toBeNull();

  await input(page).press("Shift+ArrowUp");
  const tree = page.locator(".block-tree");
  await expect(tree).toBeFocused();
  await expect(page.locator(".block-row.selected")).toHaveCount(2);

  await page.keyboard.press("Tab");

  const childRows = page.locator(
    `.block-row[data-uid="${parentUid}"] + .block-children > .block > .block-row`,
  );
  await expect(childRows).toHaveCount(2);
  await expect(childRows.nth(0)).toHaveAttribute("data-uid", firstUid!);
  await expect(childRows.nth(1)).toHaveAttribute("data-uid", secondUid!);
  await expect(tree).toBeFocused();
  await expect(page.locator(".block-row.selected")).toHaveCount(2);

  await page.keyboard.press("Shift+Tab");

  await expect(topRows).toHaveCount(3);
  await expect(topRows.nth(0)).toHaveAttribute("data-uid", parentUid!);
  await expect(topRows.nth(1)).toHaveAttribute("data-uid", firstUid!);
  await expect(topRows.nth(2)).toHaveAttribute("data-uid", secondUid!);
  await expect(tree).toBeFocused();
  await expect(page.locator(".block-row.selected")).toHaveCount(2);
});

test("Shift-Cmd moves a selected run within and across a parent", async ({ page }) => {
  const title = rawTitleOf(`SelectedMove${Date.now()}`);
  await login(page);
  const createRes = await page.request.post("/api/pages", { data: { title } });
  expect(createRes.ok()).toBeTruthy();
  await page.goto(`/page/${encodeURIComponent(title)}`);
  await page.getByText("Click to start writing…").click();

  const rowWithText = (text: string) => page.locator(".block-row", {
    has: page.locator(".block-text", { hasText: text }),
  });

  await input(page).fill("left parent");
  await input(page).press("Enter");
  await input(page).fill("left existing");
  await input(page).press("Tab");
  await expect(page.locator(".block-children textarea.block-input")).toBeFocused();
  await input(page).press("Escape");
  await expect(rowWithText("left existing").locator(".block-text")).toBeVisible();

  await rowWithText("left existing").locator(".block-text").click();
  await caretToEnd(page);
  await input(page).press("Enter");
  await input(page).press("Shift+Tab");
  await expect(input(page)).toBeFocused();
  await input(page).fill("source parent");
  await input(page).press("Enter");
  await input(page).fill("source seed");
  await input(page).press("Tab");
  await expect(page.locator(".block-children textarea.block-input")).toBeFocused();
  await input(page).press("Escape");
  await expect(rowWithText("source seed").locator(".block-text")).toBeVisible();

  await rowWithText("source seed").locator(".block-text").click();
  await caretToEnd(page);
  await input(page).press("Enter");
  await input(page).fill("move first");
  await input(page).press("Enter");
  await input(page).fill("move second");
  await input(page).press("Escape");
  await expect(rowWithText("move second").locator(".block-text")).toBeVisible();

  await rowWithText("move second").locator(".block-text").click();
  await caretToEnd(page);
  await input(page).press("Enter");
  await input(page).press("Shift+Tab");
  await expect(input(page)).toBeFocused();
  await input(page).fill("right parent");
  await input(page).press("Escape");
  const leftUid = await rowWithText("left parent").getAttribute("data-uid");
  const sourceUid = await rowWithText("source parent").getAttribute("data-uid");
  const seedUid = await rowWithText("source seed").getAttribute("data-uid");
  const firstUid = await rowWithText("move first").getAttribute("data-uid");
  const secondUid = await rowWithText("move second").getAttribute("data-uid");
  expect(leftUid).not.toBeNull();
  expect(sourceUid).not.toBeNull();
  expect(seedUid).not.toBeNull();
  expect(firstUid).not.toBeNull();
  expect(secondUid).not.toBeNull();

  await rowWithText("move second").locator(".block-text").click();
  await caretToEnd(page);
  await input(page).press("Shift+ArrowUp");
  const tree = page.locator(".block-tree");
  const selectedRows = page.locator(".block-row.selected");
  await expect(tree).toBeFocused();
  await expect(selectedRows).toHaveCount(2);

  const directChildren = (uid: BlockUid) => page.locator(
    `.block-row[data-uid="${uid}"] + .block-children > .block > .block-row`,
  );

  await page.keyboard.press("Shift+Meta+ArrowUp");

  const sourceChildren = directChildren(uidOf(sourceUid!));
  await expect(sourceChildren).toHaveCount(3);
  await expect(sourceChildren.nth(0)).toHaveAttribute("data-uid", firstUid!);
  await expect(sourceChildren.nth(1)).toHaveAttribute("data-uid", secondUid!);
  await expect(sourceChildren.nth(2)).toHaveAttribute("data-uid", seedUid!);
  await expect(tree).toBeFocused();
  await expect(selectedRows).toHaveCount(2);

  await page.keyboard.press("Shift+Meta+ArrowUp");

  await expect(sourceChildren).toHaveCount(1);
  await expect(sourceChildren.nth(0)).toHaveAttribute("data-uid", seedUid!);
  const leftChildren = directChildren(uidOf(leftUid!));
  await expect(leftChildren).toHaveCount(3);
  await expect(leftChildren.nth(1)).toHaveAttribute("data-uid", firstUid!);
  await expect(leftChildren.nth(2)).toHaveAttribute("data-uid", secondUid!);
  await expect(tree).toBeFocused();
  await expect(selectedRows).toHaveCount(2);
  await expect(selectedRows.nth(0)).toHaveAttribute("data-uid", firstUid!);
  await expect(selectedRows.nth(1)).toHaveAttribute("data-uid", secondUid!);
});

test("Ctrl-Cmd arrows select to block edge, then whole blocks", async ({ page }) => {
  const title = rawTitleOf(`CtrlCmdSelect${Date.now()}`);
  await login(page);
  const createRes = await page.request.post("/api/pages", { data: { title } });
  expect(createRes.ok()).toBeTruthy();
  await page.goto(`/page/${encodeURIComponent(title)}`);
  await page.getByText("Click to start writing…").click();

  await input(page).fill("alpha block");
  await input(page).press("Enter");
  await input(page).fill("beta block");
  await input(page).press("Enter");
  await input(page).fill("gamma block");

  const topRows = page.locator(".block-tree > .block > .block-row");
  await expect(topRows).toHaveCount(3);
  const betaUid = await topRows.nth(1).getAttribute("data-uid");
  expect(betaUid).not.toBeNull();

  // focus "beta block" with the caret mid-text
  await topRows.nth(1).locator(".block-text").click();
  await expect(input(page)).toHaveValue("beta block");
  await input(page).evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(6, 6));

  // Ctrl+Cmd+Left selects to the block start and stops there
  await input(page).press("Control+Meta+ArrowLeft");
  await expect
    .poll(() => input(page).evaluate((el: HTMLTextAreaElement) =>
      [el.selectionStart, el.selectionEnd]))
    .toEqual([0, 6]);
  await input(page).press("Control+Meta+ArrowLeft");
  await expect
    .poll(() => input(page).evaluate((el: HTMLTextAreaElement) =>
      [el.selectionStart, el.selectionEnd]))
    .toEqual([0, 6]);

  // first Ctrl+Cmd+Up: exactly the current block becomes a block selection
  await input(page).press("Control+Meta+ArrowUp");
  const selectedRows = page.locator(".block-row.selected");
  await expect(selectedRows).toHaveCount(1);
  await expect(selectedRows.first()).toHaveAttribute("data-uid", betaUid!);
  await expect(page.locator(".block-tree")).toBeFocused();

  // further presses extend block-by-block: up adds alpha, down shrinks back
  await page.keyboard.press("Control+Meta+ArrowUp");
  await expect(selectedRows).toHaveCount(2);
  await page.keyboard.press("Control+Meta+ArrowDown");
  await expect(selectedRows).toHaveCount(1);
  await page.keyboard.press("Control+Meta+ArrowDown");
  await expect(selectedRows).toHaveCount(2);
});

test.describe("Shift selection in a multi-line block", () => {
  // "line one\nline two\nline three": logical lines start at 0, 9, 18 and
  // end at 8, 17, 28
  const MULTI = "line one\nline two\nline three";
  let title = "";

  test.afterEach(async ({ page }) => {
    await page.goto("about:blank"); // a late write to a deleted page would land on today's journal
    if (title) await page.request.delete(`/api/page/${encodeURIComponent(title)}`);
  });

  const selection = (page: Page) =>
    input(page).evaluate((el: HTMLTextAreaElement) =>
      [el.selectionStart, el.selectionEnd]);
  const select = (page: Page, start: number, end: number) =>
    input(page).evaluate((el: HTMLTextAreaElement, [s, e]) =>
      el.setSelectionRange(s, e), [start, end]);

  /** "above", the multi-line block, "below"; leaves the middle one focused. */
  async function setup(page: Page) {
    title = `ShiftSelect${Date.now()}`;
    await login(page);
    const createRes = await page.request.post("/api/pages", { data: { title } });
    expect(createRes.ok()).toBeTruthy();
    await page.goto(`/page/${encodeURIComponent(title)}`);
    await page.getByText("Click to start writing…").click();
    await input(page).fill("above");
    await input(page).press("Enter");
    await input(page).fill(MULTI);
    await input(page).press("Enter");
    await input(page).fill("below");
    const rows = page.locator(".block-tree > .block > .block-row");
    await expect(rows).toHaveCount(3);
    await rows.nth(1).locator(".block-text").click();
    await expect(input(page)).toHaveValue(MULTI);
    return rows;
  }

  test("Shift-Cmd-Left/Right extend line by line over logical lines", async ({ page }) => {
    await setup(page);

    // native selection stops at the line start and dead-ends on the second
    // press; each press here adds one more logical line, then stops at 0
    await select(page, 23, 23);
    for (const start of [18, 9, 0, 0]) {
      await input(page).press("Shift+Meta+ArrowLeft");
      await expect.poll(() => selection(page)).toEqual([start, 23]);
    }

    await select(page, 3, 3);
    for (const end of [8, 17, 28, 28]) {
      await input(page).press("Shift+Meta+ArrowRight");
      await expect.poll(() => selection(page)).toEqual([3, end]);
    }

    // a soft-wrapped line is one logical line: select to its real start,
    // not the display line's
    const long = "word ".repeat(120).trim();
    await input(page).fill(long);
    await select(page, long.length, long.length);
    await input(page).press("Shift+Meta+ArrowLeft");
    await expect.poll(() => selection(page)).toEqual([0, long.length]);
    await expect(input(page)).toBeFocused();
  });

  test("Shift-Up/Down with text selected escalate to a block selection at the edge", async ({ page }) => {
    const rows = await setup(page);
    const selectedRows = page.locator(".block-row.selected");

    // Shift-Left/Right at the block edges stay in the block (checked after
    // each press: a jump up then back down would otherwise cancel out)
    await select(page, 0, 0);
    await input(page).press("Shift+ArrowLeft");
    await expect(input(page)).toHaveValue(MULTI);
    await select(page, MULTI.length, MULTI.length);
    await input(page).press("Shift+ArrowRight");
    await expect(input(page)).toHaveValue(MULTI);
    await expect(input(page)).toBeFocused();

    // away from the top line, Shift-Up extends the text selection natively
    await select(page, 20, 24);
    await input(page).press("Shift+ArrowUp");
    await expect(selectedRows).toHaveCount(0);
    await expect(input(page)).toBeFocused();
    const [start, end] = await selection(page);
    expect(start).toBeLessThan(20);
    expect(end).toBe(24);

    // on the last line, Shift-Down takes the block and the one below
    await select(page, 20, 24);
    await input(page).press("Shift+ArrowDown");
    await expect(selectedRows).toHaveCount(2);
    await expect(selectedRows.last()).toHaveAttribute("data-uid",
      (await rows.nth(2).getAttribute("data-uid"))!);
    await expect(page.locator(".block-tree")).toBeFocused();

    // on the first line, Shift-Up takes the block and the one above
    await page.keyboard.press("Escape");
    await expect(selectedRows).toHaveCount(0);
    await rows.nth(1).locator(".block-text").click();
    await select(page, 2, 6);
    await input(page).press("Shift+ArrowUp");
    await expect(selectedRows).toHaveCount(2);
    await expect(selectedRows.first()).toHaveAttribute("data-uid",
      (await rows.nth(0).getAttribute("data-uid"))!);
    await expect(page.locator(".block-tree")).toBeFocused();
  });
});

test("deleting a selection keeps an unselected row below, under the row above", async ({ page, ownPage }) => {
  await page.getByText("Click to start writing…").click();
  // 1 / 2 > 3 > 4 > (5, 6)
  await input(page).fill("1");
  for (const [text, indent] of [["2", false], ["3", true], ["4", true], ["5", true], ["6", false]] as const) {
    await input(page).press("Enter");
    if (indent) await input(page).press("Tab");
    await input(page).fill(text);
  }
  await input(page).press("Escape");
  await waitForServerText(page, ownPage.title, "6");

  await page.locator(".block-text", { hasText: /^5$/ }).click();
  await input(page).press("Shift+ArrowUp");
  await page.keyboard.press("Shift+ArrowUp");
  await expect(page.locator(".block-row.selected")).toHaveCount(3);
  await page.keyboard.press("Delete");

  const shape = (nodes: BlockNode[]): unknown[] =>
    nodes.map((n) => [n.text, shape(n.children)]);
  await expect.poll(async () => {
    const res = await page.request.get(`/api/page/${encodeURIComponent(ownPage.title)}`);
    return shape((await serverJson<PagePayload>(res)).blocks);
  }).toEqual([["1", []], ["2", [["6", []]]]]);
});

test("can click back into a line after emptying it", async ({ page, ownPage }) => {
  void ownPage;
  await page.getByText("Click to start writing…").click();
  await input(page).fill("mc07-marker");
  await input(page).press("Escape"); // blur: renders as unfocused, non-empty

  const row = page.locator(".block-row", { has: page.locator(".block-text", { hasText: "mc07-marker" }) });
  const uid = await row.getAttribute("data-uid");
  const stableRow = page.locator(`.block-row[data-uid="${uid}"]`);

  // empty out the marker block, then blur it
  await row.locator(".block-text").click();
  await input(page).selectText();
  await page.keyboard.press("Backspace");
  await expect(input(page)).toHaveValue("");
  await input(page).press("Escape"); // blur: renders as unfocused, now-empty

  // clicking anywhere on that now-empty line's row must re-enter edit mode,
  // the same as it would for a line that was never written to
  await stableRow.click();
  await expect(input(page)).toBeFocused();
});

test("pausing mid [[ autocomplete does not create the partial page", async ({ page }) => {
  // unique titles: the e2e DB is shared across specs and retries
  const stamp = Date.now();
  const scratch = rawTitleOf(`RefHold${stamp}`);
  const partial = `Xlah${stamp} Wo`;
  const full = `Xlah${stamp} Work`;
  await login(page);
  const createRes = await page.request.post("/api/pages", { data: { title: scratch } });
  expect(createRes.ok()).toBeTruthy();
  await page.goto(`/page/${encodeURIComponent(scratch)}`);
  await page.getByText("Click to start writing…").click();

  await input(page).pressSequentially("see ");
  await input(page).press("[");
  await input(page).press("[");
  await input(page).pressSequentially(`Xlah${stamp} Wo`);
  // pause well past the 500ms draft debounce with the ref still half-typed;
  // the held draft must not autosave (autosaving would create the page)
  await page.waitForTimeout(900);
  const midType = await page.request.get(`/api/page/${encodeURIComponent(partial)}`);
  expect(midType.status()).toBe(404);

  // finishing the ref creates only the completed title
  await input(page).pressSequentially("rk");
  await page.getByRole("option", { name: `New page: ${full}` }).click();
  await input(page).press("Escape"); // blur: flushes the draft op
  await waitForServerText(page, scratch, `see [[${full}]]`);
  expect((await page.request.get(`/api/page/${encodeURIComponent(partial)}`)).status())
    .toBe(404);
  expect((await page.request.get(`/api/page/${encodeURIComponent(full)}`)).ok())
    .toBeTruthy();
});

test("edits broadcast live to a second client", async ({ page, ownPage, browser, badResponses }) => {
  const ctxB = await browser.newContext();
  trackResponses(ctxB, badResponses);
  const b = await ctxB.newPage();
  await login(b);
  await b.goto(`/page/${encodeURIComponent(ownPage.title)}`);

  await page.getByText("Click to start writing…").click();
  await input(page).fill("sync-check-42");
  await input(page).press("Escape"); // flush

  // b sees it without reloading (websocket patch)
  await expect(b.locator(".block-tree"))
    .toContainText("sync-check-42", { timeout: 10_000 });

  await ctxB.close();
});

test("Cmd-B bolds the selection and renders <strong>", async ({ page }) => {
  // unique page: the e2e DB is shared across specs/retries, and today's
  // journal must stay untouched (other specs assume its state)
  const title = rawTitleOf(`BoldKey${Date.now()}`);
  await login(page);
  const createRes = await page.request.post("/api/pages", { data: { title } });
  expect(createRes.ok()).toBeTruthy();
  await page.goto(`/page/${encodeURIComponent(title)}`);
  await page.getByText("Click to start writing…").click();

  await input(page).fill("make bold now");
  // select "bold" (5..9) and toggle
  await input(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(5, 9));
  await input(page).press("Meta+b");
  await expect(input(page)).toHaveValue("make **bold** now");
  // toggle straight back off (selection stays on the inner text), then on again
  await input(page).press("Meta+b");
  await expect(input(page)).toHaveValue("make bold now");
  await input(page).press("Meta+b");
  await input(page).press("Escape"); // blur: flushes the draft op

  await waitForServerText(page, title, "make **bold** now");
  await expect(page.locator(".block-text strong", { hasText: "bold" })).toBeVisible();
});
