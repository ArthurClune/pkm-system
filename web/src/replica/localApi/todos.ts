// pattern: Imperative Shell
// Offline /api/todos: the query of routes_search.py's `todos` over the
// replica, grouped as server grouping.group_todos groups it.

import type { BlockUid, PageId } from "../../api/brands";
import type { TodoGroup, TodosPayload,
              TodoStatus } from "../../api/payloads";
import type { TodoState } from "../../grammar/scan";
import { todoOf } from "../../grammar/todo";
import type { ReplicaDb } from "../db";
import { canonicalTitle } from "../meta";
import { pageOrder, todoNesting, type BlockPosition } from "./pageOrder";

const STATUS_STATES: Record<TodoStatus, readonly TodoState[]> = {
  open: ["TODO", "DOING", "WAITING"],
  todo: ["TODO"],
  doing: ["DOING"],
  waiting: ["WAITING"],
  done: ["DONE"],
};

export const isTodoStatus = (word: string): word is TodoStatus =>
  Object.hasOwn(STATUS_STATES, word);

// The server's conflict_notes.CONFLICT_PAGE and HEADER_START.
const CONFLICT_PAGE = "conflict";
const HEADER_START = `[[${CONFLICT_PAGE}]] `;

// Every block below a conflict header, walked from the header down; UNION
// ends the walk on a corrupt parent cycle.
const CONFLICT_COPIES = `WITH RECURSIVE copies(uid) AS (
      SELECT c.uid FROM pages p
        JOIN refs r ON r.target_page_id = p.id
        JOIN blocks h ON h.uid = r.src_block_uid
        JOIN blocks c ON c.parent_uid = h.uid
       WHERE p.title = ? AND instr(h.text, ?) = 1
      UNION
      SELECT b.uid FROM copies JOIN blocks b ON b.parent_uid = copies.uid
    )`;

/** The position and text of each uid and of every ancestor of one. Mirrors
 * ancestors_db.fetch_positions: UNION, and no per-row path string. */
function fetchPositions(
  db: ReplicaDb, uids: BlockUid[],
): Map<BlockUid, BlockPosition> {
  const rows = db.select(
    `WITH RECURSIVE anc(uid) AS (
       SELECT uid FROM blocks
        WHERE uid IN (SELECT value FROM json_each(?))
       UNION
       SELECT b.parent_uid FROM anc a JOIN blocks b ON b.uid = a.uid
        WHERE b.parent_uid IS NOT NULL
     )
     SELECT b.uid, b.parent_uid, b.order_idx, b.text
       FROM anc JOIN blocks b ON b.uid = anc.uid`,
    ["uid", "parent_uid", "order_idx", "text"], [JSON.stringify(uids)]);
  return new Map(rows.map((r) => [r.uid, [r.parent_uid, r.order_idx, r.text]]));
}

export function todosPayload(db: ReplicaDb, page: string | null,
                             status: TodoStatus): TodosPayload {
  const copies = new Set(db.select(
    `${CONFLICT_COPIES} SELECT uid FROM copies`, ["uid"],
    [CONFLICT_PAGE, HEADER_START]).map((r) => r.uid));
  const params = page === null ? [] : [canonicalTitle(db, page)];
  const rows = db.select(
    `SELECT b.uid, b.text, p.id AS page_id, p.title AS page_title,
            b.created_at, b.updated_at
       FROM blocks b JOIN pages p ON p.id = b.page_id
      WHERE instr(b.text, '{{') > 0
        ${page === null ? "" : "AND p.title = ?"}
      ORDER BY p.title, b.uid`,
    ["uid", "text", "page_id", "page_title", "created_at", "updated_at"],
    params)
    .filter((r) => {
      const state = todoOf(r.text)?.state;
      return state !== undefined && STATUS_STATES[status].includes(state)
        && !copies.has(r.uid);
    });
  const tree = fetchPositions(db, rows.map((r) => r.uid));
  const ranks = pageOrder(tree);
  const nesting = todoNesting(tree, ranks.keys());
  // every row is in the walk that ranked it
  const rank = (uid: BlockUid): number => ranks.get(uid) ?? 0;
  // mapped, not asserted -- see the note on PageRow in pages.ts
  const groups: TodoGroup[] = [];
  const index = new Map<PageId, TodoGroup>();
  for (const r of rows) {
    let group = index.get(r.page_id);
    if (!group) {
      group = { page_id: r.page_id, page_title: r.page_title, items: [] };
      index.set(r.page_id, group);
      groups.push(group);
    }
    group.items.push({ uid: r.uid, text: r.text, created_at: r.created_at,
                       updated_at: r.updated_at, ...nesting.get(r.uid) });
  }
  for (const group of groups) {
    group.items.sort((a, b) => rank(a.uid) - rank(b.uid));
  }
  return { groups, total: rows.length };
}
