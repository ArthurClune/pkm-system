---
# pkm-6lxk
title: A redone delete takes another device's word that a notice's Undo had just put back, with no copy
status: completed
type: bug
priority: low
created_at: 2027-01-01T13:24:45Z
updated_at: 2027-01-01T16:17:03Z
---

The undo property fails now and then, on `main` as it was before the page-rename work too, with

    copy: none of [{"id":3,"under":2,"key":0,"text":"n1a x2"}]

Found at one in some 20 unseeded runs of 50,000 examples, so the gate will stop a merge for it now and then.

## The least example

No replica. Each line is a step of `web/src/props/outline/undoRun.ts`:

    {"t":"make","block":0,"stored":false}
    {"t":"deliver"}
    {"t":"other","block":0,"at":1,"how":"swap"}
    {"t":"write","block":0,"at":3,"how":"swap","stored":false}
    {"t":"remove","block":0,"stored":false}
    {"t":"undo"}
    {"t":"redo"}
    {"t":"deliver"}
    {"t":"deliver"}
    {"t":"answer","late":true}
    {"t":"unwrite","stored":false}

In words: this tab makes a block, and another device changes a word of it. A write here that the history does not have changes that word again. The block is deleted here, the delete undone and made again, and the Undo of the write's notice is pressed while those wait. The word is the other device's, the redone delete takes it, and the server keeps no copy.

## Met again

On `main` without the page-rename work, at seed 28, 1 of 30 seeds:

    proptest/check.sh web --seed 28 --path '15154:3:1:5:4:5:10:10:3:2:15:15:15:4:14:15:20:20:21:21:27:25:29:28:31:31:37:40:40:40:43:34' --file outline/undo.prop.ts

It has the same parts, in 18 steps. That it is the same fault is likely but not shown.

## To decide

Whether a copy is owed. This tab took the word out itself and put it back itself by the notice's Undo, so its user has seen it. The model clears that debt for a word whose return was refused, and for one another device deleted (`owed` in `undoRun.ts`), and may lack this third case. If a copy is owed, the product is wrong: see `copy_unless` in docs/architecture/write-path.md.

- [x] Say which of the two it is
- [x] Fix the product with the example as a unit test, or the model with the reason in the commit

## Summary of Changes

Symptom: the undo property fails now and then with
`copy: none of [{"id":3,"under":2,"key":0,"text":"n1a x2"}]`.

The model was wrong; the app is unchanged. This tab had replaced the other
device's word and then put it back itself, so its user had it on screen both
times. `placed_by` in docs/architecture/contracts/write-path.md, Block authors,
says that the redo of a delete then owes no copy. The model cleared that debt
only while the word's return was refused, and owed it again once the return
arrived.

Both sightings are this one fault. It needs no race: the word put back first,
and the delete made again after, was judged wrong too. So was a third way,
where an undo put the word back and the redo of that was refused.

`putBack` in undoRun.ts replaces `refusedBack`: no copy is owed of a word that
this tab cut and put back, until another device writes in its block. The undo of
a block's making still owes one. A scene reaches both sides of the rule, each
with a floor, and a mutant keeps a needless copy. The reason is now in
docs/architecture/write-path.md, Block authors.

One order is open to argument, and was left as the contract has it. When the
redo is pressed first and the notice's Undo while that redo still waits for its
page, the word comes back and goes with the block. Had the redo been sent
already, the put-back text would land on the daily note as an edit to a deleted
block.
