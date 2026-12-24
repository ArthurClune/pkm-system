# pkm CLI and MCP access

The `pkm` CLI and the `pkm-mcp` server let people, scripts and LLM agents use
the PKM from outside the browser. Both call the running server's HTTP API, so
writes get the same validation, conflict handling and live sync as the web
app.

## Login

Both share one login:

```bash
cd server && uv run pkm login --url http://127.0.0.1:8974
```

`--url` defaults to `http://127.0.0.1:8974`. Login stores a year-long session
token in `~/.config/pkm-cli/config.json`. Two environment variables override
the defaults:

- `PKM_CLI_CONFIG`: use a different config file
- `PKM_URL`: talk to a different server for this call, with the config
  file's token. `pkm-mcp` ignores it when `PKM_CLI_CONFIG` is set

`pkm login --password-stdin` reads the password from stdin, for scripts.

## Command reference

`uv run pkm <cmd> --help` lists each verb's argument forms and examples.

    pkm get "Page Title" | today | yesterday | tomorrow | <uid>
                                             # markdown; --uids / --json
    pkm get "Page" --resolve-refs            # inline ((uid)) refs, cycle-safe
    pkm get "Page" --section "## H" [--depth N]   # subtree only (pages only)
    pkm get "Page" --section "H"             # ...first block with that text
    pkm todos [-p "Page"] [--due WHEN] [--topic NAME] [--status S]   # open todos by default
    pkm changed [today|yesterday|YYYY-MM-DD] [--since X] [--until Y] [-p "Page"] [--limit N]
    pkm current-work [--days 7|14|28]        # pages edited lately, in clusters
    pkm save [-p "Page"] [--parent "## H"|"((uid))"] [--todo [--due DATE] [--topic NAME]] "text" | -
    pkm update <uid> "new text" | -
    pkm update <uid> [-D | -T | --doing | --waiting] [--due DATE] [--topic NAME]   # any of status, date and topic
    pkm search "term" [--limit N] [--exact] [--compact]
    pkm refs "Page" / pkm query "{and: [[A]] [[B]]}" [--expand]
    pkm upload file.png [-p "Page"] [--parent "## H"|"((uid))"] [--no-block]
    pkm assets search "term" [--limit N]     # asset descriptions and filenames
    pkm assets scan [--force]                # queue undescribed images
    pkm batch < commands.json                # atomic multi-op transaction
    pkm rename "Old Title" "New Title" [--allow-merge] [--json]
    pkm migrate-titles [--json]              # side-effect-free audit
    pkm migrate-titles --apply DIGEST        # audited apply: title-migration.md
    pkm local check [--json]                 # /api/local/ links missing, evicted or unreadable on the host
    pkm goodlinks check [--json]             # /api/goodlinks/ links GoodLinks no longer has

An older uid can start with `-`, which argparse reads as a flag. Put `--`
before it (`pkm get -- -abc123`), with `pkm update`'s flags before the `--`.

### Writing

`pkm save` with no `-p` writes to today's daily note, or to the page `TODO`
with `--todo`. Missing pages are created.

`pkm update` sends the hash of the text it read. If another writer changed
the block in the meantime, the new text still lands. The text it replaced is
kept under a `[[conflict]]` header on today's daily note.

`pkm upload` stores the file and adds a block linking it, on `-p` or today's
daily note, nested under `--parent` if given. Images embed, PDFs open in the
PDF viewer, and other files are plain links. `--no-block` uploads and prints
the URL only.

`pkm assets scan` queues images without an LLM description; `--force` also
retries ones that failed. It exits 1 if image descriptions are disabled on the
server.

`pkm rename` retitles a page and rewrites every `[[link]]`, `#tag`,
`#[[tag]]` and `attr::` reference to it in block text, case-sensitively. If
`New Title` already exists, the command exits 1 with the server's "already
exists" message and a hint to retry with `--allow-merge`. With that flag, the
source page's top-level blocks are appended after the target's and the source
page is dropped. Daily-note (date) pages cannot be renamed. The printed title
is the server's normalised form, which may differ from what you typed.

No write stores a block longer than 1,000,000 characters, or with `[[`
nested more than 32 levels deep. A `save`, `update` or `batch` holding one
exits 1 with the server's refusal, and nothing in it is written:
`400: op 1: block <uid>: [[ nested 33 levels deep is over the limit of 32`.
A rename that would push a linking block over either limit exits 1 with
`422: rename refused: block <uid> on '<page>': …`, and nothing changes.

`pkm save` treats multi-line text as an outline. Two spaces or one tab of
indent is one level of nesting. A line indented more than one level below the
line before it nests only one level deeper. Text given to `pkm update` or to
a batch `create`, `todo` or `update` is one block, newlines included.

A line starting `# `, `## ` or `### ` becomes a heading block at that level,
and the hashes are not stored. This applies to `save`, `update` and the batch
`create`, `todo`, `outline` and `update` commands. `#Tag` (no space), `#### `
or deeper, and text with a newline inside stay literal. Update text without
the hashes clears the block's heading; a status or date change leaves it as it
is.

### Todos

A todo is a block that starts with a marker: `{{TODO}}`, `{{DOING}}`,
`{{WAITING}}` or `{{DONE}}`. Its due date, and a topic of its own if it has
one, are inside the marker:
`{{TODO | due: 2026-12-25 | topic: Home}} ring the plumber`.

| Command | Effect |
|---|---|
| `pkm save --todo "text"` | each top-level item becomes a `{{TODO}}` due today, on the page `TODO` unless `-p` names another |
| `pkm save --todo --due DATE "text"` | the same, due on `DATE` |
| `pkm save --todo --topic NAME "text"` | the same, with that topic in the marker |
| `pkm update <uid> -D`, `-T`, `--doing`, `--waiting` | sets the status to `{{DONE}}`, `{{TODO}}`, `{{DOING}}` or `{{WAITING}}` |
| `pkm update <uid> --due DATE` | sets the date |
| `pkm update <uid> --topic NAME` | sets the topic in the marker; `none` clears it |

Give the uid without the `^` it is printed with. A status, `--due` and
`--topic` can be given together, but not with new text, and what is not given
stays as it is. A block that is not a todo becomes one, due today unless
`--due` says otherwise or it is marked done. `save --todo` turns an item that
starts with any marker into `{{TODO}}`. It keeps the date and topic that item
has, or its lack of one, unless `--due` or `--topic` is given.

`DATE` is `YYYY-MM-DD`, `today`, `tomorrow`, a weekday name (`friday` or `fri`:
the next one, never today) or `none`, which clears the date.

`NAME` loses the `#` of a tag, any `((uid))` and the characters a marker cannot
hold: `{ } [ ] | `, the backtick and line breaks. `C#` keeps its `#`.

A todo has a topic without being given one. It is the first of these that
gives one:

1. the `topic:` in its own marker
2. for a todo nested under another todo, that todo's topic
3. the line it is directly under, without its link brackets, `#`, formatting
   and any `((uid))`. A line that is only block references, a code block, an
   image or a `{{...}}` block gives none
4. the title of its page, unless that is `TODO` or a daily note

`Work`, `work`, `#Work` and `[[Work]]` are one topic, shown as the first page
in title order spells it.

`pkm todos` lists every todo that is not done. `--status` takes `todo`,
`doing`, `waiting`, `done` or `open`, the default. `--due` keeps the todos due
in a period:

| `WHEN` | Todos |
|---|---|
| `overdue` | due before today |
| `today` | due today |
| `week` | due today or in the next six days |
| `none` | with no due date |
| `YYYY-MM-DD` | due that day |

`--topic NAME` keeps the todos of one topic, in any case, and `--topic none`
those with no topic. No filter changes the topic a todo has.

The list is grouped by page, in title order, with each page's todos in the
order the page shows them. It shows each marker as stored. After the `^uid`
comes `(topic Home)`, for a todo that has a topic, then
`(written 2026-12-23)`, the day the block was created, for one with no date.
The text before the uid can be copied whole. With `--json` a todo's topic is its
`topic`, left out when it has none. Everything below a block starting
with `[[conflict]] ` is left out: that is where a conflict saves its copies,
but your own todos there are not listed either.

"Today" is the day on the machine running the command.

### Reading

Every read verb except `assets search` takes `--json`, which prints minified
JSON on one line. `rename` and `migrate-titles` take it too.

`pkm get` with a uid fetches that block's subtree. If no block has that uid,
it looks the string up as a page title.

`search` prefix-matches the last word of the term. `search --exact` matches
whole words only, with no prefix wildcard. `--compact` prints titles and uids
without snippets. The default `--limit` is 10, applied separately to page hits
and block hits.

`query --expand` adds one hop: `[[X]]` also matches blocks referencing a page
that itself references X. When a query returns nothing, the output includes a
block count per operand, so you can tell a mistyped `[[Page]]` from operands
that don't intersect.

`pkm changed` lists blocks whose latest edit time falls in a window, grouped
by page. `DAY` (default `today`) selects one calendar day. `--since`, with an
optional `--until`, gives a custom window instead and cannot be combined with
`DAY`. Each takes `YYYY-MM-DD` (local midnight) or an ISO datetime. `--until`
is exclusive and defaults to now. A block edited twice shows only under its
latest edit, and deleted blocks never show. The default `--limit` is 500.

`pkm current-work` lists the pages edited in the last 14 days (`--days` takes
7, 14 or 28), in clusters of pages joined by the links written in that time.
Daily-note lines that link to a cluster follow its pages. An edit that changed
many pages at once does not count, and the last line says how many pages that
leaves out.

`pkm refs` returns every backlink group, never a truncated first page
([how](architecture/cli-and-mcp.md#writes-uids-and-missing-pages)).

`pkm assets search` matches uploaded files by LLM description and filename.
The default `--limit` is 50.

`pkm local check` reports every `/api/local/` link in block text whose file
fails the check against the server's `local_docs_root`:

| Status | Meaning |
|---|---|
| `missing` | no file at that path |
| `evicted` | an iCloud placeholder not yet downloaded |
| `unreadable` | the host can't open it |
| `unchecked` | too many opens already in flight to try |
| `invalid` | the href doesn't resolve to a safe path |

Exit status: `0` clean, `1` problems found, `2` `local_docs_root` not set.

`pkm goodlinks check` reports every `/api/goodlinks/` link in block text whose
saved page is `missing` from the GoodLinks library or whose href is `invalid`
(not a GoodLinks id). It asks the GoodLinks app on the host. It exits 1 with a
"not running" error when the app is closed, or a "rejected the API token"
error when GoodLinks refuses the token. Exit status: `0` clean, `1` problems
found, `2` GoodLinks not configured (no API token file).

## Batch transactions

`pkm batch` reads a JSON array of `{command, params}` objects from stdin and
applies it in one transaction:

| Command | Params |
|---|---|
| `create` | page, text, parent?, index?, as? |
| `todo` | as `create`, plus due? and topic?: stored as a [todo](#todos), due today unless `due` is given |
| `update` | uid, text |
| `mark` | uid, mark? (`TODO`, `DOING`, `WAITING` or `DONE`), due?, topic?: at least one of the three |
| `move` | uid, page, parent?, index? |
| `delete` | uid |
| `outline` | page, parent?, items (nested string arrays) |

A batch `update` sends no hash, unlike `pkm update`. It overwrites a
concurrent edit without keeping it. A `mark` does send one, and keeps the
replaced text as `pkm update` does. It changes the text as the earlier
commands of the batch left it.

`index` inserts a `create`, `todo` or `move` at that position, counting from 0.
A position past the end appends, and so does omitting it. It counts against
the page as earlier commands in the batch left it. A `move` counts the
destination's children without the moving block.

Some bad ops are skipped and some fail the whole batch:

| Op | Result |
|---|---|
| `update`, `move` or `delete` whose uid no longer exists | skipped |
| `mark` of a block an earlier command deleted | skipped |
| `mark` whose uid names no block | batch fails |
| `due` that is not a date word, or `topic` that leaves no name | batch fails |
| `create` or `move` whose parent no longer exists | skipped |
| `move` under the block itself or one of its descendants | skipped |
| `((uid))` parent that is not on the named page | batch fails |
| malformed uid, such as one with the `^` it is printed with | batch fails |
| an `as` name given twice, or used before the command that makes it | batch fails |
| `move` to a `"## Heading"` the page does not have | batch fails |
| unknown command, param or `{{alias}}` | batch fails |

A skipped op leaves the other commands applied and committed. The output then
starts with `warning:` and lists each skipped op with where its note landed,
and `pkm batch` exits 1. Fix the skipped ops on their own, because re-running
the batch repeats everything that applied. A batch that fails is checked
before anything is sent, so nothing is written, and `pkm batch` exits 1. The
MCP `batch` tool returns the same text.

A `delete` still removes a block another device changed after the batch read
it. The server's texts for the block and everything under it land on today's
daily page first.

`as` names a created block so later commands can refer to it as
`"parent": "{{alias}}"`, or as `"uid": "{{alias}}"` for `update`, `mark`, `move`
and `delete`.

A `"## Heading"` parent matches a heading at that level with that text, the
first in document order. `create`, `todo` and `outline` create a missing one
once per batch, and later commands with the same heading spec reuse it:

    [{"command": "create",
      "params": {"page": "AI", "parent": "## Meetings", "text": "notes"}},
     {"command": "create",
      "params": {"page": "AI", "parent": "## Meetings", "text": "more notes"}}]

## MCP server

The MCP server speaks stdio. For Claude Code, from the repository root:

    claude mcp add pkm -- uv run --project server pkm-mcp

Or in `.mcp.json`:

    {"mcpServers": {"pkm": {"command": "uv",
                            "args": ["run", "--project", "server", "pkm-mcp"]}}}

For Claude Desktop, use the same command and args in
`claude_desktop_config.json` under `mcpServers`, with an absolute path to the
repository's `server/` directory:

    "args": ["run", "--project", "/absolute/path/to/pkm/server", "pkm-mcp"]

Run `pkm login` once first. The MCP server reads the same config file.

The tools are listed in
[architecture/cli-and-mcp.md](architecture/cli-and-mcp.md#the-mcp-tool-surface).
They cover the CLI's page, block, search, asset and rename verbs. `assets
scan`, `local check`, `goodlinks check` and `migrate-titles` have no tool.
`batch` takes the same command format as `pkm batch`. Reads return markdown
annotated with `^uid` markers that the write tools accept.
