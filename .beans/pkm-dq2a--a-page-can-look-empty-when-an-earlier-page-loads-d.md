---
# pkm-dq2a
title: A page can look empty when an earlier page load's delete took its last line
status: todo
type: bug
created_at: 2026-12-28T16:26:16Z
updated_at: 2026-12-28T16:26:16Z
---

## Symptom

A page can show as empty although this tab has heard of a line that another device put on it. The gate says `empty: this tab knows of blocks on it`. It may not take a template meanwhile, and it is read again soon after.

Found by the page-read property, about once in 350,000 examples, and about once in 27,000 when every page starts with one line. It fails the same way before pkm-x25p.

## Repro

In `web/src/props/outline/pageReadHarness.tsx` (`runPageRead`): start with one line, `left` one `deleteSel` of it, and the steps `tell`, `elsewhere` (split row 0), `reach` false, `open` as a page, `hear`, `answer`. As a day of the journal it passes.

## Cause

A write that an earlier page load left names its blocks and no page. Here it deleted the page's only line, so neither the unread tree nor the replica's answer has the block, and `noteLeftovers` cannot tell that the write is on the page. The session then counts no write as waiting, and shows an empty offline answer, by the contract's row "the answer is offline; no write waits". The property's model counts the write, since this tab was told of it.

## To settle

- [ ] Whether the page should stay loading here, or the model should count only the writes a session can find. The contract's row is for the second; the reason given in frontend-editor.md, that a page would look empty while its blocks are there, is for the first
- [ ] The example as a unit test, if it is the product's to fix
- [ ] The page-read property is clean on one-line pages
