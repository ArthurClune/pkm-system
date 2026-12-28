// pattern: Functional Core
// Where each Link click in Unlinked references stands, one status per block:
//
//   none or error -> pending     a click
//   none or error -> error       no safe match, or a text over its limit
//   pending       -> queued      the ticket settles, either outcome
//   pending       -> error       queueing throws
//   queued        -> delivered   the server applied the write
//   queued        -> error       delivery fails; the block shows again
//   queued        -> none        a reset of local data discards the write; the
//                                block shows again, with nothing to say
//
// A queued block is hidden, but the server may still list it, so it counts
// out of the shown total and the next offset. A delivered block has left the
// server's list; the section drops it from the loaded groups and the total,
// and its status stays so that a batch answered before the link landed
// cannot bring it back.
import type { BlockUid } from "../api/brands";
import type { BlockGroup } from "../api/payloads";

export type LinkStatus =
  | "pending" | "queued" | "delivered" | { readonly error: string };
export type LinkStatuses = ReadonlyMap<BlockUid, LinkStatus>;

function isError(
  status: LinkStatus | undefined,
): status is { readonly error: string } {
  return typeof status === "object";
}

/** A click may start a link: nothing in flight, nothing delivered. */
export function canLink(status: LinkStatus | undefined): boolean {
  return status === undefined || isError(status);
}

/** The block shows in the list. */
export function isListed(status: LinkStatus | undefined): boolean {
  return status !== "queued" && status !== "delivered";
}

function allowed(
  from: LinkStatus | undefined, to: LinkStatus | undefined,
): boolean {
  if (to === undefined) return from === "queued";
  if (isError(to)) return from !== "delivered";
  switch (to) {
    case "pending": return canLink(from);
    case "queued": return from === "pending";
    case "delivered": return from === "queued";
  }
}

function same(
  a: LinkStatus | undefined, b: LinkStatus | undefined,
): boolean {
  return a === b || (isError(a) && isError(b) && a.error === b.error);
}

/** `statuses` with `uid` moved to `status`; the same map when the move is
 * not one the lifecycle allows or changes nothing. */
export function withStatus(
  statuses: LinkStatuses, uid: BlockUid, status: LinkStatus | undefined,
): LinkStatuses {
  const from = statuses.get(uid);
  if (same(from, status) || !allowed(from, status)) return statuses;
  const next = new Map(statuses);
  if (status === undefined) next.delete(uid);
  else next.set(uid, status);
  return next;
}

export function queuedCount(statuses: LinkStatuses): number {
  let n = 0;
  for (const status of statuses.values()) if (status === "queued") n += 1;
  return n;
}

/** A fetched batch without the blocks whose links were delivered. */
export function withoutDelivered(
  groups: readonly BlockGroup[], statuses: LinkStatuses,
): BlockGroup[] {
  return groups.map((g) => ({
    ...g,
    items: g.items.filter((item) => statuses.get(item.uid) !== "delivered"),
  }));
}

/** /api/unlinked pages by blocks. A queued block may still be listed:
 * counting it out can only re-fetch a block mergeGroups drops, where
 * counting it in could skip one. A delivered block is already out of
 * `loadedCount`. */
export function nextOffset(loadedCount: number, statuses: LinkStatuses): number {
  return loadedCount - queuedCount(statuses);
}
