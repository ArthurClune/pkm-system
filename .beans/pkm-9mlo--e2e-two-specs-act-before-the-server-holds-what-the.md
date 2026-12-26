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
- [x] ownPage.ts: say that a test which types waits for its text

## Summary of Changes

**Clusters.** `work-clusters.spec.ts`, "offline, the page shows what the server would answer", failed with the `.work-pages a` count one more than expected (`Expected: 33, Received: 34`), in 7 of 20 repeats. The test waited for the first `POST /api/ops`, which only creates the empty block; the text goes in a second one. The clusters read takes its clock before it reads, so a text write that commits in between puts the page's change past the end of the window, and the server's answer leaves the page out. The test now waits until the server holds the text.

**Embeds.** `external-media.spec.ts` failed at `expect(external).toEqual([])`, listing the Bluesky embed's URLs. The write came from `embeds.spec.ts`, which ended while its text was still unsent. The write reached the server after the fixture had deleted the page, so the server kept it, correctly, under a `[[conflict]]` header on the day's page, and the specs that opened the journal next drew the embed. The test now waits for its text before it ends.

`docs/architecture/write-path.md` § Conflicts states the rule that keeps such a write. The header of `web/e2e/ownPage.ts` states what a test must do about it. No product code changed.
