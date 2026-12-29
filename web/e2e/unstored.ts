// Ways to keep typed text from being stored, so that a spec can end the page
// with it: the wasm held, as on a slow connection, or the worker kept busy, as
// WebKit's sometimes is. And what the page has kept of that text, and what of
// it was sent.
import type { BrowserContext, Page, Request } from "@playwright/test";
import type { RawTitle } from "../src/api/brands";
import type { OpBatch } from "../src/api/payloads";
import { expect } from "./ownPage";
import { serverTexts, waitForServerText } from "./server-state";
import { wireModel } from "./wireJson";

const KEPT = "pkm.unstored.v1.";
const QUIET_MS = 500;

interface Post {
  batch: OpBatch;
  /** The status answered, "failed" with no answer, or null while it is out. */
  outcome: number | "failed" | null;
}

/** Every batch the pages of `context` post from now on. */
export function recordPosts(context: BrowserContext) {
  const posts = new Map<Request, Post>();
  let changed = Date.now();
  const settle = (request: Request, outcome: Post["outcome"]) => {
    const post = posts.get(request);
    if (post === undefined) return;
    post.outcome = outcome;
    changed = Date.now();
  };
  context.on("request", (request) => {
    if (request.method() !== "POST"
        || new URL(request.url()).pathname !== "/api/ops") return;
    posts.set(request, {
      batch: wireModel<OpBatch>(request.postDataJSON()), outcome: null });
    changed = Date.now();
  });
  context.on("response", (res) => settle(res.request(), res.status()));
  context.on("requestfailed", (request) => settle(request, "failed"));
  /** A page that is gone hears no answer. */
  const isOut = ([request, { outcome }]: [Request, Post]) =>
    outcome === null && !request.frame().page().isClosed();
  return {
    all: () => [...posts.values()],
    quiet: () => ![...posts].some(isOut) && Date.now() - changed >= QUIET_MS,
  };
}

export type Posts = ReturnType<typeof recordPosts>;

/** `texts` are all that the server has of the page, and each was sent as one
 * batch: that batch may be posted again, since the server knows its id, but
 * no other may carry the text. `refused` posts were turned down. The page's
 * texts alone would not show a second batch: an equal text changes nothing,
 * and one that clashes goes to today's journal. */
export async function expectDelivered(
  page: Page, posts: Posts, title: RawTitle, texts: string[], refused = 0,
) {
  for (const text of texts) await waitForServerText(page, title, text);
  await expect.poll(() => keptKeys(page)).toEqual([]);
  await expect.poll(posts.quiet, { timeout: 15_000 }).toBe(true);
  expect((await serverTexts(page.request, title)).sort()).toEqual([...texts].sort());
  for (const text of texts) {
    const ids = posts.all()
      .filter(({ batch }) => batch.ops.some((op) => "text" in op && op.text === text))
      .map(({ batch }) => batch.batch_id);
    expect(new Set(ids).size, `the batches that carry "${text}"`).toBe(1);
  }
  expect(posts.all().filter(({ outcome }) =>
    typeof outcome === "number" && outcome >= 400)).toHaveLength(refused);
}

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

/** Answers every dialog, and records its kind. "stay" is said once, so that
 * the page can still be left after the test. */
export function answerDialogs(page: Page, answer: "stay" | "leave"): string[] {
  const seen: string[] = [];
  page.on("dialog", (dialog) => {
    seen.push(dialog.type());
    void (answer === "stay" && seen.length === 1 ? dialog.dismiss() : dialog.accept());
  });
  return seen;
}

/** The keys of what page loads have kept: the owner's id, then the entry's. */
export function keptKeys(page: Page): Promise<string[]> {
  return page.evaluate((prefix) =>
    Object.keys(localStorage).filter((key) => key.startsWith(prefix)), KEPT);
}

/** How many drafts, not yet batches, page loads have kept. */
export function keptDrafts(page: Page): Promise<number> {
  return page.evaluate((prefix) => Object.entries(localStorage)
    .filter(([key, entry]) => key.startsWith(prefix)
      && (JSON.parse(String(entry)) as { kind: string }).kind === "draft")
    .length, KEPT);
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
