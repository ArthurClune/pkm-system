---
# pkm-iftq
title: Taking a link out can take out one that someone else typed in its place
status: todo
type: bug
priority: normal
created_at: 2027-01-01T04:22:22Z
updated_at: 2027-01-01T10:24:52Z
---

An edit that takes a link out can take out a link that someone else typed in
its place, with no conflict copy. Of the accepted limits of
docs/architecture/contracts/write-path.md, How old a text is, this is the one
where words are lost. It was so before the record of renames too.

## Steps

1. A block reads `[[Aa]] k`. Device D reads it and goes offline.
2. Aa is renamed Bb, so the block reads `[[Bb]] k`.
3. Someone types over it: `[[Aa]] k`, a link to a new page Aa.
4. D takes its link out and sends `k`, made on `[[Aa]] k`.

The block reads `k`. The link typed in 3 is gone, and no copy is kept.

## Cause

The block holds the very text that D's edit was made on, so the edit applies
cleanly. Its text links nothing, so no title it sends tells the two pages apart
(`replay_core.drops_typed_link`).

## A fix

It only adds copies. A title that the block links and the landed text does not,
and that an event outside the walk has moved or removed since the edit's text,
was typed since: keep the block's text.

- [ ] Count the needless copies it adds for one device on its own first; the
      property `own_edits_never_conflict` has to stay green with no wider
      allowance
- [ ] The contract's row and the history in props/test_page_links.py
