---
# pkm-ym5x
title: The undo property covers a page that an outline shows
status: todo
type: task
priority: low
created_at: 2026-12-27T19:09:22Z
updated_at: 2026-12-27T19:09:22Z
parent: pkm-1aqj
---

`web/src/props/outline/undo.prop.ts` replays edits only on a page that no
outline shows. There a replay reads the page first and is planned on that read.
With an outline open, a replay is planned on the session's tree, which changes
under it as writes are delivered and other devices' writes come in. Unit and
browser tests cover that path, and no property does.

- [ ] The harness can have an outline session open for the page, and open or
      close it between steps
- [ ] The same model judges the result (`undoModel.ts`), with a label and a
      floor for a replay on an open outline
- [ ] A mutant that only an open outline shows is caught
