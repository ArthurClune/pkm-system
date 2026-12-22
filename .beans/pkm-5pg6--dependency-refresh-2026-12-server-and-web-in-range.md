---
# pkm-5pg6
title: 'Dependency refresh 2026-12: server and web in-range bumps, jest-dom 8, and the open advisories'
status: in-progress
type: task
created_at: 2026-12-22T11:09:49Z
updated_at: 2026-12-22T11:09:49Z
parent: pkm-tcca
---

Routine refresh on one branch. pnpm audit before: 7 (cross-spawn critical/high via eslint, dompurify high/moderate via mermaid, terser moderate, minimatch low). picomatch, left open in pkm-tcca, is now clear.

- [ ] uv lock --upgrade; pip-audit clean; pytest, pyrefly, ruff
- [ ] web in-range bumps, @playwright/test and sqlite-wasm pins, jest-dom 8
- [ ] transitive advisories cleared
- [ ] fast-check 5
- [ ] pnpm verify, proptest, perf
