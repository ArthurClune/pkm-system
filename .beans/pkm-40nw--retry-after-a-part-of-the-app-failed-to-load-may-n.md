---
# pkm-40nw
title: Retry after a part of the app failed to load may not be able to succeed
status: completed
type: bug
priority: normal
created_at: 2026-12-24T01:44:30Z
updated_at: 2026-12-26T23:39:06Z
parent: pkm-1aqj
---

## Suspected symptom

The connection drops as a lazily loaded part is fetched. "Could not load what is due." or the page's own message shows with a Retry. With the connection back, Retry fails again until the page is reloaded.

Not checked in a browser. Chrome is thought to keep a failed module fetch, so that a second `import()` of the same address fails without a request.

## Where

`retry` in `web/src/components/lazyComponent.ts`, which every lazily loaded part uses.

- [x] Check by hand in Chrome and Safari with the request blocked, then allowed
- [x] If it holds, Retry reloads the page, or asks for the module at a new address

## Checked in Chromium (2026-12-26)

Retry already works there: with the Help chunk's request blocked and the service worker off, Retry after unblocking it loaded the page. Only Safari is left to check. If Retry works there too, scrap this bean.

## Checked in Safari (iPadOS 26.5 simulator)

It holds there. With the Help chunk blocked, by a dropped connection or by a
404, and no service worker, the page says "Could not load the page: TypeError:
Importing a module script failed." Retry then never sends a request, blocked or
not, so it fails until the page is reloaded.

## Summary of Changes

Cause: Safari keeps a failed module and fails each later import() of the same
address without asking for it.

Retry still loads the chunk again, which is enough in Chromium. If that fails
too, it reloads the page, but only when /healthz answers, nothing is being
typed and no beforeunload guard has anything to lose; otherwise the message
shows again. A new address for the module was not used: a chunk it imports
would still be kept as failed under its own address.

Checked in the same simulator: offline, Retry leaves the page where it is; with
the server back, one Retry shows the Help page.

Rule: docs/architecture/frontend-rendering.md, "Lazy renderers and their
caches". Specs: web/e2e/lazy-retry.spec.ts. Parts without a Retry (a query's
results, the PDF viewer, the local file picker) still need a reload in Safari
after a failed load.
