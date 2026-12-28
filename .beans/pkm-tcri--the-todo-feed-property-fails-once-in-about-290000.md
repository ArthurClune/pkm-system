---
# pkm-tcri
title: 'The todo feed property fails once in about 290,000 examples: a todo under an old section line'
status: completed
type: bug
priority: normal
created_at: 2026-12-28T03:22:08Z
updated_at: 2026-12-28T03:45:17Z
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

- [x] Say in words what the user and the other device did, and which side is
      wrong: the feed or the model
- [x] A product fault: a failing unit test beside the code, then the fix. A
      wrong rule: corrected in `props/`, with the reason in the commit
- [x] The seed passes, and a longer search finds nothing else

## Summary of Changes

Symptom: `news-text: tuid-e is under plain 5, last typed as plain 3 (at the
end)`, from the todo feed property only. The model was wrong; the feed is
unchanged.

What happened in the run: another device typed "plain 3" on a line above a
todo. The list loaded with that text, but the news of it was slow. Here the
user typed "plain 5" over it, deleted the line, and made it again as plain
text. The server took all three, and the last was reported delivered first.
Then the news of "plain 3" came. The list went on showing "plain 5", which the
server took after "plain 3". The todo itself went with the delete, and the
next load took it off the list.

Cause: a batch that only creates plain blocks is one the feed never keeps, and
a report on it changes nothing (the batch table in
`docs/architecture/contracts/frontend.md`, The todo feed). The model
(`reported` in `props/todos/model.ts`) let that report cancel this tab's older
edits of the block, so it took the late news for the newest text.

- The model follows that row. The steps are a fixed test in `run.test.ts`,
  beside two faults put in the feed on the same path, both seen.
- The seed passes with and without its path at the commit that corrects the
  model. The next commit changes the draws, so from there the seed gives other
  examples: a block made again and reported first is now drawn often enough for
  a reach floor, and a mutant that strips the older edits is caught. Under the
  old model rule that mutant was never caught in 400,000 examples.
- 10.8 million examples on the result found nothing else.
