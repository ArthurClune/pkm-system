// A todo edited and reloaded before the edit is delivered: the Todos page
// shows the edit, and ticking it there writes the edited text.
import { expect, test } from "./ownPage";
import { waitForServerText } from "./server-state";

test("an edit still queued from before a reload shows on the Todos page",
  async ({ page, ownPage }) => {
    const mine = `tl${Date.now()}`;
    const input = page.locator("textarea.block-input");
    await page.getByText("Click to start writing…").click();
    await input.fill(`{{TODO}} call ${mine}`);
    await input.press("Escape");
    await waitForServerText(page, ownPage.title, `{{TODO}} call ${mine}`);

    let held = true;
    let attempts = 0;
    await page.route("**/api/ops", (route) => {
      if (!held) return route.continue();
      attempts += 1;
      return route.abort();
    });
    await page.locator(".block-row", { hasText: mine })
      .locator(".block-text").click();
    await input.fill(`{{TODO}} call ${mine} about the invoice`);
    await input.press("Escape");
    await expect.poll(() => attempts).toBeGreaterThan(0);

    await page.goto("/todos");
    const row = page.locator(".todo-item", { hasText: mine });
    await expect(row).toContainText("about the invoice");
    await row.getByRole("checkbox").click();
    await expect(row).toHaveClass(/done/);

    held = false;
    await waitForServerText(
      page, ownPage.title, `{{DONE}} call ${mine} about the invoice`);
    await expect(row).toContainText("about the invoice");
  });
