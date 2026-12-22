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

- [x] uv lock --upgrade; pip-audit clean; pytest, pyrefly, ruff
- [x] web in-range bumps, @playwright/test and sqlite-wasm pins, jest-dom 8
- [x] transitive advisories cleared
- [x] fast-check 5: assessed, moved to pkm-maxr
- [ ] pnpm verify, proptest, perf
