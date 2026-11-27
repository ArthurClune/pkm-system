// A write another device lands while this tab's batch is in flight must not
// lose either side's text: the server applies the incoming edit and puts
// the other text on today's daily note, under a [[conflict]] header naming
// the block's page. An edit to a block another device deleted is skipped
// in the ack and its text lands on today's note the same way. A delete of a
// block whose subtree another device edited still wins, and the server's
// texts for that subtree land on today's note first. All three are driven
// through the real editor, queue, ops route and feed: the browser's
// POST /api/ops is held in a route handler while the other device writes
// through page.request, which page routes do not intercept.
//
// Today's journal is shared by every spec, so each test deletes exactly the
// entries it caused (keyed by its own stamped page title) and checks that
// the day's top-level blocks are the ones it found.
import { createHash } from "node:crypto";
import { type Page } from "@playwright/test";
import type { BlockUid, RawTitle, Sha256Hex } from "../src/api/brands";
import type { BlockNode, OpsAck, PagePayload } from "../src/api/payloads";
import { rawTitleOf, uidOf } from "../src/test-mint";
import { expect, test } from "./fixtures";
import { waitForServerText } from "./server-state";
import { serverJson, wireModel } from "./wireJson";

const PASSWORD = "e2e-pw";

// The fields of a sent op the tests read; the generated op union has no
// one member that carries them all.
type WireOp = { op: string; uid?: BlockUid; base_subtree_hash?: Sha256Hex | null };

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** The canonical subtree hash, computed independently of the app's code. */
const subtreeHash = (pairs: [string, string][]) => sha256(
  [...pairs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([uid, text]) => `${uid} ${sha256(text)}`).join("\n"));

async function login(page: Page) {
  await page.goto("/login");
  await page.fill("#pw", PASSWORD);
  await page.click("text=log in");
  await page.waitForURL("**/");
  await expect(page.locator(".ws-banner")).toHaveCount(0);
}

const pageBlocks = async (page: Page, title: RawTitle): Promise<BlockNode[]> => {
  const res = await page.request.get(`/api/page/${encodeURIComponent(title)}`);
  expect(res.ok()).toBeTruthy();
  return (await serverJson<PagePayload>(res)).blocks;
};

interface Scenario {
  title: RawTitle;
  today: RawTitle;
  u1: BlockUid;
  remote: (id: string, ops: object[]) => Promise<void>;
}

/** Logs in, notes today's journal as found, creates a stamped page holding
 * one block (`base`) through another client, opens it, runs `body`, and
 * always puts back what the test changed. */
async function withScenario(page: Page, label: string, base: string,
                            body: (s: Scenario) => Promise<void>) {
  const stamp = Date.now();
  const title = rawTitleOf(`${label} ${stamp}`);
  const u1 = uidOf(`e2ecfl${stamp}`.slice(0, 32));
  const remote = async (id: string, ops: object[]) => {
    const res = await page.request.post("/api/ops", { data: {
      client_id: "e2e-remote-conflict", batch_id: `e2e-cfl-${id}-${stamp}`, ops,
    } });
    expect(res.ok()).toBeTruthy();
  };

  await login(page);
  const today = rawTitleOf(await page.locator(".journal-day").first()
    .locator("h1.page-title").innerText());
  const before = (await pageBlocks(page, today)).map((b) => b.uid);
  const conflictExisted =
    (await page.request.get("/api/page/conflict")).ok();
  try {
    expect((await page.request.post("/api/pages", { data: { title } })).ok())
      .toBeTruthy();
    await remote("seed", [{ op: "create", uid: u1, page_title: title,
                            parent_uid: null, order_idx: 0, text: base }]);
    await page.goto(`/page/${encodeURIComponent(title)}`);
    await expect(page.locator(".block-text", { hasText: base })).toBeVisible();
    await body({ title, today, u1, remote });
  } finally {
    const added = (await pageBlocks(page, today))
      .filter((b) => !before.includes(b.uid) && b.text.includes(title));
    if (added.length > 0) {
      await remote("cleanup", added.map((b) => ({ op: "delete", uid: b.uid })));
    }
    await page.request.delete(`/api/page/${encodeURIComponent(title)}`);
    if (!conflictExisted) await page.request.delete("/api/page/conflict");
    expect((await pageBlocks(page, today)).map((b) => b.uid)).toEqual(before);
  }
}

/** Holds this tab's first batch carrying a `kind` op for `uid`: `first`
 * runs (the other device's write), then the batch reaches the server.
 * Resolves with the held op as sent and the server's ack. */
async function holdOpTo(page: Page, kind: string, uid: BlockUid,
                        first: () => Promise<void>):
    Promise<() => { sent: WireOp; ack: OpsAck } | null> {
  let held: { sent: WireOp; ack: OpsAck } | null = null;
  let taken = false;
  await page.route("**/api/ops", async (route) => {
    const batch = wireModel<{ ops: WireOp[] }>(route.request().postDataJSON());
    const sent = batch.ops.find((op) => op.op === kind && op.uid === uid);
    if (taken || !sent) {
      await route.continue();
      return;
    }
    taken = true;
    await first();
    const response = await route.fetch();
    held = { sent, ack: await serverJson<OpsAck>(response) };
    await route.fulfill({ response });
  });
  return () => held;
}

const holdEditTo = async (page: Page, uid: BlockUid, first: () => Promise<void>) => {
  const held = await holdOpTo(page, "update_text", uid, first);
  return () => held()?.ack ?? null;
};

async function editBlock(page: Page, from: string, to: string) {
  await page.locator(".block-text", { hasText: from }).click();
  const input = page.locator("textarea.block-input");
  await expect(input).toBeFocused();
  await input.fill(to);
  await input.press("Escape"); // blur flushes the draft
}

const landing = (blocks: BlockNode[], header: string) =>
  blocks.find((b) => b.text === header);

test("a concurrent edit lands the overwritten text under a conflict header on today's note",
async ({ page }) => {
  test.setTimeout(60_000);
  await withScenario(page, "Conflict Landing", "conflict base", async (s) => {
    const lost = "remote edit wins the race";
    const ack = await holdEditTo(page, s.u1, () =>
      s.remote("edit", [{ op: "update_text", uid: s.u1, text: lost }]));

    await editBlock(page, "conflict base", "conflict base local");
    await expect.poll(ack).not.toBeNull();
    expect(ack()!.skipped ?? []).toEqual([]);

    // the incoming (this tab's) edit wins on the server
    await waitForServerText(page, s.title, "conflict base local");
    // and this tab's view converges on it, though the other device's echo
    // reached it while the batch was held
    await expect(page.locator(".block-text", { hasText: lost })).toHaveCount(0);
    await expect(page.locator(".block-text", { hasText: "conflict base local" }))
      .toBeVisible();
    // the other device's text is kept on today's note, under a header that
    // names the block's page and embeds the block
    const header = `[[conflict]] [[${s.title}]] — overwritten by ((${s.u1}))`;
    const entry = landing(await pageBlocks(page, s.today), header);
    expect(entry?.children.map((c) => c.text)).toEqual([lost]);

    // the feed brings the entry to this tab's journal
    await page.getByRole("link", { name: "Daily Notes" }).click();
    await expect(page.locator(".journal-day").first()).toContainText(lost);
  });
});

test("an edit to a block another device deleted lands on today's note as an orphan edit",
async ({ page }) => {
  test.setTimeout(60_000);
  await withScenario(page, "Orphan Landing", "skip base", async (s) => {
    const typed = "skip base local";
    const ack = await holdEditTo(page, s.u1, () =>
      s.remote("delete", [{ op: "delete", uid: s.u1 }]));

    await editBlock(page, "skip base", typed);
    await expect.poll(ack).not.toBeNull();
    expect(ack()!.skipped?.map(({ uid, op, reason }) => ({ uid, op, reason })))
      .toEqual([{ uid: s.u1, op: "update_text", reason: "block_not_found" }]);

    // the ghost leaves this tab's view of the page
    await expect(page.locator(".block-text", { hasText: typed })).toHaveCount(0);
    // the typed text is kept on today's note, under the orphan header
    const header =
      `[[conflict]] [[${s.title}]] — edit to a block the server no longer has`;
    await expect.poll(async () =>
      landing(await pageBlocks(page, s.today), header)?.children.map((c) => c.text),
    ).toEqual([typed]);

    await page.getByRole("link", { name: "Daily Notes" }).click();
    await expect(page.locator(".journal-day").first()).toContainText(typed);
  });
});

test("a delete that raced an edit to its child lands the subtree under a conflict header on today's note",
async ({ page }) => {
  test.setTimeout(60_000);
  await withScenario(page, "Delete Landing", "delete base", async (s) => {
    const child = `${s.u1}k`.slice(0, 32);
    const seeded = "child as this tab saw it";
    const edited = "child edited elsewhere";
    await s.remote("child", [{ op: "create", uid: child, page_title: s.title,
                               parent_uid: s.u1, order_idx: 0, text: seeded }]);
    // the feed brings the child to this tab, so the delete is stamped
    // over the subtree as it stands before the other device's edit
    await expect(page.locator(".block-text", { hasText: seeded })).toBeVisible();

    const held = await holdOpTo(page, "delete", s.u1, () =>
      s.remote("edit", [{ op: "update_text", uid: child, text: edited,
                          base_text_hash: sha256(seeded) }]));

    // select the parent and its child and delete them, as a user would; an
    // unselected child would be kept, not deleted
    await page.locator(".block-text", { hasText: "delete base" }).click();
    await expect(page.locator("textarea.block-input")).toBeFocused();
    await page.locator("textarea.block-input").press("Control+Meta+ArrowUp");
    await page.keyboard.press("Shift+ArrowDown");
    await expect(page.locator(".block-row.selected")).toHaveCount(2);
    await page.keyboard.press("Backspace");

    await expect.poll(held).not.toBeNull();
    expect(held()!.sent.base_subtree_hash)
      .toBe(subtreeHash([[s.u1, "delete base"], [child, seeded]]));
    expect(held()!.ack.skipped ?? []).toEqual([]);

    // the delete wins on the server
    await expect.poll(async () => (await pageBlocks(page, s.title)).length)
      .toBe(0);
    // the server's texts for the subtree are kept on today's note, nested
    // as they were, the other device's edit included
    const header = `[[conflict]] [[${s.title}]] — deleted while edited elsewhere`;
    const entry = landing(await pageBlocks(page, s.today), header);
    expect(entry?.children.map((c) => c.text)).toEqual(["delete base"]);
    expect(entry?.children[0].children.map((c) => c.text)).toEqual([edited]);
    // copies take fresh uids
    expect(entry?.children[0].uid).not.toBe(s.u1);
    expect(entry?.children[0].children[0].uid).not.toBe(child);

    await page.getByRole("link", { name: "Daily Notes" }).click();
    await expect(page.locator(".journal-day").first()).toContainText(edited);
  });
});
