# PKM architecture overview

PKM is a single-user, self-hosted replacement for Roam Research: an
outliner-style notes app with daily notes, `[[page links]]`, backlinks,
full-text search, block references and locally hosted assets. It runs on a
Mac, is reached over Tailscale from other devices, and works fully offline
as an installable PWA.

This directory is the "get up to speed" layer. It describes the system as it
is. The system-wide *why* is in [Key decisions](#key-decisions); per-feature
designs and their rejected alternatives are in the specs under
[`docs/superpowers/specs/`](../superpowers/specs/), which are frozen at
approval and record the design as it was then.

| Doc | Read when you |
|---|---|
| this file | are new: the system picture, the core idea and the decisions behind it, the stack |
| [backend.md](backend.md) | change a route, the schema, a wire model, a generated artifact or config |
| [titles-and-refs.md](titles-and-refs.md) | change the ref grammar, how titles are canonicalised and looked up, or which titles are refused |
| [request-boundary.md](request-boundary.md) | change auth, the origin guard, body caps, deadlines, the login throttle or a hostile-input guard |
| [write-path.md](write-path.md) | change an op, planning, conflicts, the write lock or a page mutation |
| [sync-and-offline.md](sync-and-offline.md) | change how an edit travels from the editor to the server and back |
| [sync-recovery.md](sync-recovery.md) | change what happens when a sync hop fails: banners, repairs, resets |
| [frontend.md](frontend.md) | add a view, route or module to the SPA, or touch the API layer or assistant panel |
| [frontend-editor.md](frontend-editor.md) | change editing, keyboard handling, drag and drop or the outline sessions |
| [frontend-rendering.md](frontend-rendering.md) | change how block text becomes DOM |
| [styling.md](styling.md) | add a token, a control class or a stylesheet rule |
| [files-and-assets.md](files-and-assets.md) | touch uploads, image descriptions, `/api/local/` documents or GoodLinks copies |
| [import-export-and-backup.md](import-export-and-backup.md) | change the nightly backup, the markdown exports or the Roam importer |
| [cli-and-mcp.md](cli-and-mcp.md) | change the `pkm` CLI or an MCP tool |
| [assistant.md](assistant.md) | change the embedded LLM harness |
| [checks.md](checks.md) | add or answer a mechanical check: commit hooks, coverage, perf and property gates |
| [contracts/](contracts/) | change what a mechanism does in some case, or write a property model; each file holds the case tables of the doc it is named after |
| [cli.md](../cli.md) | run the `pkm` CLI or MCP server |
| [title-migration.md](../title-migration.md) | run the one-time title migration, or fix a title it cannot |
| [SECURITY.md](../SECURITY.md) | change what the app defends against, or answer a security question |
| [keyboard.md](../keyboard.md) | change a shortcut or how a user works with todos or tables; it is what `/help` renders |
| the beans: `beans list -S '<error text>'`, or grep `.beans/` | are chasing a symptom someone has seen before; a fixed bug's bean names the symptom, the cause and the section that now states the rule |

## System context

```mermaid
flowchart LR
    subgraph Devices
        A["Browser / PWA (desktop, iPad)<br/>React SPA + sqlite-wasm replica<br/>+ service worker"]
        CLI["pkm CLI / MCP server<br/>(LLM agents, scripts)"]
    end

    subgraph Mac["Mac (launchd services)"]
        TS["Tailscale Serve<br/>HTTPS :443"]
        S["FastAPI server :8974<br/>(loopback + Tailscale IP)"]
        AI["Assistant harness<br/>(Claude Agent SDK subprocess,<br/>one per conversation)"]
        DB[("pkm.sqlite3<br/>(WAL, FTS5)")]
        AS["assets/<br/>(content-addressed)"]
        BK["Nightly backup job<br/>snapshots + git markdown export"]
        IC["iCloud mirror job<br/>newest 30 snapshots,<br/>data/ as main + incrementals"]
    end

    A -- "HTTPS (tailnet)" --> TS --> S
    CLI -- "HTTP API + session cookie" --> S
    S -. "spawns (SSE chat)" .-> AI
    AI -- "pkm-mcp (stdio) → same HTTP API" --> S
    S --> DB
    S --> AS
    BK --> DB
    BK --> IC
    AS --> IC
    BK --> AS
```

The server is one process over one SQLite file and one assets directory.
Browser, CLI and MCP all speak the same HTTP API with the same session-cookie
auth. Block content changes go through `POST /api/ops`
([the write path](write-path.md)); pages, the sidebar and assets have their
own routes ([API reference](backend.md#http-api-reference)).
The embedded assistant is one more client: a harness subprocess per
conversation, confined to the
[`pkm-mcp` tools](cli-and-mcp.md#the-mcp-tool-surface), which call the same
API.

## Core idea

The server's SQLite is the single source of truth, and there are no CRDTs.
Browsers apply edits optimistically and send batches of block-level ops. A
trigger-based change journal plus a client cursor handles down-sync, and a
WebSocket only nudges. Conflicts resolve per block, last write wins, and the
losing text is kept as a `[[conflict]]` block. Each browser caches that state
offline in a sqlite-wasm replica, with a durable op queue for its edits.
Portability comes from a nightly plain-markdown export.
[sync-and-offline.md](sync-and-offline.md) has the protocol end to end.

## Key decisions

Two alternatives to the core idea were rejected. A client-side graph with
op-log sync, Roam's own architecture, is fast but means owning a sync protocol
and its data-loss modes. Markdown files plus an index, as Obsidian does it,
are portable, but files fit badly with stable block uids and live structural
edits. The [original design spec](../superpowers/specs/2026-07-08-roam-migration-pkm-design.md)
has the full trade-off.

| Decision | Why |
|---|---|
| Block text is stored as unmodified Roam-flavoured markdown; `refs` and the FTS index are derived from it | the durable data is always plain text |
| Block uids survive import, and daily pages keep Roam's ordinal titles (`July 8th, 2026`) | imported links and block refs keep resolving |
| Assets are content-addressed files outside SQLite | a backup is one database file plus one append-only directory |
| The UI never renders an unbounded list: backlinks paginate, unlinked refs compute on demand, the journal loads a few days at a time | rendering, not SQL, is the scale constraint; the target is 50k pages and 500k blocks |
| Sync is journal rows in the same SQLite file, a generation token and idempotent batch ids, with no vector clocks or merge machinery | sync stays debuggable; per-block last-write-wins is enough for one person |

Out of scope: multiple users, multiple graphs, full datalog queries and
encrypted blocks; the design spec gives the reasons. Some features stay
online-only:
[sync-and-offline.md § Online-only features](sync-and-offline.md#online-only-features)
lists them, and the
[offline design spec](../superpowers/specs/2026-07-12-offline-editing-design.md)
explains the deferral.

## Tech stack

| Layer | Choices |
|---|---|
| Backend | Python ≥ 3.12, FastAPI, Pydantic v2, raw `sqlite3` (WAL + FTS5, no ORM), uvicorn + `websockets`, `uv` (hatchling build) |
| Frontend | Versions in `web/package.json`; the choices it does not show (Vite and pnpm overrides, OPFS SQLite, lazy loading) are in [frontend.md](frontend.md#tech-stack) |
| Agent access | `pkm` CLI + `pkm-mcp` stdio server (httpx2; `MCPServer` from the `mcp` SDK) over the same HTTP API |
| Embedded assistant | Claude Agent SDK harness, server-side; SSE chat in the SPA |
| Ops | launchd services, Tailscale Serve (HTTPS) |

## Cross-cutting patterns

### Functional Core / Imperative Shell

Every runtime file declares itself Functional Core (pure logic) or
Imperative Shell (I/O) in a header comment;
[`AGENTS.md` § FCIS](../../AGENTS.md#fcis) has the rules and escape hatches.
On the web the boundary is machine-checked: `pnpm check:fcis`
(`web/tooling/fcis.ts`) fails on any Functional-Core → Shell or Mixed import,
type-only imports excepted. On the server it is convention plus review. In
the write path, for example, a pure planner (`ops_core.plan_op`) sits
between two thin shells ([write-path.md](write-path.md)).

### Shared grammar and parity fixtures

Roam-flavoured markdown (`[[links]]`, `#tags`, `Attr::`, `((block refs))`,
`{{[[query]]}}`, `{{TODO}}`) is parsed on both sides: `server/src/pkm/refs.py`
(the reference implementation, feeding the `refs` table) and
`web/src/grammar/scan.ts` (feeding rendering, autocomplete and the replica).
Both test suites replay the fixtures in `shared/fixtures/`, so the two parsers
cannot drift. The same technique pins the offline API shim to the real routes
and the replica schema to the server's DDL, and the server's response models
generate the TypeScript API types. Each artifact is checked in;
[backend.md](backend.md#generated-artifacts-and-parity-fixtures) names the
test that fails when it goes stale and what it pins.

## Deployment and development

Production is launchd services on this Mac under `$PKM_HOME` (default
`~/.config/pkm`), with Tailscale Serve terminating HTTPS in front of the
server on `127.0.0.1:8974`. [deploy/README.md](../../deploy/README.md) owns
the layout, install, update, backups and restore. `AGENTS.md` is the
contract for working in this repo.
