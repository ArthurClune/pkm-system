# Clusters on Current Work Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Current Work groups lately edited pages by the links between them.

**Architecture:** A pure core takes rows and returns the payload, in Python for the server and TypeScript for the offline replica, held together by `shim_parity.json`. A thin route reads the rows. The page, the CLI and the MCP tool show the one payload.

**Tech Stack:** FastAPI, pydantic, sqlite; React, react-router, sqlite-wasm; vitest, pytest, Playwright.

**Spec:** docs/superpowers/specs/2026-12-24-work-clusters-design.md

## Global Constraints

- Window `7`, `14` or `28` days, default `14`. `HUB_LINKS = 30`, `BULK_PAGES = 20`: more than, not at least.
- A bulk minute is `updated_at // 60000`, counted over every page, daily notes included.
- `/api/current-work` keeps its shape and takes no parameters.
- No real page title anywhere; the repo is public.
- FCIS pattern line in each file; comments at most 80 columns.

## Review Focus

1. A very large cluster (28 days): the walk is iterative, and every page is shown.
2. A page linking to itself only: not a cluster, listed in the rest.
3. A daily line in two clusters: shown under both, once in each.
4. A page whose bulk edit and own edit both fall in the window: listed, not counted as left out.
5. Switching the window quickly, or a resync, while a read is out: the late answer does not replace the newer one.

---

### Task 1: The rule and the route

**Files:** create `server/src/pkm/server/work_clusters.py` (core), `server/tests/test_work_clusters.py`; modify `contracts/responses.py`, `server/routes_pages.py`, `docs/architecture/backend.md`; regenerate `openapi.json`, `types.d.ts`.

**Interfaces, produces:**
- `WorkLine(uid: BlockUid, page_title: CanonicalTitle, text: str)`
- `WorkCluster(title: CanonicalTitle, pages: list[CurrentWorkPage], lines: list[WorkLine])`
- `WorkClustersPayload(days: Literal[7, 14, 28], clusters: list[WorkCluster], rest: list[CurrentWorkPage], bulk_pages: int)`
- core: `EditedBlock(uid, page_id, title, updated_at)`, `counted(blocks) -> list[EditedBlock]`, `build_clusters(days, blocks, links: Mapping[BlockUid, Set[PageId]], linked_from: Mapping[PageId, int], line_of: Mapping[BlockUid, tuple[BlockUid, str]]) -> WorkClustersPayload`

- [ ] Core tests, one per rule: two linked pages cluster; a chain of three is one; 30 linking pages join and 31 do not; 20 pages in a minute count and 21 do not; bulk-only pages are counted and absent; the name, each order and each tie; self-link; a line in two clusters; 3000 pages in a chain
- [ ] Run them: fail on import. Write the core; they pass
- [ ] Route tests: the window's lower bound is exclusive and its upper inclusive; `days=9` is 422; attribute refs do not join while tags do; a nested daily block brings its top-level line; daily notes do not count towards 30; auth; int64 clock extremes
- [ ] Write the route; pass. `uv run python -m pkm.regen`. API row in `backend.md`. Commit

### Task 2: The offline twin

**Files:** create `web/src/replica/localApi/workClusters.ts` and its test; modify `router.ts`, `parity.test.ts`, `server/src/pkm/server/shim_parity_dump.py`, `shared/fixtures/shim_parity.json`.

**Interfaces, produces:** `workClustersPayload(db: ReplicaDb, days: WorkDays, nowMs: number): WorkClustersPayload`

- [ ] Give the dump and `parity.test.ts` one clock (1752364800000, through `dependency_overrides[now_ms]`); seed a cluster of three with a daily line, a pair, a lone page and a bulk minute; cases `work_clusters` and `work_clusters_week`. Regenerate; the TypeScript side fails
- [ ] Write the twin and the router entry (`days` unknown is 422); parity passes. Commit

### Task 3: The page

**Files:** create `web/src/views/WorkClusters.tsx` and test, `web/src/views/currentWorkView.ts` (core: `viewOf(search: string): { view: "clusters" | "time"; days: WorkDays }`, `searchOf(view, days): string`) and test, `web/e2e/work-clusters.spec.ts`; modify `CurrentWork.tsx`, its test, `styles.css`.

- [ ] Tests: opens on clusters over 14 days; a click on "28 days" asks for `days=28` and the address holds it; "By time" shows today's sections; the rest, the empty text and the bulk line; an error; a late answer for the old window is dropped
- [ ] Write it: `role="group"` buttons with `aria-pressed`, block text through the app's inline renderer. Commit
- [ ] e2e: two linked pages made in the test appear in one cluster, online, and after going offline

### Task 4: CLI, MCP and the skill

**Files:** modify `client/api.py` (`work_clusters(days: WorkDays = 14)`), `render.py` (`render_clusters`, `render_clusters_bounded`), `cli/main.py`, `mcp/tools.py`, `mcp/names.py`, `assistant/policy.py`, `docs/cli.md`, `docs/architecture/cli-and-mcp.md`, `.claude/skills/pkm/SKILL.md`; tests beside the existing ones.

- [ ] Tests: the CLI's text and `--json`; `--days 9` refused; the MCP tool's text, and its cut at the budget; the assistant may call it unasked. Write; pass. Commit

### Task 5: Gates and review

- [ ] Server: pytest, pyrefly, ruff. Web: `pnpm verify`. `proptest/check.sh`, then `perf/check.sh`, each alone
- [ ] Real notes: compare the route's clusters with the check's script on a private copy; delete the copy
- [ ] The `verify` skill; a review of the whole branch on the strongest model; fix; merge
