// Helpers for asserting on the server's own copy of a page. Used instead of
// a client-side "no .ws-banner" check before a reload: the offline banner
// only renders once syncingAfterReconnect is set (i.e. after an actual
// disconnect) — see OfflineIndicator.tsx. In a normally connected session
// pending>0 shows no banner at all, so waiting on the banner is vacuous and
// a reload can race the last queued mutation's HTTP delivery. Polling the
// server directly is deterministic.
import { type APIRequestContext, expect, type Page } from "@playwright/test";
import type { RawTitle } from "../src/api/brands";
import type { BlockNode, PagePayload } from "../src/api/payloads";
import { serverJson } from "./wireJson";

function flattenText(blocks: BlockNode[]): string[] {
  return blocks.flatMap((b) => [b.text, ...flattenText(b.children)]);
}

/** Every block's text in the server's copy of `pageTitle`, in order; none
 * when it has no such page. */
export async function serverTexts(
  api: APIRequestContext, pageTitle: RawTitle,
): Promise<string[]> {
  const res = await api.get(`/api/page/${encodeURIComponent(pageTitle)}`);
  if (!res.ok()) return [];
  return flattenText((await serverJson<PagePayload>(res)).blocks);
}

/** Polls the server's copy of `pageTitle` until some block contains `text`
 * verbatim. Deliveries are ordered (single offline queue), so waiting for
 * the last edit implies every earlier one has landed too. */
export async function waitForServerText(page: Page, pageTitle: RawTitle, text: string) {
  await expect.poll(() => serverTexts(page.request, pageTitle), { timeout: 20_000 })
    .toContain(text);
}
