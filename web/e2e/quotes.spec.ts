// A quoted block away from its page: drawn as a quote, its `> ` kept in the
// stored text by the edits made there.
import type { Page } from "@playwright/test";
import type { BlockUid, RawTitle } from "../src/api/brands";
import type { PagePayload } from "../src/api/payloads";
import { uidOf } from "../src/test-mint";
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";
import { serverJson } from "./wireJson";

type Line = { uid: BlockUid; text: string; parent?: BlockUid; order?: number };

async function seed(page: Page, title: RawTitle, lines: Line[]) {
  const res = await page.request.post("/api/ops", { data: {
    client_id: "e2e-quotes", batch_id: `e2e-quotes-${Date.now()}`,
    ops: lines.map(({ uid, text, parent, order }) => ({
      op: "create", uid, page_title: title, parent_uid: parent ?? null,
      order_idx: order ?? 0, text })),
  } });
  expect(res.ok()).toBeTruthy();
}

const newUids = () => {
  const stamp = `${Date.now()}`;
  return (tag: string) => uidOf(`e2equo${tag}${stamp}`);
};

test("a quoted cell opens and saves with its mark, and sorts by its words",
  async ({ page, ownPage }) => {
    const uid = newUids();
    await seed(page, ownPage.title, [
      { uid: uid("t"), text: "{{table}}" },
      { uid: uid("h"), text: "> Said", parent: uid("t") },
      { uid: uid("z"), text: "> zinc", parent: uid("t"), order: 1 },
      { uid: uid("a"), text: "apple", parent: uid("t"), order: 2 },
    ]);
    await page.reload();
    const table = page.locator("table.data-table");
    const cells = table.locator("tbody td");
    await expect(cells.first().locator(".quote")).toHaveText("zinc");
    await expect(table.locator("th .quote")).toHaveText("Said");

    await table.getByRole("button", { name: "Said" }).click();
    await expect(cells).toHaveText(["apple", "zinc"]);

    await cells.last().click();
    const editor = page.locator("textarea.cell-editor");
    await expect(editor).toHaveValue("> zinc");
    await editor.fill("> zinc oxide");
    await editor.press("Enter");
    await expect(cells.last().locator(".quote")).toHaveText("zinc oxide");
    await expect.poll(async () => {
      const res = await page.request.get(
        `/api/page/${encodeURIComponent(ownPage.title)}`);
      const [block] = (await serverJson<PagePayload>(res)).blocks;
      return block?.children.map((row) => row.text);
    }).toEqual(["> Said", "> zinc oxide", "apple"]);
  });

test("linking a quoted mention keeps the block a quote",
  async ({ page, ownPage, scratch }) => {
    const source = await scratch.open("quoting ");
    const uid = newUids()("m");
    await seed(page, source, [
      { uid, text: `> the ${ownPage.title} says so` }]);
    await page.goto(`/page/${encodeURIComponent(ownPage.title)}`);
    await page.getByRole("button", { name: /Unlinked references/ }).click();
    const mention = page.locator(".unlinked .backlink-item",
                                 { hasText: "says so" });
    await expect(mention.locator(".quote"))
      .toHaveText(`the ${ownPage.title} says so`);
    await mention.getByRole("button", { name: "Link" }).click();
    await waitForServerText(page, source,
                            `> the [[${ownPage.title}]] says so`);
  });
