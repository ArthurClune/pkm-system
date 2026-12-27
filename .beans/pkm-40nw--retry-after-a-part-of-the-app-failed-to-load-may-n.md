---
# pkm-40nw
title: Retry after a part of the app failed to load may not be able to succeed
status: completed
type: bug
priority: normal
created_at: 2026-12-24T01:44:30Z
updated_at: 2026-12-27T00:58:52Z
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
too, the message offers "Reload the page" beside Retry, on the Help and Todos
pages and in the due strip. Only that press reloads: a reload loses what only
the tab holds, such as an unsent assistant message, and no guard knows of all
of it. If the server does not answer, the message says "Server unreachable."
and the page stays.

A plain reload was not enough for the due strip and the Todos page. Their
chunks have modulepreload links, and Safari keeps a failed one past the reload,
so the next import failed too, with no request. The press now fetches those
links before it reloads.

That can take up to 4 seconds. The button says "Reloading…" meanwhile, and
nothing reloads if the reader has left the part that failed by then.

Checked in the iPad simulator with the chunk blocked, then let through: Retry
failed and did not reload; the button then showed the Help page, the Todos page
and the due strip. With a plain reload the last two still failed.

Rule: docs/architecture/frontend-rendering.md, "Lazy renderers and their
caches". Specs: web/e2e/lazy-retry.spec.ts, web/src/cleanReload.test.ts. Parts
without a Retry (a query's results, the PDF viewer, the local file picker)
still need a reload in Safari after a failed load.
