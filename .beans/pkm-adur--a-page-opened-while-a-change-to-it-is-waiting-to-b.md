---
# pkm-adur
title: 'A page opened while a change to it is waiting to be saved shows as empty: Click to start writing…'
status: completed
type: bug
priority: normal
created_at: 2026-12-23T22:15:40Z
updated_at: 2026-12-24T02:10:10Z
parent: pkm-1aqj
---

## Symptom

Tick a todo in a list, or edit a query-table cell, then open the page the block is on before the change reaches the server. The page shows none of its blocks, only "Click to start writing…". Online that lasts until the change is delivered; offline, until reconnect. A sidebar panel and a journal day do the same.

Text typed there went into a tree that was not the page's. A page with a template (a `Book/` or `Paper/` page) opened by following a link was worse: it was taken for empty, so its template was written into the page above its real blocks, with no typing.

## Cause

`transitionOutline` puts a read off while a write to the page waits, because the tree on screen may be newer than the read. A session that nothing had read had no tree to keep, so putting off its first read left it empty, yet marked as holding the page.

A server read cannot be shown with the waiting writes put on it, because nothing in it tells which of them it already holds. A create or a move applied twice shifts the lines after it twice, and one wrongly left out disappears or lands in the wrong place.

## Rule

`docs/architecture/frontend-editor.md` § Reading a page while a write to it waits; the cases are in `contracts/frontend-editor.md` § Per-title outline sessions.

- [x] Reproduce with the real view, session and write path, online and offline
- [x] The page shows its blocks with the waiting changes on them, read from the replica
- [x] A page with no source that holds the waiting changes shows as loading
- [x] No typing into an outline that has not loaded, and no template
- [x] A journal day whose read fails says so and can be tried again
- [x] Property suite with floors and mutants
- [x] Browser spec
- [x] Architecture docs

## Summary of Changes

- `OutlineState.tree` says whether the page was read. Until it is `current`, nobody holds the editor lease; until it was read at all, `peekOutlineSession` answers null and the page shows "Loading…".
- `readSource` says where to read such a page: the replica once it has stored every waiting write, else nowhere yet. `replicaFetch` (`api/client.ts`) asks the replica while connected, after a pull that it waits for only so long (pkm-n4lk).
- `transitionOutline` refuses an answer that may lack a write, and asks for another read.
- `props/outline/pageRead.prop.ts` with its mutants; `e2e/first-read.spec.ts`; `views/firstRead.test.tsx`.
