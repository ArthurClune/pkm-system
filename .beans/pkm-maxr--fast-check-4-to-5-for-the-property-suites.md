---
# pkm-maxr
title: fast-check 4 to 5 for the property suites
status: in-progress
type: task
priority: low
created_at: 2026-12-22T11:29:46Z
updated_at: 2026-12-22T12:40:29Z
parent: pkm-tcca
---

Left out of the 2026-12 refresh (pkm-5pg6): it is a migration, not a bump. Checked against 5.0.1:

- No default import: every file that imports it (68) needs `import * as fc`.
- interruptAfterTimeLimit, markInterruptAsFailure and timeout leave the runner parameters for plugins, and an interrupted run is no longer reported as failed. props/gate.ts, its budget report and the teeth routes are built on the 4.x behaviour.
- fc.asyncProperty is renamed fc.property, and asyncBeforeEach becomes the default beforeEach, so props/setup.ts's rule (a synchronous fc.property is refused) no longer exists.
- fc.assert and fc.sample become asynchronous. A synchronous test that does not await one passes without checking anything, so every call needs an await and something must enforce it (no-floating-promises over src).
- fcFilterCap.ts subclasses fc.Arbitrary and uses fc.Random and fc.Stream; shrink now returns an Iterator.

- [ ] Migrate the unit and property suites
- [ ] An un-awaited fc.assert or fc.sample fails lint
- [ ] Every gate's limit, budget report and teeth route shown to still fail
- [ ] pnpm verify, proptest web
