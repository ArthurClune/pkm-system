---
# pkm-bqew
title: 'A stale link to a deleted page whose last name has :: makes a page of its first words'
status: scrapped
type: bug
priority: low
created_at: 2027-01-01T04:22:22Z
updated_at: 2027-01-01T10:24:51Z
---

A page's last name can hold `::`, such as `a:: b`. Once it is deleted, a stale
edit that starts with a link to it lands as plain text that reads as an
attribute, and makes an empty page `a`.

## Steps

1. A device syncs. Elsewhere, page Pp is renamed `a:: b` (the title check
   allows it) and then deleted. The delete is refused while a block links the
   page, with reason `attribute`, so that link has to go first.
2. The device, which has seen neither, sends a new line `[[Pp]] v`.

The line lands as `a:: b v`, and the page `a` is made. Expected: text that
links nothing. No words are lost.

## Cause

`link_moves.move_links` writes the last name of a page that is gone in place of
the link. It fences a leading attribute of the text sent
(`unlink.defuse_attribute`), and does not look at one that the name itself
makes.

## A fix

- [ ] Fence or leave as sent where the plain name would start an attribute, as
      is done for a name that holds a backtick; a row in
      docs/architecture/contracts/write-path.md, Links in a stale batch
- [ ] Or refuse a title with `::` in a rename. Pages that have one already stay

## Reasons for Scrapping

Accepted limit. No words are lost: an empty page is made. It takes a page renamed to a name that holds `::`, then deleted, and an old edit that starts with a link to it.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
