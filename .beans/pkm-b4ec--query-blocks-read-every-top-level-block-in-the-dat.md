---
# pkm-b4ec
title: Query blocks read every top-level block in the database
status: completed
type: bug
priority: normal
created_at: 2026-12-24T13:12:37Z
updated_at: 2026-12-24T13:29:22Z
---

Each {{query}} block costs about 14 ms of server time on a real-sized database (worst about 75 ms), most of it in badly planned SQL in server/src/pkm/server/query_records_db.py. It has been so since GET /api/query/records was added.

- The LEFT JOIN on a nested (refs JOIN pages) in _result_blocks makes SQLite build that join for every ref in the database.
- _page_attrs and the subquery in page_insert_points filter page_id IN (...) AND parent_uid IS NULL. With several pages SQLite picks the parent_uid index and walks every top-level block.

- [x] Two plain LEFT JOINs in _result_blocks
- [x] The page_id index is used in both page reads, with a comment saying why the unary + is there
- [x] A test that fails on the old query plans
- [x] Same results as before on a real-sized database

## Summary of Changes

- `_result_blocks` joins refs and pages with two plain LEFT JOINs, so each result's ref is looked up by its key.
- `_top_level_of` writes the "top-level blocks of these pages" condition for all three places that need it, with the unary `+` and the reason for it. The third is the outer read of `page_insert_points`: it changed to the parent_uid index from about 200 pages in one chunk.
- `test_records_reads_never_scan` and `test_records_page_reads_find_blocks_by_page` check the query plans for 1, 3 and 500 books. Five of the six cases fail on the old SQL; one page alone already used the page_id index.
- 309 distinct queries on a real-sized database gave identical results. Median 12.7 ms before, 0.4 ms after, for the server function without HTTP.
