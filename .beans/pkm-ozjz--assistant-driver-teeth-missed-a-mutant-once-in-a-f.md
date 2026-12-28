---
# pkm-ozjz
title: Assistant driver teeth missed a mutant once in a full web gate run
status: completed
type: bug
priority: normal
created_at: 2026-11-27T15:26:46Z
updated_at: 2026-12-28T04:40:15Z
---

Observed once in a full `proptest/check.sh web` run: driverTeeth.prop.ts failed with "the assistant driver property catches: New chat's abort never reaches the stream" (the mutant was not caught). The seed was not captured. The suite then passed 3 times alone and the full web gate passed on the next run, so it is either load-sensitive or seed-dependent.

- [x] Reproduce: run the full web gate with the log kept, or sweep PROPTEST_SEED over driverTeeth.prop.ts, until the miss recurs with a seed
- [x] Decide: a mutant that only some seeds catch needs its generator to draw the case more often, or a floor; a timing miss under load needs the suite's budget looked at

## Summary of Changes

Symptom: `the assistant driver property catches: New chat's abort never reaches the stream` failed once in a full web gate run. With PROPTEST_SEED=82 the message was `mutant caught, but not by one`: the mutant had not survived.

Cause: neither load nor rarity. The mutant fails about 0.17 to 0.26 of examples. A teeth run judged only the first failing example, and in a few per cent of those the old stream was already past its last word, so only the `abort` invariant fired. 55 of 2000 seeds (2.75%).

Fix: `assertMutantCaught` (`web/src/props/gate.ts`) goes on past an example only other invariants saw; no `catches` list changed. The rule is in docs/architecture/checks.md § Property gate.

Also found by measuring: the old-stream-event mutant failed only about 0.00056 of examples, about 1.4e-5 chance of surviving a full run. `driverArbitraries.ts` now starts one list in ten with a late-event scene (about 0.04 of examples now), and the driver property's floor for that label is raised so that losing the scene fails it.
