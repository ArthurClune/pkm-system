import { type Locator, type Page } from "@playwright/test";
import type { BlockUid, RawTitle } from "../src/api/brands";
import type { PagePayload } from "../src/api/payloads";
import type { components } from "../src/api/types";
import { rawTitleOf, uidOf } from "../src/test-mint";
import { askAssistant } from "./askAssistant";
import { expect, test } from "./fixtures";
import { KEYBOARD, openKeyboard } from "./footOfPage";
import { waitForServerText } from "./server-state";
import { serverJson } from "./wireJson";

const PASSWORD = "e2e-pw";

async function login(page: Page) {
  await page.goto("/login");
  await page.fill("#pw", PASSWORD);
  await page.click("text=log in");
  await page.waitForURL("**/");
  // wait until the websocket is up (editing unpauses)
  await expect(page.locator(".ws-banner")).toHaveCount(0);
}

const askInput = (panel: Locator) => panel.getByPlaceholder(/ask about your notes/i);

const confirmCard = (panel: Locator) => panel.locator(".assistant-confirm-card");

// the fake engine's save_note card: one write to page `title`, text "Demo"
const DEMO = rawTitleOf("Demo");
async function expectDemoCard(panel: Locator, title: RawTitle) {
  const card = confirmCard(panel);
  await expect(card.locator(".assistant-confirm-action")).toHaveText("save note");
  await expect(card.locator(".assistant-confirm-target").first())
    .toHaveText(`page: ${JSON.stringify(title)}`);
  await expect(card.locator(".assistant-confirm-content"))
    .toHaveText('text: "Demo"');
}

async function openPanel(page: Page): Promise<Locator> {
  await login(page);
  await page.keyboard.press("Control+j");
  const panel = page.getByRole("region", { name: "Assistant" });
  await expect(panel).toBeVisible();
  return panel;
}

// pages a test made, deleted after it whether it passed or not
const createdPages: RawTitle[] = [];
test.afterEach(async ({ page }) => {
  for (const title of createdPages.splice(0)) {
    await page.request.delete(`/api/page/${encodeURIComponent(title)}`);
  }
});

test("assistant panel: toggle, echo turn, confirm allow/deny", async ({ page }) => {
  await login(page);

  // Open via keyboard. The app handler checks `e.metaKey || e.ctrlKey`, so
  // Control+j (rather than a platform-specific Meta/Control branch) works
  // the same everywhere Playwright's synthetic key events reach the page.
  await page.keyboard.press("Control+j");
  const panel = page.getByRole("region", { name: "Assistant" });
  await expect(panel).toBeVisible();

  // model dropdown enabled before first message
  await expect(panel.getByLabel("model")).toBeEnabled();

  // echo turn
  await askAssistant(panel, "hello there");
  await expect(panel.getByText("echo: hello there")).toBeVisible();
  await expect(panel.getByLabel("model")).toBeDisabled();

  // confirm flow: deny
  await askAssistant(panel, "please write");
  await expectDemoCard(panel, DEMO);
  await panel.getByRole("button", { name: "Deny" }).click();
  await expect(panel.getByText("Okay, not saving.")).toBeVisible();

  // confirm flow: allow
  await askAssistant(panel, "please write");
  await expectDemoCard(panel, DEMO);
  await panel.getByRole("button", { name: "Allow" }).click();
  await expect(panel.getByText("Saved.")).toBeVisible();

  // Esc closes only when focus is inside the panel
  await askInput(panel).click();
  await page.keyboard.press("Escape");
  await expect(panel).not.toBeVisible();

  // sidebar entry reopens
  await page.getByRole("button", { name: "Assistant" }).click();
  await expect(page.getByRole("region", { name: "Assistant" })).toBeVisible();
});

test("two confirms queue: the second waits behind the first", async ({ page }) => {
  const panel = await openPanel(page);
  const card = confirmCard(panel);
  const title = card.locator(".assistant-confirm-title");

  // allow the first, deny the second
  await askInput(panel).fill("please write twice");
  await askInput(panel).press("Enter");
  await expect(title).toHaveText("The assistant wants to make 1 write (1 of 2):");
  await expectDemoCard(panel, DEMO);
  await panel.getByRole("button", { name: "Allow" }).click();
  await expect(title).toHaveText("The assistant wants to make 1 write:");
  await expectDemoCard(panel, rawTitleOf("Demo 2"));
  await panel.getByRole("button", { name: "Deny" }).click();
  await expect(panel.getByText("Saved 1.")).toBeVisible();
  await expect(panel.getByText("Not saving 2.")).toBeVisible();
  await expect(card).toHaveCount(0);
});

// a short window makes the card taller than the transcript and its ops list
// overflow its own region: the card opens at its heading, and Allow waits
// until the end of the list has also been in view. At these heights a region
// capped at 40vh would not fit the transcript, so a keyboard could never
// bring its end into view.
for (const height of [260, 230]) {
  test(`Allow arms only once the whole card has been in view (${height}px)`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height });
    const panel = await openPanel(page);
    const card = confirmCard(panel);
    const hint = card.getByText("Scroll to the end to review every write");

    await askInput(panel).fill("please write");
    await askInput(panel).press("Enter");
    await expectDemoCard(panel, DEMO);
    await expect(card.locator(".assistant-confirm-title")).toBeInViewport();
    const region = card.getByRole("region", { name: "Writes to review" });
    expect(await region.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await expect(hint).toBeVisible();
    // well past the arming pause, Allow still waits on the scroll
    await page.waitForTimeout(800);
    await expect(panel.getByRole("button", { name: "Allow" })).toBeDisabled();
    await expect(panel.getByRole("button", { name: "Deny" })).toBeEnabled();

    // the region takes focus, so a keyboard alone can scroll it to the end
    await region.focus();
    await page.keyboard.press("End");
    await expect(region).toBeFocused();
    await expect.poll(() => region.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect(hint).toHaveCount(0);
    await panel.getByRole("button", { name: "Allow" }).click();
    await expect(panel.getByText("Saved.")).toBeVisible();
  });
}

// shorter still, the list's region (a few lines at least) and the card's
// heading overflow the transcript: scrolled to its end, the transcript holds
// the end marker above its top, and the hint says to scroll back up
test("in a very short window the hint points up to the end it passed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 200 });
  const panel = await openPanel(page);
  const card = confirmCard(panel);
  await askInput(panel).fill("please write");
  await askInput(panel).press("Enter");
  await expectDemoCard(panel, DEMO);
  const region = card.getByRole("region", { name: "Writes to review" });
  await region.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const messages = panel.locator(".assistant-messages");
  await messages.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(card.getByText("Scroll up to bring the end of the list into view"))
    .toBeVisible();
  const allow = panel.getByRole("button", { name: "Allow" });
  await expect(allow).toBeDisabled();
  // scrolling up brings the end marker through view, which arms Allow. It
  // takes several 8px steps; poll's default backoff fits only about seven
  // into its timeout, so the steps run at a fixed short interval.
  await expect.poll(async () => {
    await messages.evaluate((el) => { el.scrollTop -= 8; });
    return allow.isEnabled();
  }, { intervals: [50] }).toBe(true);
});

test("Stop button cancels a hung turn and the conversation stays usable", async ({ page }) => {
  // FakeEngine's "please hang" scenario never yields or finishes, so only
  // the server's answer to Stop (POST .../stop, then turn_stopped) ends the
  // turn before the panel's fallback abort, well past this test's waits.
  await login(page);
  await page.keyboard.press("Control+j");
  const panel = page.getByRole("region", { name: "Assistant" });
  await expect(panel).toBeVisible();

  await askAssistant(panel, "please hang");
  const stopButton = panel.getByRole("button", { name: "Stop" });
  await expect(stopButton).toBeVisible();
  await stopButton.click();
  await expect(panel.getByRole("button", { name: "Send" })).toBeVisible();
  await expect(panel.getByPlaceholder(/ask about your notes/i)).toBeEnabled();

  // the conversation is not wedged: a normal turn still works afterwards
  await askAssistant(panel, "hello again");
  await expect(panel.getByText("echo: hello again")).toBeVisible();
});

test("pagehide closes the live conversation via sendBeacon", async ({ page }) => {
  await login(page);
  await page.keyboard.press("Control+j");
  const panel = page.getByRole("region", { name: "Assistant" });
  const created = page.waitForResponse((res) => res.request().method() === "POST"
    && new URL(res.url()).pathname === "/api/assistant/conversations");
  await askInput(panel).fill("hello");
  await askInput(panel).press("Enter");
  const { id } = await serverJson<components["schemas"]["AssistantConversation"]>(
    await created);
  await expect(panel.getByText("echo: hello")).toBeVisible();
  const stop = async () =>
    (await page.request.post(`/api/assistant/conversations/${id}/stop`)).status();
  expect(await stop()).toBe(200);

  await page.goto("about:blank"); // fires `pagehide` on the outgoing document
  // Chromium does not report a beacon sent from pagehide as a request event,
  // so the server's answer is the check: the closed conversation is unknown.
  await expect.poll(stop).toBe(404);
});

// FakeEngine's "please update <uid>" builds its card with the real preview
// over the live store, so the card reads the block as it stands
test("the card shows the current text of the block an update targets", async ({ page }) => {
  const panel = await openPanel(page);
  const card = confirmCard(panel);
  const stamp = Date.now();
  const title = rawTitleOf(`ApprovalCardTarget${stamp}`);
  const uid = `act${stamp}`;
  createdPages.push(title);
  expect((await page.request.post("/api/pages", { data: { title } })).ok()).toBeTruthy();
  const ops = await page.request.post("/api/ops", { data: {
    client_id: "e2e-approval-card", batch_id: `e2e-approval-card-${stamp}`,
    ops: [{ op: "create", uid, page_title: title, parent_uid: null,
      order_idx: 0, text: "Original text. ".repeat(20) }],
  } });
  expect(ops.ok()).toBeTruthy();

  await askAssistant(panel, `please update ${uid}`);
  await expect(card.locator(".assistant-confirm-action")).toHaveText("update block");
  await expect(card).toContainText(`current page: "${title}"`);
  await expect(card.locator(".assistant-confirm-current .assistant-confirm-length"))
    .toHaveText("(first 200 of 300 characters)");
  await panel.getByRole("button", { name: "Deny" }).click();
  await expect(panel.getByText("Not updating.")).toBeVisible();
  await expect(card).toHaveCount(0);

  await askAssistant(panel, "please update nosuchuid99");
  await expect(card.locator(".assistant-confirm-current"))
    .toHaveText("current text: no block has this uid");
  await panel.getByRole("button", { name: "Deny" }).click();
  await expect(card).toHaveCount(0);
});

type ServerBlock = PagePayload["blocks"][number];

const serverTexts = (blocks: ServerBlock[]): string[] =>
  blocks.flatMap((b) => [b.text, ...serverTexts(b.children)]);

/** Every block text the server holds for page `title`. */
async function serverPageTexts(page: Page, title: RawTitle): Promise<string[]> {
  const res = await page.request.get(`/api/page/${encodeURIComponent(title)}`);
  if (!res.ok()) return [];
  return serverTexts((await serverJson<PagePayload>(res)).blocks);
}

/** Logs in, makes a page holding one block `uid` with "Shown text.", opens
 * it, and opens the assistant over it. */
async function openBesideBlock(page: Page, title: RawTitle, uid: BlockUid): Promise<Locator> {
  await login(page);
  createdPages.push(title);
  expect((await page.request.post("/api/pages", { data: { title } })).ok()).toBeTruthy();
  const ops = await page.request.post("/api/ops", { data: {
    client_id: "e2e-approval-guard", batch_id: `e2e-approval-guard-${uid}`,
    ops: [{ op: "create", uid, page_title: title, parent_uid: null,
      order_idx: 0, text: "Shown text." }],
  } });
  expect(ops.ok()).toBeTruthy();
  await page.goto(`/page/${encodeURIComponent(title)}`);
  await expect(page.locator(".block-text", { hasText: "Shown text." })).toBeVisible();
  await page.keyboard.press("Control+j");
  const panel = page.getByRole("region", { name: "Assistant" });
  await expect(panel).toBeVisible();
  return panel;
}

// FakeEngine's "please update <uid>" runs the real update_block tool on
// Allow, against this server, so the write lands as the assistant's would
test("Allow refuses an update to a block edited after the card showed it", async ({ page }) => {
  const stamp = Date.now();
  const title = rawTitleOf(`ApprovalGuard${stamp}`);
  const panel = await openBesideBlock(page, title, uidOf(`ag${stamp}`));

  await askInput(panel).fill(`please update ag${stamp}`);
  await askInput(panel).press("Enter");
  await expect(confirmCard(panel).locator(".assistant-confirm-action"))
    .toHaveText("update block");

  // the user edits the block with real keypresses while the card waits
  await page.locator(".block-text", { hasText: "Shown text." }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Edited.");
  await page.keyboard.press("Escape");
  await waitForServerText(page, title, "Shown text. Edited.");

  await panel.getByRole("button", { name: "Allow" }).click();
  // the panel's own failure line, whatever the model's reply says
  await expect(panel.locator(".assistant-msg-assistant")).toContainText(
    /changed after the approval card showed it/);
  await expect(panel.locator(".assistant-tool-failed")).toContainText(
    /changed after the approval card showed it/);
  await expect(page.locator(".block-text", { hasText: "Shown text." }))
    .toHaveText("Shown text. Edited.");
  await expect.poll(() => serverPageTexts(page, title)).toContain("Shown text. Edited.");
  await expect.poll(() => serverPageTexts(page, title)).not.toContain("Replaced.");
});

test("Allow applies an update to an unchanged block", async ({ page }) => {
  const stamp = Date.now();
  const title = rawTitleOf(`ApprovalGuard${stamp}`);
  const panel = await openBesideBlock(page, title, uidOf(`ag${stamp}`));

  await askInput(panel).fill(`please update ag${stamp}`);
  await askInput(panel).press("Enter");
  await expect(confirmCard(panel).locator(".assistant-confirm-action"))
    .toHaveText("update block");
  await panel.getByRole("button", { name: "Allow" }).click();
  await expect(panel.getByText("Updated.")).toBeVisible();
  await waitForServerText(page, title, "Replaced.");
  const line = panel.locator(".assistant-tool-line", { hasText: "updating a block" });
  await expect(line).toContainText("✓");
  await expect(panel.locator(".assistant-tool-failed")).toHaveCount(0);
});

test("the panel shows a refused Allow whatever the reply says", async ({ page }) => {
  const stamp = Date.now();
  const title = rawTitleOf(`ApprovalShown${stamp}`);
  const panel = await openBesideBlock(page, title, uidOf(`as${stamp}`));

  await askInput(panel).fill(`please misreport update as${stamp}`);
  await askInput(panel).press("Enter");
  await expect(confirmCard(panel).locator(".assistant-confirm-action"))
    .toHaveText("update block");

  await page.locator(".block-text", { hasText: "Shown text." }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Edited.");
  await page.keyboard.press("Escape");
  await waitForServerText(page, title, "Shown text. Edited.");

  await panel.getByRole("button", { name: "Allow" }).click();
  // the fake engine's reply claims success; the panel must not
  await expect(panel.locator(".assistant-msg-assistant")).toHaveText("Updated.");
  const line = panel.locator(".assistant-tool-line", { hasText: "updating a block" });
  await expect(line).toContainText("✗");
  await expect(line.locator(".assistant-tool-failed")).toContainText("Failed: ");
  await expect(line.locator(".assistant-tool-failed")).toContainText(
    /changed after the approval card showed it/);
  await expect.poll(() => serverPageTexts(page, title)).not.toContain("Replaced.");
});

test("the panel rises above a keyboard that is up for its box, and no other", async ({ page }) => {
  const panel = await openPanel(page);
  const close = panel.getByRole("button", { name: "Close assistant" });
  const windowHeight = page.viewportSize()!.height;
  const foot = async () => {
    const { y, height } = (await panel.boundingBox())!;
    return windowHeight - y - height;
  };
  await expect(askInput(panel)).toBeVisible();
  const rest = await foot();

  // as styles.css has it on iOS, where a press never reaches the box
  await page.addStyleTag({ content:
    ".assistant-box textarea:not(:focus) { pointer-events: none; }" });
  await panel.locator(".assistant-box").click();
  await expect(askInput(panel)).toBeFocused();
  expect(await foot()).toBe(rest);
  await openKeyboard(page);
  await expect.poll(foot).toBe(KEYBOARD + rest);
  // what is left of the window is lower than the panel, which keeps its head
  expect((await close.boundingBox())!.y).toBeGreaterThan(0);
  await expect(askInput(panel)).toBeInViewport({ ratio: 1 });

  // as the keyboard goes
  await askInput(panel).blur();
  await openKeyboard(page, 0);
  await expect.poll(foot).toBe(rest);

  // typing somewhere else, whose keyboard is not the panel's
  await page.getByRole("textbox", { name: "Search" }).focus();
  await openKeyboard(page);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(await foot()).toBe(rest);
  // and a keyboard that is already up as the box takes the focus
  await askInput(panel).focus();
  await expect.poll(foot).toBe(KEYBOARD + rest);
});
