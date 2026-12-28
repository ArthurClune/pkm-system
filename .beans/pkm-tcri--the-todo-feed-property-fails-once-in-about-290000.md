---
# pkm-tcri
title: 'The todo feed property fails once in about 290,000 examples: a todo under an old section line'
status: in-progress
type: bug
priority: normal
created_at: 2026-12-28T03:22:08Z
updated_at: 2026-12-28T03:24:00Z
---

Observed: a todo in the list can stand under the wrong text of its section
line. Found by the todo feed property (`web/src/props/todos/feed.prop.ts`),
once in about 290,000 examples, so the gate fails on it now and then. Whether
the app or the model is wrong is not known yet.

    news-text: tuid-e is under plain 5, last typed as plain 3 (at the end)

The shrunk steps:

    left    create, page 0
    start; arrive; ack 0
    remote  text pick 3; delete pick 0
    answer 0 ok
    local   text pick 9 (titled)
    local   delete pick 9; create TODO, page 0 (titled)
    arrive
    local   again pick 0
    arrive; arrive; ack 2

    proptest/check.sh web --seed 505305360 --path '289506:4:0:1:14:19:23:24:24:24:24:32:32:32:32:32:35:36:42:50:56:56:65:76:23:73:73:54' --file todos/feed.prop.ts

- [ ] Say in words what the user and the other device did, and which side is
      wrong: the feed or the model
- [ ] A product fault: a failing unit test beside the code, then the fix. A
      wrong rule: corrected in `props/`, with the reason in the commit
- [ ] The seed passes, and a longer search finds nothing else
