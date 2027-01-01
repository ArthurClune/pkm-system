---
# pkm-kadk
title: A link formed where a copy joins a text can open another page
status: scrapped
type: bug
priority: low
created_at: 2026-12-31T18:14:12Z
updated_at: 2027-01-01T10:24:51Z
---

A stale edit can hold a `((ref))` inside a link's brackets, to a block whose
page was deleted since. The block's text goes in as a copy, and a link forms
where it joins the brackets. If the text has another link that by then has the
same title, the formed link is not moved with its page. When another page has
taken that title, the link opens that page, and no conflict copy is kept.

It takes a `((ref))` typed inside brackets, a rename and a title used again,
so it is rare. It is an accepted limit:
`docs/architecture/contracts/write-path.md`, How old a text is.

## Cause

`replay_core` moves links by title. A formed link is told apart from the
text's own by its title alone, so one that shares a title with another link
reads as already moved.

## A fix

- [ ] Move links by their place in the text, and not by title
- [ ] The property has to draw a `((ref))` inside brackets before it can
      check this; no strategy does today
- [ ] Turn `test_a_link_formed_beside_one_of_its_title_is_not_moved` round

## Reasons for Scrapping

Accepted limit. No words are lost. It takes a `((ref))` typed inside link brackets, a rename and a title used again. The contract's How old a text is has the row.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
