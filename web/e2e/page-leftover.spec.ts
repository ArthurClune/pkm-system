// A page changed and reloaded before the changes are delivered: the page
// shows them, and an edit made there goes on top of them.
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";

test("changes still queued from before a reload show on their page",
  async ({ page, ownPage }) => {
    const mine = `pl${Date.now()}`;
    const input = page.locator("textarea.block-input");
    const row = page.locator(".block-row", { hasText: `kept ${mine}` });
    const gone = page.locator(".block-row", { hasText: `gone ${mine}` });
    await page.getByText("Click to start writing…").click();
    await input.fill(`kept ${mine}`);
    await input.press("Enter");
    await input.fill(`gone ${mine}`);
    await input.press("Escape");
    await waitForServerText(page, ownPage.title, `gone ${mine}`);

    let held = true;
    let attempts = 0;
    await page.route("**/api/ops", (route) => {
      if (!held) return route.continue();
      attempts += 1;
      return route.abort();
    });
    // The delete names its block and no page.
    await gone.locator(".block-text").click();
    await input.fill("");
    await input.press("Backspace");
    await expect(page.locator(".block-row")).toHaveCount(1);
    await input.press("Escape");
    await row.locator(".block-text").click();
    await input.fill(`kept ${mine} and changed`);
    await input.press("Escape");
    await expect.poll(() => attempts).toBeGreaterThan(0);

    await page.reload();
    await expect(row).toContainText("and changed");
    await expect(gone).toHaveCount(0);

    await row.locator(".block-text").click();
    await input.press("End");
    await input.pressSequentially(" again");
    await input.press("Escape");
    held = false;
    await waitForServerText(
      page, ownPage.title, `kept ${mine} and changed again`);
    await expect(row).toHaveCount(1);
    await expect(gone).toHaveCount(0);
    await expect(page.getByText("[[conflict]]")).toHaveCount(0);
  });
