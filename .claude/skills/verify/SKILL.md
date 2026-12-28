---
name: verify
description: Build, launch, and drive this app end-to-end to verify a change against the running UI
---

# Verifying pkm end-to-end

The server serves the built SPA from `web/dist`. `pnpm dev` proxies to 8974
(production on this machine) unless `PKM_API_PORT` points it at a scratch
server; never run it unset, and never point verification at 8974.

## Recipe

1. Build the SPA — **only if your diff touches `web/`** (check:
   `git diff --name-only main | grep '^web/'`): `cd web && pnpm build`.
   For server-only changes, skip the build: the server serves `web/dist` as
   static files and runs Python from source, so an existing dist built on this
   branch is already current. Rebuilding "to be safe" is never needed — a
   stale dist is only possible if `web/` changed since the last build.
2. Scratch data and config (data dir anywhere disposable). Seed the synthetic
   graph first, since the generator refuses to write over an existing
   database:

   ```bash
   cd server
   uv run python -m pkm.test_data.generate --out "$SCRATCH"
   uv run python -m pkm.server.setup --data-dir "$SCRATCH" \
     --password testpw --insecure-cookie --web-dist ../web/dist
   ```

   [test-data/README.md](../../../test-data/README.md) lists what the graph
   holds. Skip the generate line when the check needs an empty database.

   `--web-dist` is resolved **relative to the data dir**; when the data dir is
   outside the repo, patch `config.json` afterwards to set `web_dist` to the
   absolute path of `web/dist` (pathlib joins absolute paths correctly).
3. Run on a scratch port (NOT 8974 — prod launchd service owns it):

   ```bash
   uv run python -m pkm.server.run --data-dir "$SCRATCH" --port 8975 --host 127.0.0.1
   ```

4. Drive with agent-browser (`--session <name>` to isolate):
   - `/login` page → fill password `testpw`, click "log in".
   - Open a seeded page at `/page/<title>` (`Reading List` has every query
     view; `Formatting Lab` has tables and rendering). Today's journal starts
     empty: click its "Click to start writing…" to create blocks; typed text
     flushes to the server after ~500 ms debounce.
   - Block editing happens in a bare `<textarea>`; `press "Meta+a"` does NOT
     select-all in headless CDP — position the caret with
     `eval 'el.setSelectionRange(...)'` or repeated Backspace instead.
   - App shortcuts implemented as JS listeners (e.g. Cmd-U for search) DO fire
     via `press "Meta+u"`. Cmd-U is a toggle: it focuses the always-present
     top-bar search input (there is no search modal); pressed again it
     cancels and clears the query.

## Known selectors

Verified against the live app (2026-07-12). Drive the app with these —
they make discovery snapshots unnecessary for all routine checks.

| Surface | Element | Selector |
|---|---|---|
| Login | password input | `#pw` |
| Login | submit button | `form button` |
| Shell | sidebar container | `nav.left-nav` |
| Shell | sidebar toggle | `button.sidebar-toggle-button` |
| Journal | empty-day placeholder | `button.empty-page` |
| Journal | block editor (while editing) | `textarea.block-input` |
| Journal | rendered block | `div.block-text` |
| Journal | day section / block row | `section.journal-day` / `div.block-row` |
| Search | top-bar wrapper, holding field and results | `div.top-bar-search` |
| Search | input | `input.top-bar-search-input` |
| Search | results list | `ul.search-results` |
| Search | result row | `li.search-result` (+ `.selected` on the active row) |
| Outline | block context menu (click a block's `.bullet`) | `div.block-menu` |
| Outline | menu item | `button.block-menu-item` |

- No `data-testid` attributes exist anywhere; these class names are literal
  in `web/src` (not generated), so they're stable until someone renames them.
- A `li.search-result` row may be the synthetic `Create page "…"` row, not a
  hit; match highlighting is a `<mark>` inside `span.result-snippet`.
- To blur a block editor (turn `textarea.block-input` into `div.block-text`),
  focus another input — clicking static content doesn't reliably blur in
  headless CDP.
- If a selector here fails, the UI changed: re-derive it with a scoped
  `snapshot -s <parent>` and update this table in the same commit.

## Batch sessions: reuse, don't tear down

When verifying several changes in one session, steps 2–3 run **once**; each
subsequent check is reload-and-drive against the same environment:

- Keep the scratch server and the agent-browser session alive between checks.
  The server reads `web/dist` from disk per request, so a rebuild needs no
  restart. The first reload after it still boots the old bundle from the
  service worker's precache, and the page then reloads itself into the new
  one a few seconds later. Before you act or take a screenshot, wait until
  the page's `script[src*="app-assets/index-"]` is the one named in
  `web/dist/index.html`.
- Content created by earlier checks is an asset (search/autolink tests need
  something to find), not pollution. Recreate the data dir only when a change
  touches DB schema/migrations or the test specifically needs an empty DB.
- Kill the server and remove `$SCRATCH` once at the end of the batch.

## Reading results

- Drive and assert with the known selectors above: `fill`/`click`/`press`
  to act, `get text <sel>`, `is visible <sel>`, or
  `eval 'document.querySelector("<sel>")?.innerText'` to check. Routine
  checks need no snapshot at all.
- `snapshot` is for discovering UI the selector table doesn't cover (a new
  surface, an unexpected state). Scope it: `snapshot -s <sel>` for one
  subtree, or `-i -c` (interactive-only, compact) for page-level orientation.
  A bare full-page `snapshot` is a last resort, not a first look.
- `screenshot` is for visual assertions — layout, styling, drag affordances —
  where the pixels ARE the thing under test. One screenshot at the final
  verified state usually suffices; don't screenshot intermediate steps that a
  DOM read already confirms. Always pass an absolute path: a relative one
  resolves against the browser daemon's cwd, not the shell's, and still prints
  "Screenshot saved" — stray `*.png` files in the repo are the tell.

## Performance

Run `perf/check.sh` (from the repo root, in the worktree) when a piece of
major work is complete and before merge — not on every commit in a branch —
alongside the UI drive above; it's a separate gate, not a replacement for it.
It picks backend and/or frontend automatically from
the diff against `main`. The frontend side builds its own SPA and runs its
own throwaway server on port 8977 with its own fixture, so it never
conflicts with the scratch server this skill drives on 8975. Results land
in `perf/out/`.

What to do with each verdict: follow the `next:` lines it prints, and read
the Performance bullet in [AGENTS.md](../../../AGENTS.md#testing) for what
they cannot say.

## Gotchas

- Headless CDP cannot read the clipboard (`agent-browser clipboard read` is
  refused too). To assert what the app copied, replace
  `navigator.clipboard.writeText` in the page with a function that stores its
  argument on `window`, then read that. Use `localhost` or `127.0.0.1`: the
  clipboard API needs a secure context.
- A shortcut that macOS itself handles does not reproduce headless, so a pass
  here does not show that the keypress reaches the app.
- The headless tab occasionally resets to `about:blank` and drops cookies
  (daemon restart). Just reopen, log in again, and retry — check the server's
  request log to confirm whether the action under test actually fired before
  blaming the app.
- React state updates from synthetic events dispatched inside `eval` are not
  visible in the same eval — re-read the DOM after a short `wait`.
