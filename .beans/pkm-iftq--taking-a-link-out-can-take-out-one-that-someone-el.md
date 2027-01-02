---
# pkm-iftq
title: Taking a link out can take out one that someone else typed in its place
status: completed
type: bug
priority: normal
created_at: 2027-01-01T04:22:22Z
updated_at: 2027-01-02T00:27:04Z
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
(`stale_text.drops_typed_link`).

## A fix

It only adds copies. A title that the block links and the landed text does not,
and that an event outside the walk has moved or removed since the edit's text,
was typed since: keep the block's text.

- [x] Count the needless copies it adds for one device on its own first; the
      property `own_edits_never_conflict` has to stay green with no wider
      allowance
- [x] The contract's row and the history in props/test_page_links.py


## Summary of Changes

**Seen as:** a device that had missed a rename or a page delete took a link
out. A link that someone else had typed there since, in the same words, went
too. The block read `k`, and no entry landed under a `[[conflict]]` header.

**Cause:** the block was in the very text the edit was made on, or one rename
on, so the edit applied cleanly. Only links that the edit still has were asked
about.

**Fix:** not the rule above. That one asks only whether an event outside the
walk was of the title, so a page that had the title before is enough, and a
person alone on their own devices gets needless copies. Each title the block
loses a link to is taken back, by the events inside the walk, to the names that
link can have had in the edit's text (`stale_text.may_be_typed_since`). The
block's text is kept if all the events lead one of those names elsewhere, or
delete its page.

Counted over random histories, on the code as built:

| Histories | Edits | Links lost, before and after | Needless copies for a device alone, before and after |
|---|---|---|---|
| one device, 15,000 | 37,148 | 0, 0 | 92, 94 |
| two devices of one person, 12,000 | 30,026 | 0, 0 | 34, 34 |
| someone else online, 24,000 | 46,656 | 236, 10 | 9, 9 |

Nine of the ten are the second limit below. In the other the block still links
that page. `own_edits_never_conflict` has no wider allowance.

**Limits that stay:** an edit with no `seen_seq` and no step in its walk, and a
draft kept open while its device syncs.

**Rule stated in:** docs/architecture/contracts/write-path.md, A link typed in
place of another. Its limits are in How old a text is, there.


**Deletes too:** a guarded delete asks the same function of every link that
goes, where an event came after its `seen_seq`. It did not ask where the hash
matched, so a link typed since in the same words went with no copy. Where the
hash differs the function replaces a simpler check, which kept more needless
copies. Stated in the contract's What a deleting device showed.
