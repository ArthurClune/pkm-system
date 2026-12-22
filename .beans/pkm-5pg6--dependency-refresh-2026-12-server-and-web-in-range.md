---
# pkm-5pg6
title: 'Dependency refresh 2026-12: server and web in-range bumps, jest-dom 8, and the open advisories'
status: completed
type: task
priority: normal
created_at: 2026-12-22T11:09:49Z
updated_at: 2026-12-22T12:03:02Z
parent: pkm-tcca
---

Routine refresh on one branch. pnpm audit before: 7 (cross-spawn critical/high via eslint, dompurify high/moderate via mermaid, terser moderate, minimatch low). picomatch, left open in pkm-tcca, is now clear.

- [x] uv lock --upgrade; pip-audit clean; pytest, pyrefly, ruff
- [x] web in-range bumps, @playwright/test and sqlite-wasm pins, jest-dom 8
- [x] transitive advisories cleared
- [x] fast-check 5: assessed, moved to pkm-maxr
- [x] pnpm verify, proptest, perf

## Summary of Changes

Server: uv lock --upgrade (fastapi 0.168, uvicorn 0.58, sse-starlette 4 through mcp, pyrefly 1.5 and the rest); pip-audit clean. Web: every in-range bump, sqlite-wasm 3.55.0-build1, jest-dom 8, @playwright/test 1.66.1 (Chromium 161); pnpm audit 7 to 0. mermaid stays 11.17.2 but now runs on dompurify 3.5.2, whose FORBID_TAGS and FORBID_ATTR checks are unchanged; the external-media probes fetch nothing.

Symptom fixed: replica-hot-journal.spec failed with 'sahpool tool install failed: TypeError: Failed to resolve module specifier "./sqlite3-bundler-friendly-...mjs"'. sqlite-wasm 3.55 splits its build across modules, and a relative import has no base in a blob URL; e2e/sahpool-tool.ts now links the modules itself. The app's own bundle was unaffected.

sqlite-wasm 3.55 also looks its wasm up in Cross-Origin Storage, by hash, where a browser has that API, and falls back to the normal fetch.

Deferred: fast-check 5 (pkm-maxr), mermaid 13 (pkm-s8c0), TypeScript 7 (pkm-tcca).

Gates: pytest 98% coverage, pnpm verify (7227 unit, 134 Playwright), proptest server 10 and web 250, perf backend unchanged, perf frontend one request fewer cold and warm. The frontend baseline was re-recorded at the merge base because the Chromium version changed.
