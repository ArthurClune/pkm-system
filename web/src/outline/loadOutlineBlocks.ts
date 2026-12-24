// pattern: Imperative Shell
// The one blocks-only page read behind every authoritative loader a surface
// registers on an outline session. It exists so the missing-page decision is
// made in exactly one place — missingPage.ts states the policy, this fetches
// and applies it — because these loaders, not the view-level guards, are what
// repair epochs and post-settlement catch-up reads actually hit.
import { ApiError } from "../api/client";
import { apiGet, replicaGet } from "../api/typedClient";
import type { RawTitle } from "../api/brands";
import type { BlockNode, PagePayload } from "../api/payloads";
import type { MissingPagePolicy } from "./missingPage";
import type { ReadSource } from "./outlineState";

/** The HTTP status a read failed with, or null when the failure was not an
 * HTTP error at all (transport, offline). */
export const statusOf = (error: unknown): number | null =>
  error instanceof ApiError ? error.status : null;

/** The whole page from one source, or null when the replica was asked and
 * cannot answer. `onBehind` as for client.ts's replicaFetch. */
export const readPage = (
  title: RawTitle, source: ReadSource,
  onBehind: (until: Promise<void>) => void,
): Promise<PagePayload | null> => source === "replica"
  ? replicaGet(onBehind, "/api/page/{title}", { path: { title } })
  : apiGet("/api/page/{title}", { path: { title } });

export async function loadOutlineBlocks<Title extends RawTitle>(
  title: Title,
  missingPage: MissingPagePolicy<Title>,
  source: ReadSource,
  onBehind: (until: Promise<void>) => void,
): Promise<BlockNode[] | null> {
  try {
    return (await readPage(title, source, onBehind))?.blocks ?? null;
  } catch (e: unknown) {
    const substitute = missingPage(title, statusOf(e));
    if (substitute) return substitute.blocks;
    throw e;
  }
}
