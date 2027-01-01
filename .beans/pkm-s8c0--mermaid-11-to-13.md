---
# pkm-s8c0
title: mermaid 11 to 13
status: todo
type: task
priority: deferred
created_at: 2026-12-22T11:29:46Z
updated_at: 2026-12-26T19:56:45Z
parent: pkm-tcca
---

13.0.0 (2026-12-16) is a rewrite: a DOM-free core with one package per diagram type, and ELK, math, icons and HTML labels as separate plugins. That removes what kept 12 out (12 bundles the ELK engine, over the mermaid and precache budgets), so 13 replaces 12 as the target.

Not taken in the 2026-12 refresh (pkm-5pg6): it was days old, and web/src/components/mermaidSafety.ts mirrors 11's sanitizers and config merging, so what a diagram may fetch has to be audited afresh. 11.17.2 runs on dompurify 3.5.2, which clears the open advisories, so nothing forces it.

- [ ] Wait for a 13.x point release
- [ ] Audit how 13 sanitizes labels, merges frontmatter config and reaches CSS; redo or retire each layer of mermaidSafety.ts
- [ ] external-media.spec's diagram probes fetch nothing
- [ ] The katex override is still needed, or goes
- [ ] Budgets and perf frontend

Re-checked 2027-01-01: 13.0.0 is still the only release, and `pnpm audit --prod` is clean. Still deferred.
