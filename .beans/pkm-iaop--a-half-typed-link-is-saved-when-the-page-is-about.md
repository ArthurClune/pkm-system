---
# pkm-iaop
title: A half-typed link is saved when the page is about to go but stays
status: in-progress
type: bug
priority: low
created_at: 2026-12-27T18:04:12Z
updated_at: 2026-12-29T15:45:55Z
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

If waiting text is kept in localStorage (option 2 of pkm-rbnt), a held draft could be kept there as text and not saved as a page until it is finished. Decide it with that design.

- [ ] Decide with pkm-rbnt
