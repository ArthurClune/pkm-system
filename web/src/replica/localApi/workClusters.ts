// pattern: Imperative Shell
// GET /api/current-work/clusters offline: routes_pages.get_work_clusters.

import type { BlockUid, PageId } from "../../api/brands";
import type { WorkClustersPayload, WorkDays } from "../../api/payloads";
import { dateForTitle } from "../daily";
import type { ReplicaDb } from "../db";
import { buildClusters, type EditedBlock, type TopBlock } from "./clusterCore";
import { fetchAncestors } from "./tree";

const DAY_MS = 24 * 60 * 60 * 1000;
const WORK_DAYS: readonly WorkDays[] = [7, 14, 28];

export const workDaysOf = (word: string): WorkDays | null =>
  WORK_DAYS.find((days) => String(days) === word) ?? null;

const EDITED = "b.updated_at > ? AND b.updated_at <= ?";

export function workClustersPayload(db: ReplicaDb, days: WorkDays,
                                    nowMs: number): WorkClustersPayload {
  const window = [nowMs - days * DAY_MS, nowMs];
  const blocks: EditedBlock[] = [];
  const inDaily = new Map<BlockUid, string>();
  for (const r of db.select(
    `SELECT b.uid, b.page_id, p.title AS page_title, b.text, b.updated_at
       FROM blocks b JOIN pages p ON p.id = b.page_id
      WHERE ${EDITED}`,
    ["uid", "page_id", "page_title", "text", "updated_at"], window)) {
    // the window makes it non-null; the test narrows the column's type
    if (r.updated_at === null) continue;
    blocks.push({ uid: r.uid, pageId: r.page_id, pageTitle: r.page_title,
                  updatedAt: r.updated_at });
    if (dateForTitle(r.page_title) !== null) inDaily.set(r.uid, r.text);
  }
  const links = new Map<BlockUid, Set<PageId>>();
  for (const r of db.select(
    // CROSS JOIN keeps SQLite from walking every ref there is
    `SELECT r.src_block_uid, r.target_page_id
       FROM blocks b CROSS JOIN refs r ON r.src_block_uid = b.uid
      WHERE ${EDITED} AND r.kind <> 'attribute'`,
    ["src_block_uid", "target_page_id"], window)) {
    const targets = links.get(r.src_block_uid);
    if (targets) targets.add(r.target_page_id);
    else links.set(r.src_block_uid, new Set([r.target_page_id]));
  }
  return buildClusters(days, blocks, links,
                       linkedFrom(db, [...new Set(blocks.map((b) => b.pageId))]),
                       topBlocks(db, inDaily));
}

/** How many other pages link to each page, daily notes aside. */
function linkedFrom(db: ReplicaDb, targets: PageId[]): Map<PageId, number> {
  const counts = new Map<PageId, number>();
  for (const r of db.select(
    `SELECT DISTINCT r.target_page_id, p.title AS page_title
       FROM refs r JOIN blocks b ON b.uid = r.src_block_uid
       JOIN pages p ON p.id = b.page_id
      WHERE r.target_page_id IN (SELECT value FROM json_each(?))
        AND r.kind <> 'attribute'
        AND b.page_id <> r.target_page_id`,
    ["target_page_id", "page_title"], [JSON.stringify(targets)])) {
    if (dateForTitle(r.page_title) !== null) continue;
    counts.set(r.target_page_id, (counts.get(r.target_page_id) ?? 0) + 1);
  }
  return counts;
}

/** The top-level block that each block of `texts` is in, or is. */
function topBlocks(db: ReplicaDb,
                   texts: ReadonlyMap<BlockUid, string>): Map<BlockUid, TopBlock> {
  const above = fetchAncestors(db, [...texts.keys()]);
  return new Map([...texts].map(([uid, text]) => {
    const top = above.trails.get(uid)?.[0];
    return [uid, top === undefined ? { uid, text }
      : { uid: top, text: above.texts[top] }];
  }));
}
