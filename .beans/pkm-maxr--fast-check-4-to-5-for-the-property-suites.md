---
# pkm-maxr
title: fast-check 4 to 5 for the property suites
status: completed
type: task
priority: low
created_at: 2026-12-22T11:29:46Z
updated_at: 2026-12-22T13:21:07Z
parent: pkm-tcca
---

Left out of the 2026-12 refresh (pkm-5pg6): it is a migration, not a bump. Checked against 5.0.1:

- No default import: every file that imports it (68) needs `import * as fc`.
- interruptAfterTimeLimit, markInterruptAsFailure and timeout leave the runner parameters for plugins, and an interrupted run is no longer reported as failed. props/gate.ts, its budget report and the teeth routes are built on the 4.x behaviour.
- fc.asyncProperty is renamed fc.property, and asyncBeforeEach becomes the default beforeEach, so props/setup.ts's rule (a synchronous fc.property is refused) no longer exists.
- fc.assert and fc.sample become asynchronous. A synchronous test that does not await one passes without checking anything, so every call needs an await and something must enforce it (no-floating-promises over src).
- fcFilterCap.ts subclasses fc.Arbitrary and uses fc.Random and fc.Stream; shrink now returns an Iterator.

- [x] Migrate the unit and property suites
- [x] An un-awaited fc.assert or fc.sample fails lint
- [x] Every gate's limit, budget report and teeth route shown to still fail
- [x] pnpm verify, proptest web

## Summary of Changes

fast-check 5.0.1. The same seed draws the same values as 4.11, so the parity
fixtures and reach floors are unchanged.

- `fc.check` is gone as well: `props/runDetails.ts` collects how a run ended,
  and the gate judges `failed` before `interrupted`. Too many skipped examples
  now also sets `interrupted`, and a run cut off inside its first example is
  no longer `failed`.
- `props/gate.test.ts` pins what the gate reports for each ending. On 4.x a
  mutant whose first example outlasted the limit read as "caught by a thrown
  error"; it now reads as surviving.
- The give-way hook is a global `beforeEach` plugin. It runs for synchronous
  predicates too, so the rule against a synchronous `fc.property` is gone.
- `repo/fc-awaited` requires `await fc.assert(...)` (and sample, statistics)
  at the call; `no-floating-promises` misses `void`, a stored promise and one
  returned into an expect. Neither follows an async helper to its caller.
- Red-checked by hand: the give-way hook, and the ops clean run's limit.

The gate run found pkm-xsl3, a wrong property already on `main`, fixed in its
own branch and merged here.
