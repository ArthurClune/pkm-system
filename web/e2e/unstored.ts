// Ways to keep typed text from being stored, so that a spec can end the page
// with it: the wasm held, as on a slow connection, or the worker kept busy, as
// WebKit's sometimes is. And what the page has kept of that text.
import type { BrowserContext, Page } from "@playwright/test";
import { expect } from "./ownPage";

const KEPT = "pkm.unstored.v1.";

/** Holds the replica's wasm from now on, in every page of `context`, whose
 * service workers must be blocked: their precache would answer for it. */
export async function holdWasm(context: BrowserContext) {
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let asked = 0;
  await context.route("**/*.wasm", async (route) => {
    asked += 1;
    await held;
    // The page that asked may have gone.
    await route.continue().catch(() => undefined);
  });
  return { release, asked: () => asked };
}

/** Reloads the page with the wasm held; the return value lets it go. */
export async function reloadHoldingWasm(page: Page): Promise<() => void> {
  const wasm = await holdWasm(page.context());
  await page.reload();
  await expect.poll(wasm.asked).toBeGreaterThan(0);
  return wasm.release;
}

/** Keeps the replica's worker busy for `ms`, from when this returns. */
export async function blockWorker(page: Page, ms: number) {
  const [worker, ...others] = page.workers();
  expect(others).toEqual([]);
  await worker.evaluate((busyMs) => {
    setTimeout(() => {
      const end = performance.now() + busyMs;
      while (performance.now() < end) { /* busy */ }
    }, 0);
  }, ms);
}

/** Answers every dialog, and records its kind. */
export function answerDialogs(page: Page, answer: "stay" | "leave"): string[] {
  const seen: string[] = [];
  page.on("dialog", (dialog) => {
    seen.push(dialog.type());
    void (answer === "stay" ? dialog.dismiss() : dialog.accept());
  });
  return seen;
}

/** The keys of what page loads have kept: the owner's id, then the entry's. */
export function keptKeys(page: Page): Promise<string[]> {
  return page.evaluate((prefix) =>
    Object.keys(localStorage).filter((key) => key.startsWith(prefix)), KEPT);
}

/** The one page load that has kept anything. */
export async function keptBy(page: Page): Promise<string> {
  const owners = new Set((await keptKeys(page))
    .map((key) => key.slice(KEPT.length).split(".")[0]));
  expect(owners.size).toBe(1);
  return [...owners][0];
}

export async function typeLine(page: Page, text: string) {
  await page.getByText("Click to start writing…").click();
  await page.keyboard.type(text);
}
