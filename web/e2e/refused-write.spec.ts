// The server refuses a write, and its repair fails. A page with another write
// waiting behind it opens with that write, the refused one's page opens
// without it, and Retry in the banner delivers what waited.
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";

test("pages open while a refused write waits for its repair, and Retry frees "
     + "what waits behind it", async ({ page, ownPage, scratch }) => {
  const stamp = Date.now();
  const input = page.locator("textarea.block-input");
  const text = page.locator("main .block-text");
  const write = async (line: string) => {
    await input.fill(line);
    await input.press("Escape");
  };
  await page.getByText("Click to start writing…").click();
  await write(`other ${stamp}`);
  await waitForServerText(page, ownPage.title, `other ${stamp}`);
  const home = await scratch.open("Home ");
  await page.getByText("Click to start writing…").click();
  await write(`see [[${ownPage.title}]]`);
  await waitForServerText(page, home, `see [[${ownPage.title}]]`);
  await page.locator(".bullet").first().waitFor();

  let refusing = true;
  let refused = 0;
  await page.route("**/api/ops", (route) => {
    if (!refusing) return route.continue();
    refused += 1;
    return route.fulfill({ status: 400, json: { detail: "refused" } });
  });
  await page.route("**/api/sync/snapshot*", (route) =>
    refusing ? route.fulfill({ status: 403, json: {} }) : route.continue());
  await text.first().click({ position: { x: 2, y: 5 } });
  await write(`refused [[${ownPage.title}]]`);
  const banner = page.locator(".ws-banner");
  await expect(banner.getByRole("button", { name: "Retry" })).toBeVisible();
  expect(refused).toBe(1);

  const openOther = async () => {
    await page.locator("main").getByRole("link", { name: ownPage.title })
      .click();
    await expect(page.locator("h1.page-title")).toHaveText(ownPage.title);
  };
  await openOther();
  await expect(text).toHaveText([`other ${stamp}`]);
  await text.first().click();
  await write(`waits ${stamp}`);
  await page.goBack();
  await expect(page.locator("h1.page-title")).toHaveText(home);
  await expect(text).toHaveText([`see ${ownPage.title}`]);
  await openOther();
  await expect(text).toHaveText([`waits ${stamp}`]);

  refusing = false;
  await banner.getByRole("button", { name: "Retry" }).click();
  await waitForServerText(page, ownPage.title, `waits ${stamp}`);
  await expect(banner.getByRole("button", { name: "Retry" })).toHaveCount(0);
  await expect(text).toHaveText([`waits ${stamp}`]);
  await page.goBack();
  await expect(text).toHaveText([`see ${ownPage.title}`]);
});
