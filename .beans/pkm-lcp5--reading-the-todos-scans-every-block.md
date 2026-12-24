---
# pkm-lcp5
title: Reading the todos scans every block
status: completed
type: task
priority: normal
created_at: 2026-12-24T10:03:31Z
updated_at: 2026-12-24T10:50:36Z
parent: pkm-1aqj
---

## Finding

`/api/todos` looks at the text of every block to find the few that hold a todo. That scan is nearly the whole cost on a graph with few open todos, and does not depend on how many there are. Page order (`fetch_positions`) is the other cost. It grows with the number of open todos, and is next to nothing for a few dozen.

Median through the endpoint, both answers byte for byte the same:

| | Now | Index | Index and lighter walk |
|---|---|---|---|
| About 60,000 blocks, two dozen open todos | 21 ms | 3 ms | 3 ms |
| Perf fixture, 52,000 blocks, 1,484 open todos | 49 ms | not measured | 23 ms |

## Options

1. A partial index of the blocks that hold a todo marker. `instr(text, 'TODO') BETWEEN 3 AND 7`, and the same for DOING, WAITING and DONE, covers every form of the marker (`> `, `[[`). The query must repeat the predicate word for word, or SQLite does not use it. It builds in about 11 ms, takes a few KB, and 500 text updates take the same time with it.
2. No walk for a page with one listed todo, which has no order to find. The walk on the fixture goes from 21 to 8 ms.
3. A table of todos with state and date, kept by the write path. Faster still and could filter by date, but the marker's grammar would be in the write path, the rename, the import and the replica too.
4. The last answer kept in memory until the next write. The first read after each write still costs the scan.

1 and 2 together are recommended. 3 and 4 gain little after them.

Put the index in `SERVER_DDL`, not `BASE_DDL`: the replica's schema version is a hash of the base, so a change there makes every device download its copy again.

- [x] Index and query share one predicate, with a test that the plan uses the index
- [x] A test that the predicate covers every marker the parser takes
- [x] No walk for pages with one listed todo
- [x] Perf backend baseline

## Summary of Changes

Options 1 and 2. `todo.marker_sql` is the one predicate, used by the index (`schema.TODO_INDEX_DDL`) and the query (`routes_search.TODO_ROWS`); `init_db` replaces an index made for an earlier predicate. `grouping.uids_to_order` leaves out a page's only listed todo.

The index is not free for writes, as this bean first said: SQLite tests the predicate on the old and new text of each changed block. With the braces tested first, renaming a heavily linked page takes about 0.5 ms longer on 67 ms. Accepted.
