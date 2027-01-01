---
# pkm-ebvm
title: A second edit after another sync can keep a link under a title its page has left
status: scrapped
type: bug
priority: low
created_at: 2027-01-01T03:29:35Z
updated_at: 2027-01-01T10:24:51Z
---

A device's second edit of a block can leave a link under a title that its page
has left. The link makes an empty page again, or opens the next page to have
the title. No conflict copy is kept.

## Steps

1. A block reads `[[Aa]] k`. Device D reads it.
2. Rename Aa to Cc, and another page, Ee, to Bb. D syncs, with its draft open.
3. D sends `[[Aa]] k [[Bb]]`. The block reads `[[Cc]] k [[Bb]]`, which is right.
4. Rename Bb to Dd. D syncs again, its draft still open.
5. D sends `[[Aa]] k [[Bb]] x`, made on the text it sent in 3.

The block then reads `[[Cc]] k [[Bb]] x`; expected `[[Cc]] k [[Dd]] x`. The same
happens if Dd is deleted after 4, where plain text was due. With one `seen_seq`
on both edits it does not happen.

## Cause

The step that the first edit leaves says how old its text was (`base_seq`), and
not when its device had synced. No page was called Bb at that age, so the title
is looked up again from the second edit's `seen_seq`
(`replay_core._window_as_sent`), and the rename to Dd is before that.

It is an accepted limit: `docs/architecture/contracts/write-path.md`, How old a
text is. `props/test_page_links.LIMITS` has the history as "a title taken before
one sync and left before the next".

## A fix

- [ ] Find a rule that ends it. Keeping the sync's position on the step as well
      only moves the case one edit on
- [ ] Take the history out of `LIMITS`, and the row out of the contract

## Reasons for Scrapping

Accepted limit. No words are lost: a link ends on an empty page or on the next page of that name. It takes a draft held open through two syncs with a rename before each. Keeping one more position only moves the case one edit on. The contract has the row.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
