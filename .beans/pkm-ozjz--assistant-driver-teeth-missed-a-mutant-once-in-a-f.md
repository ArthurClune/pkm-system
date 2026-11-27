---
# pkm-ozjz
title: Assistant driver teeth missed a mutant once in a full web gate run
status: todo
type: bug
created_at: 2026-11-27T15:26:46Z
updated_at: 2026-11-27T15:26:46Z
---

Observed once in a full `proptest/check.sh web` run: driverTeeth.prop.ts failed with "the assistant driver property catches: New chat's abort never reaches the stream" (the mutant was not caught). The seed was not captured. The suite then passed 3 times alone and the full web gate passed on the next run, so it is either load-sensitive or seed-dependent.

- [ ] Reproduce: run the full web gate with the log kept, or sweep PROPTEST_SEED over driverTeeth.prop.ts, until the miss recurs with a seed
- [ ] Decide: a mutant that only some seeds catch needs its generator to draw the case more often, or a floor; a timing miss under load needs the suite's budget looked at
