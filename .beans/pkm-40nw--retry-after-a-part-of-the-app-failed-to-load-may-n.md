---
# pkm-40nw
title: Retry after a part of the app failed to load may not be able to succeed
status: todo
type: bug
priority: normal
created_at: 2026-12-24T01:44:30Z
updated_at: 2026-12-26T20:04:25Z
parent: pkm-1aqj
---

## Suspected symptom

The connection drops as a lazily loaded part is fetched. "Could not load what is due." or the page's own message shows with a Retry. With the connection back, Retry fails again until the page is reloaded.

Not checked in a browser. Chrome is thought to keep a failed module fetch, so that a second `import()` of the same address fails without a request.

## Where

`retry` in `web/src/components/lazyComponent.ts`, which every lazily loaded part uses.

- [ ] Check by hand in Chrome and Safari with the request blocked, then allowed
- [ ] If it holds, Retry reloads the page, or asks for the module at a new address

## Checked in Chromium (2026-12-26)

Retry already works there: with the Help chunk's request blocked and the service worker off, Retry after unblocking it loaded the page. Only Safari is left to check. If Retry works there too, scrap this bean.
