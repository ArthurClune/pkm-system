---
# pkm-iaop
title: A half-typed link is saved when the page is about to go but stays
status: completed
type: bug
priority: low
created_at: 2026-12-27T18:04:12Z
updated_at: 2026-12-29T20:13:09Z
---

## Symptom

With the caret inside a half-typed `[[Half ti`, something makes the browser say the page is about to go, and then it stays. The half title is saved, so a page called "Half ti" appears, and there is one more undo step. The line itself is unharmed, and typing carries on inside the brackets. A half-typed `#tag` does the same.

It takes one of these while the text box keeps the focus:

- a mailto: link or a download is opened from the keyboard or by script. A mouse click moves the focus first, and the half title was always saved then
- the browser asks about another draft that could not be saved, and the person chooses to stay

## Cause

`useOutline.ts` saves the pending draft at `beforeunload`, held or not. That event also fires when the page then stays, and nothing in it says which.

## Why the two simple fixes are worse

- Ask instead of saving. A `#tag` at the end of a line is held for as long as the caret stays there, so every reload from such a line would ask, with nothing at risk.
- Save only when the page really goes (`visibilitychange` or `pagehide`). That is what the app did before pkm-sp63, and Firefox then lost a draft in 12 of 12 reloads.

Waiting text is now kept in localStorage (option 2 of pkm-rbnt), so a held draft is kept there as text, and not saved as a page until it is finished.

- [x] Decide with pkm-rbnt

## Summary of Changes

**Symptom.** A page named after a half-typed link, such as "Half ti", appeared when the browser said that the page was about to go and it then stayed.

**Cause.** `beforeunload` flushed the pending draft, held or not, and that event also fires when the page stays.

**Settled.** `beforeunload` no longer flushes a draft that has a copy on the device. If the page stays, the draft is still a draft. If it goes, the next page load sends the text, half-typed link included, since a stray page is better than lost words. A draft whose copy could not be written still follows the old rule. So does hiding the tab, which flushes a half-typed link as before.

**Evidence.** A browser test in Chromium has the caret in a half-typed link and dismisses the browser's question: no page is made. It was not tried in Firefox.

**Rule.** `docs/architecture/frontend-editor.md` § When a draft flushes, and `docs/architecture/contracts/frontend-editor.md` § Drafts and commit points.
