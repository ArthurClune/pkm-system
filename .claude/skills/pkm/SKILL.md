---
name: pkm
description: Use when reading or writing PKM content from a session — pages, blocks, daily notes/journal, TODOs, backlinks, search, uploads, tables — or when tempted to query pkm.sqlite3, curl /api endpoints, mint session cookies by hand, or read web/src to work out how block text renders
---

# Driving the PKM with the pkm CLI

All PKM reads and writes go through the `pkm` CLI (or the `pkm` MCP tools
when connected — same verbs, same login). Never copy or open `pkm.sqlite3`,
never hand-curl `/api/...`, never sign a `pkm_session` cookie yourself. If
the CLI can't do something, surface that to your partner instead.

One exception: when you are debugging PKM itself (lost text, a sync or schema
fault), you may read a copy of the database. Copy `pkm.sqlite3` and its `-wal`
to the scratchpad, query the copy, and say that you are doing it. Never open
the live file.

## Invocation and auth

`pkm` is not on PATH. From the repo root:

    uv run --project server pkm <verb> ...     # or: cd server && uv run pkm ...

Auth comes from `~/.config/pkm-cli/config.json` (override the path with
`PKM_CLI_CONFIG`; point one call at another server with `PKM_URL`). A login
normally already exists — just run your verb; only think about auth on a 401.

On a 401: `uv run pkm login --url http://127.0.0.1:8974` — but it prompts
for a password only your partner knows (`--password-stdin` exists for
scripts *they* drive). **Stop and ask them to run login.** Do not mint
tokens, sign cookies, or read the DB as a workaround.

## Read verbs (all take `--json`, minified single-line)

    pkm get "Page Title" | today | yesterday | tomorrow | <uid>
    pkm get today --uids          # ^uid markers — fetch these before updating
    pkm get "Page" --resolve-refs # inline ((uid)) refs as "text" ((uid)), cycle-safe
    pkm get "Page" --section "## H" [--depth N]   # subtree only (pages only); --depth also clips uid targets
    pkm get "Page" --section "H"   # bare = that text at ANY level; "## H" = H2 only
    pkm search "term" [--limit N]  # default limit 10
    pkm search "term" --exact      # whole-word match, no prefix wildcard
    pkm search "term" --compact    # titles + "[page] ^uid" only, no snippets
    pkm refs "Page Title"                    # backlinks
    pkm query "{and: [[A]] [[B]]}"           # structured {and:/or:/not:}
    pkm query "{and: [[A]] [[B]]}" --expand  # one-hop: [[X]] also matches via a page X's own blocks reference
    pkm todos [-p "Page"] [--due WHEN] [--topic NAME] [--status S]   # default: every todo not done
    pkm changed [today|yesterday|YYYY-MM-DD] [--since X] [--until Y] [-p "Page"]
    pkm current-work [--days 7|14|28]        # pages edited lately, in clusters that link to each other
    pkm local check                 # /api/local/ links whose file is missing or unreadable on the host
    pkm goodlinks check             # /api/goodlinks/ links GoodLinks no longer has

A `query` with `total: 0` also returns `ref_counts` per operand; the
rendered output prints "per-ref block counts: ..." so you can tell a typo'd
operand from operands that just don't intersect.

"What did I add or update yesterday?" -> `pkm changed yesterday`. `today`
(no args) is the default; give a bare `YYYY-MM-DD` for any other single
day, or `--since`/`--until` for a custom window. Each block is tagged
`new` or `edited`. Only the latest edit time is kept per block, so one
touched yesterday and again today shows up only under today, never both.

"What have I been working on lately?" -> `pkm current-work` (14 days by
default, 28 at most). It gives pages, not blocks, already grouped.

`pkm get`/`pkm update` take a uid as a plain positional. Uids minted by any
of this project's uid generators (CLI client, server, or web app) as of
pkm-y5yv always start with a letter or digit, but a leading "-" is still
possible — from an import, or a block created by a web app version
pre-dating pkm-y5yv — and argparse will otherwise read it as an unknown
option. Use `--` to end option parsing, flags before it: `pkm get --
-abc123wxyz9`, `pkm update -D -- -abc123wxyz9`.

## Write verbs

    pkm save [-p "Page"] [--parent "## H"|"((uid))"] [--todo [--due DATE] [--topic NAME]] "text" | -
    pkm update <uid> "new text" | -
    pkm update <uid> [-D | -T | --doing | --waiting] [--due DATE] [--topic NAME]   # see Todos
    pkm upload file.png [-p "Page"] [--no-block]
    pkm batch < commands.json                # atomic multi-op transaction
    pkm rename "Old Title" "New Title" [--allow-merge] [--json]

- `save` defaults to today's daily note, or to the page `TODO` with
  `--todo`; pages and `"## Heading"` parents are created if missing. Multi-line text (or `-` stdin) is an outline:
  2-space indent = nesting.
- A line beginning `# `, `## `, or `### ` becomes a real heading block at
  that level (1-3) — on `save`, on `batch` create/todo/outline, and on
  `update`. The hashes are not stored as text. `#Tag` (no space) stays a
  tag, and `#### ` or deeper stays literal, since blocks only carry levels
  1-3. On `update`, text *without* leading hashes clears an existing
  heading; a status or date change never touches the level. `pkm get` prints a heading as
  `## text`, so a fetch (`pkm get`) → edit → `update` round trip is
  lossless for any heading with a body. Two exceptions: an *empty* heading
  block (level set, text `""`) prints as a bare `- ##` line, and
  re-`update`ing that line stores literal `"## "` with no level — there is
  no way to write a heading with empty text, so leave those alone rather
  than "fixing" them by hand. And `pkm todos`/`pkm search`/`pkm refs`
  output never prints heading markers at all (only `pkm get` does) — text
  copied from those verbs into `update` loses a heading silently.
- `update` is guarded by a hash of the text the CLI fetched, but the write
  always wins — it is never rejected. If the block changed underneath you,
  your new text still applies and the text you overwrote is preserved on
  today's daily note, as a child of a `[[conflict]] [[Page]] — …` header
  (one header per block per day). If the block was deleted underneath you,
  your own text lands there instead. Nothing is added next to the target;
  find it via `pkm get today` or `pkm refs conflict` and merge by hand if
  needed.
- `batch` reads a JSON array of `{command, params}` — `create`, `todo`,
  `update`, `mark`, `move`, `delete`, `outline`. `create`/`todo`/`move` accept an
  `"index"` param to insert at a specific position (0-based among the
  parent's/destination's current children as earlier commands in the same
  batch leave them; past the end appends). `"as": "name"` labels a
  created block so later commands can target it as `"parent": "{{name}}"`
  or, for `update`/`mark`/`move`/`delete`, as `"uid": "{{name}}"`; repeated
  `"## Heading"` parents on the same page resolve to one heading. An
  `update`/`move`/`delete` whose uid no longer exists, or a `move` under
  the block's own descendant, is skipped, not rejected: the rest still applies and is committed, the output starts with
  `warning:` and lists each skipped op, and `pkm batch` exits 1. Check that
  warning — it usually means a mistyped or stale uid — and fix those ops on
  their own: re-running the batch repeats everything that applied. A
  mistyped `((uid))` parent, or a `mark` of a uid no block has, fails the
  whole batch before anything is sent.
- A batch `update` has no hash guard, unlike `pkm update`: it overwrites
  another device's edit and keeps no copy. A batch `mark` is guarded.
- `rename` retitles a page case-sensitively and rewrites every `[[link]]`,
  `#tag`, `#[[tag]]`, and `attr::` reference to it. If `New Title` already
  exists it fails with a 409; pass `--allow-merge` to instead append the
  source page's top-level blocks after the target's and drop the source
  page. Daily-note pages can't be renamed.

## Todos

A todo is a block starting `{{TODO}}`, `{{DOING}}`, `{{WAITING}}` or
`{{DONE}}`, with any due date or topic of its own inside the marker:
`{{TODO | due: 2026-12-25 | topic: Home}} ring the plumber`.

    pkm todos --due overdue                 # WHEN: overdue, today, week, none, YYYY-MM-DD
    pkm todos --due week --status waiting   # S: todo, doing, waiting, done, open
    pkm todos --topic Home                  # any case; none = todos with no topic
    pkm save --todo "Ring the plumber"      # due today, on the page TODO
    pkm save --todo --due none "Learn to juggle"   # DATE: YYYY-MM-DD, today, tomorrow, a weekday, none
    pkm update <uid> --due friday           # keeps the status and topic
    pkm update <uid> --waiting              # keeps the date and topic
    pkm update <uid> --topic Home           # none clears the marker's topic
    echo '[{"command": "mark", "params": {"uid": "<uid1>", "due": "tomorrow"}},
           {"command": "mark", "params": {"uid": "<uid2>", "mark": "DONE"}}]' | pkm batch

- **A new todo is due today** unless you give a date, whether from
  `save --todo`, a batch `todo`, or a status or `mark` put on a plain block.
  Pass `none` for one with no date. A plain block marked done gets no date.
- **Most todos have a topic already.** It is the marker's `topic:`, else the
  topic of the todo it is nested under, else the line it is under, else its
  page's title (`TODO` and daily notes give none). Set `--topic` only for a
  topic the todo's place does not give. After `--topic none` a todo has the
  topic of its place, so it can still show one.
- Change a todo with a status, `--due` or `--topic`, not by rewriting its text:
  they leave everything outside the marker alone. For several at once, use one
  batch of `mark` commands, each with any of `mark`, `due` and `topic`.
- A weekday is the next one, never today. `week` is today and the next six
  days.
- A `todos` line is the block's text, its `^uid`, then `(topic Home)` if it has
  a topic, then, for an undated todo, `(written 2026-12-23)`: the day the block
  was created. The marker is part of
  the text, so keep it if you do rewrite the block.
- Give a uid to `update` or `batch` without the `^` it is printed with.
- New text and a status, `--due` or `--topic` cannot go in one `update`: run
  two, the text first.
- `--status open`, the default, is every status but done.
- A marker typed into `save` text or `outline` items is stored as written,
  with no date added. Use `--todo` or a batch `todo` for one due today.
- `todos` leaves out everything below a block starting `[[conflict]] `, where
  conflicts save copies of blocks.

## Local files

A `Local copy::` block links a file on the server's document root, not a
filesystem path: write it as `Local copy:: [Name.pdf](/api/local/<folder>/<Name>.pdf)`,
percent-encoded, relative to that root. `pkm local check` reports every
`/api/local/` link found anywhere in block text whose target is missing,
not yet downloaded from iCloud, or unreadable on the host, `Local copy::` values included;
exit status 2 means the server has no document root configured at all.

A web page archived in GoodLinks is linked the same way, keyed on the
GoodLinks link id: `Local copy:: [Goodlinks](/api/goodlinks/<32-hex id>)`.
Sessions should not invent ids. The CLI cannot resolve a URL; ask your
partner to run `/goodlinks` in the editor, or to give you the id. `pkm goodlinks check`
reports links whose saved page GoodLinks no longer has; exit 2 means no
GoodLinks token is configured, and a "not running" error means the GoodLinks
app is closed on the host.

## Tables

**Markdown pipe tables do not render.** `| a | b |` is stored and shown as
literal text — the block grammar has no pipe-table rule, and the one pipe-table
parser in the tree (`web/src/help/parseHelpMarkdown.ts`) serves only the static
`/help` page, never block content. The renderer draws two kinds of table: a
`{{query}}` over `Key::` lines (next section), and the Roam `{{table}}` macro,
whose columns are built out of nesting:

- The macro block's text is `{{table}}` or `{{[[table]]}}` (case-insensitive,
  surrounding whitespace ignored), optionally followed by saved-view options
  (`{{table | sort: Name asc}}`, see below). Anything else on the line and it is
  not a table. It needs at least one child. The app's own `/table` slash command
  inserts the bare macro.
- Each **direct child is a row**; the first row is the header.
- A row's **cells are the chain of single children** beneath it, so an
  N-column table nests N levels deep.
- Any cell with **more than one child** silently disables the whole table — it
  falls back to a plain outline. This is the usual reason a table "doesn't
  render".
- Rows may be ragged; short ones are padded with blank cells on the right.
- Cell text runs through the **same** inline renderer as any other block, so
  anything that renders in a block renders in a cell — `[[links]]`, `((refs))`,
  `[text](url)`, bold, code spans, images, KaTeX.
- `collapsed` has no effect on a valid macro block. While the cursor is anywhere
  inside the table's subtree the editor shows the raw outline instead, which is
  how you edit one.

Two spaces of indent per column, so `pkm save` writes one directly:

    uv run --project server pkm save -p "Page" - <<'EOF'
    {{table}}
      Tool
        Licence
      ripgrep
        MIT
      fd
        Apache-2.0
    EOF

`parse_outline` drops blank lines, so an **interior blank cell is not
expressible** this way — the chain closes up and every later cell in that row
shifts left. Put a placeholder in the cell, or build that row with `pkm batch`.

Because columns are nesting, a wide table is a deep one, and deep tables are
miserable to reorder or re-sort by hand. When the content is wide, or your
partner has said they intend to sort it themselves, offer the outliner-native
shape too — one bullet per row with `Attribute:: value` children — and let them
pick.

## Query tables

A `{{query: {and: [[A]] [[B]]}}}` block shows its results as a table (or cards,
or blocks) whose columns are `Key:: value` lines. Each result becomes a row:

| Result block | Row | Columns |
|---|---|---|
| top-level `Key::` line on a page (`Tags:: #Paper #LLM`) | the page | the page's top-level `Key::` lines |
| `Key::` line nested under a line | that parent line | the parent's `Key::` children |
| any other block (`[Title](url) #Paper`) | the block | its `Key::` children — none if it has none |

So when your partner wants records to show up with columns, write their details
as `Key::` lines and put the matched tags in one too (`Tags:: #Paper #LLM`),
not loose in the text. By default the table shows the keys at least half the
rows hold; options after the expression, each ` | name: value`, fix the view:

    {{query: {and: [[Paper]] [[LLM]]} | view: table | sort: Date desc | columns: Author, Date, URL | filter: -status:read}}

`view` is `table`, `cards` or `blocks` (query only); `sort` is a column then
`asc` or `desc`; `columns` is names in order (query only); `filter` is the
filter box's text (word prefixes, `col:value`, `-` to exclude, `"a phrase"`,
`col:` for empty); `col` is the start of any word of a column's name, so
`status:read` searches Reading Status. No option value may hold `|`, braces, `[[`, `]]`, `((`, `))`
or `#`, and no column name a comma. `pkm query` returns the matching blocks, not
the table: it does not apply options.

## Title syntax

After control-whitespace normalization, normal API, CLI, MCP, and offline
writes reject page titles containing `#`, `[[`, or `]]`, or starting with
`>`. This includes explicit
page targets and titles extracted from block refs, except that a ref
whose title starts with `>` is plain text (`> Key:: v` is a quote): an op batch or offline queue
request is preflighted as a whole and refused before optimistic, durable, or
server mutation.

Roam import is the only sanitizing path. Before creating rows, it recursively
removes balanced `[[`/`]]` and `#` title markers, rewrites ref-derived titles,
and reports deterministic collision merges. Malformed marker syntax or a title
made blank by sanitization refuses the import before output creation; normal
writes never sanitize forbidden syntax into a different title.

## Title migration (operator-only)

Existing leading/trailing plain-space titles are migrated only by an explicit,
audit-first operator command. Server startup never audits or applies this data
migration.

Never run either command against production unless your partner explicitly asks
for that production action. Deliberately set **both** `PKM_CLI_CONFIG` and
`PKM_URL` for the intended server; do not inherit the normal CLI config or URL.
For an approved target:

    PKM_CLI_CONFIG=/explicit/config.json PKM_URL=https://explicit-host \
      uv run --project server pkm migrate-titles
    PKM_CLI_CONFIG=/explicit/config.json PKM_URL=https://explicit-host \
      uv run --project server pkm migrate-titles --apply <audit-digest>

The first command is side-effect-free: review its groups, survivor/source merge
plan, and reasoned blockers (`all_space` or `forbidden_syntax`), then retain its
64-hex digest. Apply has no implicit/default mode and requires that exact
digest. A database change that alters the audited plan makes the digest stale
and refuses the apply; re-audit instead of bypassing it. Blockers also refuse
the whole apply. Migration mappings remove boundary plain spaces only, and
their replacement values are opaque rather than recursively rescanned. A
successful apply is one transaction: it retitles/merges pages, rewrites inbound
refs, activates boundary-plain-space canonicalization, and rotates the sync
generation.

## Gotchas

- A verb returning `404: not found` means the running server is older than
  the CLI (deploy pending). Report the gap; don't fall back to the DB.
- Port 8974 is the production server on this machine — reads are cheap and
  safe, writes are real. Point tests elsewhere with `PKM_URL`.
- `--help` on every verb is self-sufficient (argument forms, examples,
  and for `batch` the full op reference) — prefer it over guessing.
- Details: README "CLI and MCP access" section; `uv run pkm <verb> --help`.
