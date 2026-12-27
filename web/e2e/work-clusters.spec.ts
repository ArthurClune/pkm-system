// Current Work's clusters. What the other specs edit is in the window too,
// and a busy minute of theirs is a bulk edit, so no spec here expects its own
// pages to be in a cluster of the real answer.
import { type WebSocketRoute } from "@playwright/test";
import type { BlockUid } from "../src/api/brands";
import type { WorkClustersPayload } from "../src/api/payloads";
import { canonicalTitleOf, pageIdOf, uidOf } from "../src/test-mint";
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";
import { serverJson } from "./wireJson";

const TODAY = "Click to start writing…";

test("a daily line opens at its block, and Back returns to the window",
     async ({ page, ownPage }) => {
  await page.getByText(TODAY).click();
  await page.locator("textarea.block-input").fill("lit the kiln");
  await page.locator("textarea.block-input").press("Escape");
  const row = page.locator(".block-row", { hasText: "lit the kiln" });
  await expect(row).toBeVisible();
  const uid = await page.locator("[data-uid]").first()
    .getAttribute("data-uid");
  expect(uid).not.toBeNull();
  const line: BlockUid = uidOf(uid!);
  await page.route("**/api/current-work/clusters?*", (route) => {
    const long = new URL(route.request().url()).searchParams.get("days") === "28";
    const title = canonicalTitleOf(long ? "Kiln" : "Glue");
    const answer: WorkClustersPayload = {
      days: long ? 28 : 14, bulk_pages: 0, rest: [],
      clusters: [{
        title, pages: [{ id: pageIdOf(1), title, updated_at: 1 }],
        lines: [{ uid: line, text: "lit the **kiln**",
                  page_title: canonicalTitleOf(ownPage.title) }],
      }],
    };
    return route.fulfill({ json: answer });
  });

  await page.goto("/current-work");
  await expect(page.getByRole("region", { name: "Glue" })).toBeVisible();
  await page.getByRole("button", { name: "28 days" }).click();
  const kiln = page.getByRole("region", { name: "Kiln" });
  await kiln.getByRole("link", { name: ownPage.title }).click();
  await expect(page).toHaveURL(new RegExp(`#${uid}$`));
  await expect(page.locator(".block-text", { hasText: "lit the kiln" }))
    .toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/current-work\?days=28$/);
  await expect(kiln).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/current-work$/);
  await expect(page.getByRole("region", { name: "Glue" })).toBeVisible();
});

test("offline, the page shows what the server would answer",
     async ({ page, context, scratch }) => {
  let offline = false;
  const live: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/ws$/, (ws) => {
    if (offline) {
      void ws.close();
      return;
    }
    ws.connectToServer();
    live.push(ws);
  });
  const snapshot = page.waitForResponse("**/api/sync/snapshot");
  const changes = page.waitForResponse("**/api/sync/changes*");
  await page.goto("/login");
  await page.fill("#pw", "e2e-pw");
  await page.click("text=log in");
  await snapshot;
  await changes;
  const hydrated = page.waitForResponse("**/api/sync/changes*");
  const title = await scratch.open();
  await hydrated;
  await expect(page.getByRole("button", { name: TODAY })).toBeEnabled();
  await page.getByText(TODAY).click();
  await page.locator("textarea.block-input").fill("on its own");
  await page.locator("textarea.block-input").press("Escape");
  await waitForServerText(page, title, "on its own");
  const answer = await serverJson<WorkClustersPayload>(
    await page.request.get("/api/current-work/clusters"));

  offline = true;
  await context.setOffline(true);
  for (const ws of live.splice(0)) await ws.close();
  await expect(page.locator(".ws-banner")).toContainText("Offline");
  await page.locator("#left-nav").getByRole("link", { name: "Current Work" })
    .click();
  await expect(page.locator(".current-work-section h2")).toHaveText([
    ...answer.clusters.map((c) => c.title),
    ...(answer.rest.length > 0 ? ["Not in a cluster"] : []),
  ]);
  await expect(page.locator(".work-pages a")).toHaveCount(
    answer.clusters.flatMap((c) => c.pages).length + answer.rest.length);
});
