---
# pkm-7sv6
title: Editors report to a neutral module, not to the due strip
status: scrapped
type: task
priority: low
created_at: 2026-12-24T01:44:30Z
updated_at: 2026-12-26T19:50:03Z
parent: pkm-1aqj
---

`BlockInput.tsx` and `CellTextarea.tsx` import `editorGone` from `todos/useStripHold.ts`, and the strip finds an editor by its class name (`EDITOR` there). So the editors depend on the todos feature, and a new kind of editor has to follow a rule that only docs/architecture/frontend.md states.

A module of its own that editors report to and the strip reads would make the rule one hook to call. Worth doing when there is a third kind of editor.

- [ ] A hook that an editor calls, and nothing in the editors that names the strip
- [ ] The rule in docs/architecture/frontend.md goes, or names the hook


## Reasons for Scrapping

Arthur's ruling, 2026-12-26: worth doing only when there is a third kind of editor.
