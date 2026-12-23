// pattern: Imperative Shell
// Offline /api/todos: the query of routes_search.py's `todos` over the
// replica, grouped as server grouping.group_todos groups it.

import type { PageId } from "../../api/brands";
import type { TodoGroup, TodosPayload,
              TodoStatus } from "../../api/payloads";
import type { TodoState } from "../../grammar/scan";
import { todoOf } from "../../grammar/todo";
import type { ReplicaDb } from "../db";
import { canonicalTitle } from "../meta";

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

export function todosPayload(db: ReplicaDb, page: string | null,
                             status: TodoStatus): TodosPayload {
  const params = [CONFLICT_PAGE, HEADER_START];
  if (page !== null) params.push(canonicalTitle(db, page));
  const rows = db.select(
    `${CONFLICT_COPIES}
     SELECT b.uid, b.text, p.id AS page_id, p.title AS page_title,
            b.created_at, b.updated_at
       FROM blocks b JOIN pages p ON p.id = b.page_id
      WHERE instr(b.text, '{{') > 0
        AND b.uid NOT IN (SELECT uid FROM copies)
        ${page === null ? "" : "AND p.title = ?"}
      ORDER BY p.title, b.uid`,
    ["uid", "text", "page_id", "page_title", "created_at", "updated_at"],
    params);
  // mapped, not asserted -- see the note on PageRow in pages.ts
  const groups: TodoGroup[] = [];
  const index = new Map<PageId, TodoGroup>();
  let total = 0;
  for (const r of rows) {
    const state = todoOf(r.text)?.state;
    if (state === undefined || !STATUS_STATES[status].includes(state)) {
      continue;
    }
    let group = index.get(r.page_id);
    if (!group) {
      group = { page_id: r.page_id, page_title: r.page_title, items: [] };
      index.set(r.page_id, group);
      groups.push(group);
    }
    group.items.push({ uid: r.uid, text: r.text, created_at: r.created_at,
                       updated_at: r.updated_at });
    total += 1;
  }
  return { groups, total };
}
