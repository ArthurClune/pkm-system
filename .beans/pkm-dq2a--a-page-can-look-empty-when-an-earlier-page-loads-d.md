---
# pkm-dq2a
title: A page can look empty when an earlier page load's delete took its last line
status: completed
type: bug
priority: normal
created_at: 2026-12-28T16:26:16Z
updated_at: 2027-01-01T21:09:54Z
---

## Symptom

A page can show as empty although this tab has heard of a line that another device put on it. The gate says `empty: this tab knows of blocks on it`. It may not take a template meanwhile, and it is read again soon after.

Found by the page-read property, about once in 350,000 examples, and about once in 27,000 when every page starts with one line. It fails the same way before pkm-x25p.

## Repro

In `web/src/props/outline/pageReadHarness.tsx` (`runPageRead`): start with one line, `left` one `deleteSel` of it, and the steps `tell`, `elsewhere` (split row 0), `reach` false, `open` as a page, `hear`, `answer`. As a day of the journal it passes.

## Cause

A write that an earlier page load left names its blocks and no page. Here it deleted the page's only line, so neither the unread tree nor the replica's answer has the block, and `noteLeftovers` cannot tell that the write is on the page. The session then counts no write as waiting, and shows an empty offline answer, by the contract's row "the answer is offline; no write waits". The property's model counts the write, since this tab was told of it.

## To settle

- [x] Whether the page should stay loading here, or the model should count only the writes a session can find. The contract's row is for the second; the reason given in frontend-editor.md, that a page would look empty while its blocks are there, is for the first
- [x] The example as a unit test, if it is the product's to fix
- [x] The page-read property is clean on one-line pages

## Summary of Changes

**What a person would see.** With the server out of reach, a page opened with
"Click to start writing…" on it although another device had put a line there
and this tab had heard of it. It was no flash: it stayed until the server could
be reached again, offline included, and the page could be typed in. No template
went on it and nothing typed was lost. A day of the journal did the same; the
property's model missed that, because it forgot what a journal hears before it
has the day.

**Cause.** As above: a delete left by an earlier page load names only a block
that is gone, so the session counted no write as waiting and took the replica's
empty answer for the last word. The same page also looked empty if the batch came
between that answer and the mounting of its outline, where a batch is not
applied.

**Settled.** The page stays loading. When an offline answer is empty and the tab
knows of a block, every write an earlier page load left counts as one of the
page's (`mayBeEmptied`), so its delivery, refusal or loss ends the wait. A batch
that comes before the outline mounts on an empty page the replica gave makes the
page unread again.

**Not changed.** With no write waiting at all, an offline empty answer is still
shown, by the contract's row for it: no delivery would end the wait.

The rule is in docs/architecture/frontend-editor.md, "When the replica is
behind", and the cases in docs/architecture/contracts/frontend-editor.md,
"Per-title outline sessions".
