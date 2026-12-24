// pattern: Functional Core
// Current Work's clusters: the pages edited in a window, grouped by the links
// written there. The twin of the server's work_clusters.py, and
// shim_parity.json holds the two together.

import type { BlockUid, PageId } from "../../api/brands";
import type { CurrentWorkPage, WorkClustersPayload, WorkDays,
              WorkLine } from "../../api/payloads";
import { dateForTitle } from "../daily";

/** A page that more pages than this link to is a broad subject or a tag, and
 * would tie unrelated work together. */
const HUB_LINKS = 30;
/** More pages than this changed in one minute is a rename or an import, not
 * work on those pages. */
const BULK_PAGES = 20;
const MINUTE_MS = 60 * 1000;

export interface EditedBlock {
  uid: BlockUid;
  pageId: PageId;
  pageTitle: CurrentWorkPage["title"];
  updatedAt: number;
}

export type TopBlock = Pick<WorkLine, "uid" | "text">;

const added = <K, V>(sets: Map<K, Set<V>>, key: K): Set<V> => {
  let set = sets.get(key);
  if (!set) sets.set(key, set = new Set());
  return set;
};

function withoutBulk(blocks: readonly EditedBlock[]): EditedBlock[] {
  const minuteOf = (b: EditedBlock) => Math.floor(b.updatedAt / MINUTE_MS);
  const pages = new Map<number, Set<PageId>>();
  for (const b of blocks) added(pages, minuteOf(b)).add(b.pageId);
  return blocks.filter((b) => added(pages, minuteOf(b)).size <= BULK_PAGES);
}

function components(
  joined: ReadonlyMap<PageId, ReadonlySet<PageId>>,
): PageId[][] {
  const found: PageId[][] = [];
  const seen = new Set<PageId>();
  for (const start of joined.keys()) {
    if (seen.has(start)) continue;
    seen.add(start);
    const members = [start];
    // grows as it is walked; recursion would run out on a long chain
    for (const page of members) {
      for (const other of joined.get(page) ?? []) {
        if (seen.has(other)) continue;
        seen.add(other);
        members.push(other);
      }
    }
    found.push(members);
  }
  return found;
}

const latestFirst = (a: CurrentWorkPage, b: CurrentWorkPage): number =>
  b.updated_at - a.updated_at || a.id - b.id;

/** `blocks` were last edited in the window. `links` are the pages each links
 * to, `linkedFrom` how many other pages link to a page, and `topOf` the
 * top-level block each block of a daily note is in. */
export function buildClusters(
  days: WorkDays, blocks: readonly EditedBlock[],
  links: ReadonlyMap<BlockUid, ReadonlySet<PageId>>,
  linkedFrom: ReadonlyMap<PageId, number>,
  topOf: ReadonlyMap<BlockUid, TopBlock>,
): WorkClustersPayload {
  const isDaily = new Map(blocks.map((b) =>
    [b.pageId, dateForTitle(b.pageTitle) !== null]));
  const counted = withoutBulk(blocks);
  const pages = new Map<PageId, CurrentWorkPage>();
  for (const b of counted) {
    if (isDaily.get(b.pageId)) continue;
    const was = pages.get(b.pageId);
    if (!was || was.updated_at < b.updatedAt) {
      pages.set(b.pageId, { id: b.pageId, title: b.pageTitle,
                            updated_at: b.updatedAt });
    }
  }
  const joins = (page: PageId): boolean =>
    pages.has(page) && (linkedFrom.get(page) ?? 0) <= HUB_LINKS;
  const joined = new Map<PageId, Set<PageId>>();
  for (const b of counted) {
    for (const target of links.get(b.uid) ?? []) {
      if (target === b.pageId || !joins(b.pageId) || !joins(target)) continue;
      added(joined, b.pageId).add(target);
      added(joined, target).add(b.pageId);
    }
  }
  const degree = (page: CurrentWorkPage) => joined.get(page.id)?.size ?? 0;
  const groups = components(joined)
    .map((ids) => ids.flatMap((id) => pages.get(id) ?? []).sort(latestFirst))
    .sort(([a], [b]) => latestFirst(a, b));
  const clusterOf = new Map(groups.flatMap((group, n) =>
    group.map((page) => [page.id, n] as const)));
  const lines = linesOf(counted.filter((b) => isDaily.get(b.pageId)), links,
                        clusterOf, topOf);
  return {
    days,
    clusters: groups.map((group, n) => ({
      // the first of equals, which is the latest edited
      title: group.reduce((best, page) =>
        degree(page) > degree(best) ? page : best).title,
      pages: group,
      lines: lines.get(n) ?? [],
    })),
    rest: [...pages.values()].filter((page) => !clusterOf.has(page.id))
      .sort(latestFirst),
    bulk_pages: [...isDaily].filter(([id, daily]) =>
      !daily && !pages.has(id)).length,
  };
}

/** Each cluster's lines, latest edited first. */
function linesOf(
  blocks: readonly EditedBlock[],
  links: ReadonlyMap<BlockUid, ReadonlySet<PageId>>,
  clusterOf: ReadonlyMap<PageId, number>,
  topOf: ReadonlyMap<BlockUid, TopBlock>,
): Map<number, WorkLine[]> {
  const found = new Map<BlockUid,
    { line: WorkLine; edited: number; clusters: Set<number> }>();
  for (const b of blocks) {
    const top = topOf.get(b.uid);
    if (!top) continue;
    const seen = found.get(top.uid) ?? {
      line: { uid: top.uid, page_title: b.pageTitle, text: top.text },
      edited: b.updatedAt, clusters: new Set<number>(),
    };
    found.set(top.uid, seen);
    seen.edited = Math.max(seen.edited, b.updatedAt);
    for (const target of links.get(b.uid) ?? []) {
      const cluster = clusterOf.get(target);
      if (cluster !== undefined) seen.clusters.add(cluster);
    }
  }
  const lines = new Map<number, WorkLine[]>();
  const ordered = [...found.values()].sort((a, b) =>
    b.edited - a.edited || (a.line.uid < b.line.uid ? -1 : 1));
  for (const { line, clusters } of ordered) {
    for (const n of clusters) lines.set(n, [...lines.get(n) ?? [], line]);
  }
  return lines;
}
