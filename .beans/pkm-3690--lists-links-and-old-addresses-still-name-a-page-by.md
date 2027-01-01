---
# pkm-3690
title: Lists, links and old addresses still name a page by its old title after a rename elsewhere
status: todo
type: feature
priority: deferred
created_at: 2027-01-01T13:24:46Z
updated_at: 2027-01-01T13:52:22Z
---

An open page follows a rename made on another device. What only names the page does not, until it is next read:

- a list, a backlink or a search result on screen still shows the old title, and its link opens an empty or missing page
- an address kept from before, a bookmark or an earlier history entry, opens "not found"

The server keeps a record of where a title went (docs/architecture/write-path.md, Where a title went), which could answer both: a read of a title that is gone could name the one it has now. A page that has the old title since must win.

- [x] Decide whether an old address should lead to the new title: no
- [ ] Lists read again after a rename told by the feed


## Why it is deferred

Lists and queries here do not update live in general, so the real fix would be to make them live. Arthur is not sure that they want that. Take this up only if that is decided.

Old addresses: not wanted. Arthur never opens a page from a bookmark (decided 1 January 2027).
