---
# pkm-9mlo
title: 'e2e: two specs act before the server holds what they typed'
status: completed
type: bug
created_at: 2026-12-26T23:55:23Z
updated_at: 2026-12-26T23:55:23Z
---

Two e2e specs acted on what they had typed before the server held it. Both failed only on some runs.

- [x] work-clusters: wait for the server to hold the text before asking for its answer
- [x] embeds: wait for the server to hold the text before the test ends
- [x] ownPage.ts: leave a scratch page before deleting it
- [x] code-edit-font, edit and pdf: the same for the pages they delete themselves

## Summary of Changes

**Clusters.** `work-clusters.spec.ts`, "offline, the page shows what the server would answer", failed with the `.work-pages a` count one more than expected (`Expected: 33, Received: 34`), in 7 of 20 repeats. The test waited for the first `POST /api/ops`, which only creates the empty block; the text goes in a second one. The clusters read takes its clock before it reads, so a text write that commits in between puts the page's change past the end of the window, and the server's answer leaves the page out. The test now waits until the server holds the text.

**Embeds.** `external-media.spec.ts` failed at `expect(external).toEqual([])`, listing the Bluesky embed's URLs. The write came from `embeds.spec.ts`, which ended while its text was still unsent. The write reached the server after the fixture had deleted the page, so the server kept it, correctly, under a `[[conflict]]` header on the day's page, and the specs that opened the journal next drew the embed. The test now waits for its text before it ends.

`docs/architecture/write-path.md` § Conflicts states the rule that keeps such a write.

**Other specs.** Many more ended with their typing unsent and left such notes, in repeated runs of `block-popup-position`, `due-strip`, `phone-keyboard`, `todo-due` and others. The `scratch` fixture now goes to `about:blank` before it deletes its pages, and so do the three specs that delete pages of their own. The header of `web/e2e/ownPage.ts` states the rule.

**What is left.** A write already sent when the browser leaves can still be handled after the delete, if the server stalls at that moment. One full run on a busy machine left one such note, and it happened in 22 of 60 tries with the server paused for 100 ms. Waiting for the answer to what was sent, before leaving, gave none in 60.

No product code changed.
