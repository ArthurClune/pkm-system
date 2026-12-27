import { expect, type Locator } from "@playwright/test";

/** Sends `text` from the open assistant panel. The panel ignores Enter until
 * the last turn has ended, which is after its reply shows, so this waits for
 * Send first. */
export async function askAssistant(panel: Locator, text: string) {
  await expect(panel.getByRole("button", { name: "Send" })).toBeEnabled();
  const input = panel.getByPlaceholder(/ask about your notes/i);
  await input.fill(text);
  await input.press("Enter");
}
