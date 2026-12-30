---
# pkm-fk7m
title: A late claim holds a dead page load's lock while its queue waits for a barrier
status: todo
type: bug
priority: low
created_at: 2026-12-30T01:19:40Z
updated_at: 2026-12-30T01:19:40Z
---

An open tab that hears of another's kept text waits in line for that tab's Web Lock. When the other tab is reloaded, the waiting one is granted the lock first. If its queue is held just then (`startup`, `poison` or `recovery`, a snapshot on a slow connection for one), `putBackLate` waits for the release with the lock held. The page that was reloaded is refused it, starts without its own text, and neither shows nor sends it until the other tab's barrier lifts.

No text is lost. A user who types the line again gets the older text on the line and the newer in a conflict copy.

Direction: give the claim back while a barrier is held, and ask for the lock again when it lifts. `Claim.release()` forbids a second ask today, so the store needs a release that allows one.

`docs/architecture/contracts/sync-recovery.md` § Putting it back states today's rule.

- [ ] Give the claim back when `lateMustWait`, and ask again at the release
- [ ] A claim given back and taken by the reloaded page is not taken twice
- [ ] The queue and unstored property models: the lock is free while a barrier is held
