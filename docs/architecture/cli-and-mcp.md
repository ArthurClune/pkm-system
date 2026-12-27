# CLI and MCP server

`pkm` (CLI) and `pkm-mcp` (`MCPServer` stdio server) are thin shells over the same
HTTP client. They talk to the running server's API, never to SQLite, so they get
the same validation, conflict handling, journalling and broadcasts as the web
client. [docs/cli.md](../cli.md) owns the user-facing syntax and output,
[backend.md](backend.md#http-api-reference) the API they call.

| File | Pattern | Role |
|---|---|---|
| `cli/main.py` | Shell | argparse verbs (`cmd_*`), exit codes |
| `mcp/tools.py` | Shell | The MCP tool functions and their LLM-facing docstrings |
| `mcp/server.py` | Shell | `build_server()` registers `TOOLS` on an `MCPServer`, or the subset `--tools` names |
| `client/api.py` | Shell | `PkmClient`: config, session cookie, every HTTP call |
| `client/core.py` | Core | Config format, cookie header, error-message shaping |
| `client/workflows.py` | Shell | The write workflows both shells call, so an ordering fix lands once |
| `planning.py` | Core | Plans one write (`plan_save`, `plan_update`, `plan_mark`); `Planner` models live siblings |
| `batch.py` | Core | The `pkm batch` command language on top of `planning.py` |
| `render.py` | Core | API payloads → terminal markdown with `^uid` markers |

Only `pkm-mcp` calls `build_server()`. Constructing an `MCPServer` configures
the root logger, and the web server imports the tool signatures for the
assistant's write preview.

## The MCP tool surface

Tools are built from the same planners as the CLI, and reads return markdown
annotated with `^uid` markers that the write tools accept. The assistant's
`policy.py` auto-allows reads and confirm-gates writes
([assistant.md](assistant.md)), so a new tool must join `READ_TOOL_NAMES`
(`mcp/names.py`, which `READ_TOOLS` reads), `WRITE_TOOLS` or
`MCP_ONLY_TOOLS` (`test_every_mcp_tool_is_classified` fails otherwise).

`build_server()` registers each tool through `_reported`, which re-raises
anything the tool raises as a `ToolError` with the same text. `MCPServer`
shows the model only `Error executing tool <name>` for any other exception,
and the tools' refusals and the server's rejections are what the model and
the approval panel read. The tools are plain `def`s, which `MCPServer` runs
on worker threads, so two calls from one client can run at once: module
state in `mcp/tools.py` is set before `run()` and only read after.

Every string argument of a tool reaches it as sent. `MCPServer` on its own
JSON-decodes a string for any argument not annotated plain `str`, `str | None`
and a brand such as `RawTitle` included, so a page titled `null` could not be
read. `_read_strings_as_sent` (`mcp/tools.py`) rewrites the runtime signature
of each function in `TOOLS`, which `MCPServer` and the assistant's approval
gate both read. A tool is written with its ordinary annotations, and one left
out of `TOOLS` keeps the decoding.

| Tool | Kind | Does |
|---|---|---|
| `get_page` | read | a page as a `^uid`-annotated markdown outline; past the character budget, a shallower outline instead |
| `get_block` | read | one block's subtree with page + breadcrumb context; outlined past the budget as `get_page` is |
| `search` | read | full-text over page titles and block text |
| `query` | read | structured block query (`{and: [[A]] [[B]]}`, Roam syntax) |
| `backlinks` | read | everything referencing `[[title]]`, grouped by source page |
| `todos` | read | todo blocks by status, [due date](#todo-dates) and [topic](#todo-topics), grouped by page |
| `changed_blocks` | read | blocks edited/created in a `since`/`until` window, grouped by page, tagged new/edited |
| `current_work` | read | pages edited lately, in [clusters](backend.md#current-works-clusters) |
| `search_assets` | read | uploads by image description or filename |
| `save_note` | write | create block(s), as [todos](#todo-dates) if asked; multi-line text becomes an outline; `planning.default_page_title` picks the page when none is given |
| `update_block` | write | replace a block's text, or set its status, date and topic as a todo; `expect` is set by the assistant's [approval card](assistant.md#the-write-approval-card) |
| `batch` | write | several commands in one atomic transaction; skipped ops are flagged with `warning:`; `expect` as for `update_block` |
| `upload_asset` | write, `pkm-mcp` only | upload a local file and link it from a page |
| `rename_page` | write | retitle a page, rewriting every reference to it; 409 unless `allow_merge`; 422 when a rewritten block would be past a [text limit](write-path.md#work-bounds-under-the-write-lock) |

`get_page` and `get_block` stay within `--max-chars` (`DEFAULT_MAX_CHARS`,
set through `set_max_chars`) by rendering through `render_page_bounded` and
`render_block_bounded`: the full render when it fits, else the deepest outline
that does, and a `RenderError` when even the top level, or a block's own text,
is over. A `get_block` outline keeps the block's own text whole and outlines
only its children, because no other tool returns that text.

`query`, `backlinks`, `todos`, `changed_blocks` and `current_work` render
through `render_groups_bounded`, `render_backlinks_bounded`,
`render_todos_bounded`, `render_changed_bounded` and
`render_clusters_bounded`. A list that fits is the CLI's output unchanged. A
longer one keeps whole items in payload order and clips each item's text at
`OUTLINE_TEXT_CHARS`. It opens with a `(Partial list: ...)` note saying it is
partial and how to fetch the rest. The CLI keeps the unbounded renderers.

Every tool in `READ_TOOL_NAMES` returns plain text rather than `MCPServer`'s
`{"result": ...}` structured content (`structured_output=False`), whose JSON
escaping would make the result Claude Code measures longer than the budget.
Claude Code saves a result over 50,000 characters to a file, so each of them
declares `MAX_RESULT_CHARS` in its `anthropic/maxResultSizeChars` meta and
`--max-chars` refuses anything above it. The assistant raises both
the budget and its token cap
([assistant.md § Harness confinement](assistant.md#harness-confinement)).

## The shared client

`PkmClient` sends the token from `~/.config/pkm-cli/config.json` as the
`pkm_session` cookie. Every method returns a validated
`pkm/contracts/responses.py` model. A 2xx body that fails its model raises
`ResponseSchemaError`, naming the endpoint and field path. Unknown extra fields
are ignored, so an older CLI works against a newer server.

A title or uid placed in a URL path goes through `_segment`, which
percent-encodes every `/` and `.` (query params and JSON bodies are encoded by
httpx). The read tools are auto-approved, so a title such as
`../sync/snapshot` must not become a dot segment that httpx normalises onto
another route. The server decodes the path before routing, so namespaced
titles still match `{title:wholepath}`.

## Writes, uids and missing pages

Writes go through `POST /api/ops` with a fresh `batch_id`. The server skips an
op on a missing block, or a move that would make a cycle, rather than refusing
the batch. The ack's `skipped` list is then the only sign of a mistyped uid,
so `render.render_ops_ack` leads with `warning:` and `cmd_batch` exits 1. The
MCP `batch` tool shares `workflows.apply_batch`, so it fetches and guards the
same way.

| Write | Fetched first | Guard sent | Uid not found |
|---|---|---|---|
| `pkm update`, `update_block` | the block | `base_text_hash` | 404 before any op is sent |
| batch `update` | nothing | none: it overwrites another device's edit and keeps no copy | skipped by the server |
| batch `mark` | the text (`PkmClient.block_texts`) | `base_text_hash` | the whole batch is refused, nothing sent |
| batch `move` | nothing, or the subtree when a `delete` follows it | none | skipped by the server |
| batch `delete` | the subtree (`_delete_subtrees`) | `base_subtree_hash` | sent unhashed, then skipped |
| batch `mark` or `delete` of an `{{alias}}` | nothing: the batch holds the text | as for a stored block | — (the batch created it) |
| any of these with a malformed uid | nothing | — | refused before any request, naming the batch item (`planning.check_uid`) |

A `mark` of a missing block fails the batch where an `update` is skipped. The
op carries the block's whole new text, and with no text read there is none to
write.

**`apply_batch` reads the marked texts before the pages.** The delete subtrees
are cut from those pages. Read after them, a mark would hash text another
device had written in between. A batch that marks and deletes one block would
then delete that edit with no conflict copy. For the same reason a delete takes
a marked block's text from the first read, not from the page.

`_delete_subtrees` fetches each page once, however many of its blocks a batch
deletes or moves.

`contracts/ops.py::new_uid` and `web/src/uid.ts::newUid` mint uids starting
with an alphanumeric. `UID_RE` still accepts a leading `-` or `_`, so older
blocks stay addressable: tighten only the minters, never `UID_RE`.

A write's target page is created in the same `OpBatch` as the write.
`PkmClient.get_page_blocks` reports a missing page as `([], True)`, and the
workflow prepends a `create_page` op (`planning.create_page_ops`), so a batch
that fails validation leaves neither behind. The exception is today's daily
note, the default target of a save that is not a todo: `GET /api/page` creates
it on read, so `get_page_blocks` creates it before the batch is sent. No other
title is created by a read. The lookup uses `refs.normalize_title`, because pages are
stored only under the normalized spelling.

`upload_and_link` validates the destination page and parent before
`POST /api/assets`. If the linking `/api/ops` write then fails, it deletes the
asset only when the upload's `existing` was `false`, since a dedup hit may
already be referenced elsewhere ([the asset store](files-and-assets.md#assets-and-the-file-browser)).

`PkmClient.get_backlinks` follows `bl_offset`/`bl_limit` to the end, because
no output in this project truncates silently. When a concurrent write shifts a
source between pages (`_fetch_backlinks_once`), it restarts, up to
`_BACKLINK_MAX_ATTEMPTS`, then raises rather than return a partial set.

## Pure planners

`planning.py` plans one write; `batch.py` plans a batch on top of it. Every
`Planner` method takes a resolved parent uid. Turning a spec into one is
`batch.py`'s job, since aliases and in-batch uids are batch bookkeeping.

`validate_batch` checks the envelope against strict (`extra="forbid"`) params
models before anything else, so a malformed batch fetches and creates nothing.
It also runs `batch_aliases`, which refuses an `{{alias}}` used before (or by)
the command that makes it, and an `as` name given twice. `plan_batch` runs
`batch_aliases` too, so a caller that skips `validate_batch` gets the same
error. Checks that need the fetched pages, such as a missing move-target
heading, stay in the planner.

Two spellings of one page share one fetch and one sibling model (`page_keys`),
or each would append from the same blocks and collide. Only the server's
plain-space flag says whether ` Foo` and `Foo` are one page, so `apply_batch`
reads it (`PkmClient.plain_space_title_canonicalization`) when boundary spaces
alone tell two spellings apart (`title_flag_needed`).

`plan_batch` threads a `_BatchCtx` through the commands and resolves each
parent spec by its form:

| Parent spec | Resolved by | First child's `order_idx` |
|---|---|---|
| `((uid))` on the fetched page | `resolve_parent`, which walks fetched blocks | `order_idx_at_position` |
| `((uid))` created earlier in this batch | `_in_batch_uid`, since `resolve_parent` cannot see it | 0 |
| `{{alias}}` | `_resolve_alias`, to the `((uid))` an earlier `as` recorded | 0 |
| `## Heading` on the fetched page | `resolve_parent`, on level and text, first in document order | `order_idx_at_position` |
| `## Heading` not there yet | `Planner.heading`, memoized per (page, level, text) | 0 |

`_BlockModel` follows the planned ops, so that a later command hashes and
changes what the server will hold when it applies. Its two readers part ways
on a block the batch has deleted, so each block's `_Text` has both:

| `_Text` field | Read by | An update of a deleted block |
|---|---|---|
| `held` | `delete`, which hashes all that is below its block by then | leaves it, as the server skips the update |
| `sent` | `mark`, which changes the text the earlier commands left | changes it, so a later `mark` sends that text on |

A `move` can carry a block into a subtree that is then deleted. So
`subtree_uids` names the blocks moved before a delete as well as the deleted
ones, or the hash could not cover the moved text.

`_BlockModel` leaves out an op it can tell the server will skip, such as a move
into the block's own subtree. Counting one would make the hash wrong in a
batch nobody raced, and write a conflict copy nobody needs. A create under a
parent the batch deleted is held even so: if another device has rescued the
parent, that create lands, and a later delete of it needs a hash.

`order_idx` is sparse: a delete leaves a gap and nothing renumbers. So
`order_idx_at_position` never counts siblings, and an append lands one past
the last sibling's key. `Planner` keeps a live sibling list per (page, parent).
The batch `index` param is a position, not a key
([contracts/cli-and-mcp.md § Pure planners](contracts/cli-and-mcp.md#pure-planners)
has where each command lands). Only `order_idx_at_position` turns a position
into an `OrderIdx`.
For positions, `Planner` cannot know what the server will skip, so it counts a
skipped op as applied
([the contract row](contracts/cli-and-mcp.md#pure-planners)).

## Todo dates

[frontend-rendering.md § Todo markers](frontend-rendering.md#todo-markers) owns
the marker, and [docs/cli.md](../cli.md#todos) the date words. `todo.py` holds
the rules for both shells, and takes today as an argument.

| Rule | Reason |
|---|---|
| `filter_todos` (`todo_list.py`) applies `due` in the client, after the read | whether a todo is overdue depends on the reader's day, and the server may be in another time zone |
| A command reads the clock once and passes that `today` to everything it dates | near midnight a second read could date a todo, or pick a note's page, a day later than the first |
| Every status, date or topic a tool sets, and every todo it makes, goes through `change_todo`. A text write stores a marker as typed | one place dates a new todo today, keeps the date of text that is a todo already, and leaves the rest of the text alone |
| `due=None` is "no date given", and `NO_DATE` clears it | only the first lets a new todo default to today |
| A new todo with no page goes on the page `TODO`, not today's daily note | todos added from anywhere are kept in one place, and adding one leaves the day's note alone |
| Plain text made DONE gets no date | only an open todo is due |
| An undated todo's "(written DAY)" comes after the `^uid` | copying all the text before the uid must not store it |
| The "(written DAY)" day goes through `local_day`, by the zone's rules on the block's own day ([Local time](#local-time)) | the block can be months old |

## Local time

Every local time is converted by the zone's rules on its own date, through
`local_time.py`: the bounds of a `changed` window (`/api/changed`), the times
`pkm changed` and `changed_blocks` show, and a todo's "(written DAY)". Today's
UTC offset (`datetime.now().astimezone().tzinfo`) is an hour out for any date
on the other side of a clock change. The pure code takes the conversion as a
function (`LocalInstant`, `LocalTime`, `LocalDay`).

## Todo topics

[docs/cli.md](../cli.md#todos) has the rules. Only a `topic:` in the marker is
stored. The server says what each todo is under (`section` and `parent` of
[`/api/todos`](backend.md#http-api-reference)), and the reader works the topic out:

| Reader | Works it out in |
|---|---|
| CLI and MCP | `todo_topics.topics_of`, through `list_todos` (`client/workflows.py`) |
| the Todos page | `topicsOf` (`web/src/todos/topics.ts`), through `todoGroups` |

`todo_topics.json` holds the two together
([backend.md](backend.md#generated-artifacts-and-parity-fixtures)). A stored
topic would have to be rewritten in every todo under a line when that line
changes, and the web shows such a change before the server has it.

**A topic is worked out over every page's todos, open and done, before any
filter.** A filter can drop the parent whose `topic:` a todo takes, or the todo
whose spelling of a topic is shown. So `list_todos` reads them all and filters
by topic, status, date and page itself, never through the parameters of
`/api/todos`. The Todos page reads both statuses too, and chooses which done
todos to show only afterwards.

`pkm todos --json` prints the contract's payload with each todo's `topic` added
(`with_topics`), from the same `topics_of` as the text. The server's response
has no `topic`, since only a reader of every todo can work it out.

`topic_value` (`todo.py`) is what every topic passes through, read or written.
It drops each `((uid))`, whose text a topic cannot show. It takes out each
character `str.splitlines` breaks at, because a save splits its text into
blocks there and would split the marker.

## Section selection

`pkm get --section SPEC` (`render.py::select_section`) picks its mode from
the spec's syntax ([docs/cli.md](../cli.md#command-reference) has both forms).
A marked spec (`## Notes`) uses the same rule as `--parent`, so the two agree
on which `Notes` they mean. `_SECTION_MARKER` (`render.py`) and
`planning._HEADING_SPEC` both allow one to three `#`, the app's whole heading
domain (`HEADING_COMMANDS` in `web/src/outline/slashCommands.ts`), so `####` is
bare text.

## Heading round trip

Every CLI and MCP write takes a block's heading level from its text. `split_heading` runs in `Planner._one` and `plan_update`, so `## X` is
never stored as literal text and `render_page` output reads back as a heading.
The exclusions are in [docs/cli.md](../cli.md#writing).

Todo changes use `plan_mark`, which never emits `set_heading`: the
text they read back is already bare, so splitting it would demote a heading.
Only `get`/`get_page`/`get_block` round-trip a heading, because `GroupItem`,
`BacklinkItem` and `SearchBlockHit` carry no `heading` field.
