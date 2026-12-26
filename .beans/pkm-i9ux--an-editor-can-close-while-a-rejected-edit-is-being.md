---
# pkm-i9ux
title: An editor can close while a rejected edit is being repaired and another device adds its line
status: scrapped
type: bug
priority: low
created_at: 2026-12-24T05:28:23Z
updated_at: 2026-12-26T19:50:03Z
---

## Symptom

During the repair after a refused write, a line another device has just added disappears for one read and comes back. If it was being typed in, its editor closes: what was typed is saved, and later keystrokes go nowhere. Reproduced against a fake server. It needs all of it to happen within one page read, so it is very unlikely.

## Cause

A batch sends a repair round once at most, so that a device that keeps writing cannot hold the repair up. The next answer is taken even if it lacks the last batch (`outlineState.ts`, `repairEpochs.ts`).

## Checklist

- [ ] Replay the batches heard since the read was asked for onto the answer that is taken, or keep the edited block until the next read


## Reasons for Scrapping

Arthur's ruling, 2026-12-26: needs a refused write, its repair and another device's edit within one page read. What was typed before the editor closes is saved.
