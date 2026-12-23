---
# pkm-y9b2
title: 'e2e: the stale-build spec fails when a request is still in its route handler'
status: completed
type: bug
created_at: 2026-12-23T13:37:41Z
updated_at: 2026-12-23T13:37:41Z
---

Symptom: `e2e/stale-build.spec.ts` "a different build shows the banner" fails with `route.fulfill: Route is already handled!`, often when repeated alone and now and then in a full `pnpm verify`.

Cause: the test removed its API route with `page.unroute`, which answers requests still inside the handler; the handler's own `fulfill` then throws and ends the test. The app is not at fault.

## Summary of Changes

The spec uses `page.unrouteAll({ behavior: "wait" })`, which lets running handlers finish first. Repeated 60 times unchanged and 30 times with answers held back, all passing; before, most repeats failed.
