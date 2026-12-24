# pattern: Imperative Shell
"""`pkm` CLI: argparse dispatch over PkmClient. Output shaping lives in
pkm.render, op planning in pkm.planning / pkm.batch (all shared with
`pkm-mcp`); this file is wiring, stdin/stdout, and exit codes."""
from __future__ import annotations

import argparse
import getpass
import json
import sys
from collections.abc import Callable
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import get_args

import httpx2
from pydantic import BaseModel

from pkm.changed import ChangedWindowError, local_tz, resolve_day
from pkm.client import api as client_api
from pkm.client.api import PkmClient
from pkm.client.core import ApiError, CliConfig, ConfigError
from pkm.client.local_day import local_day
from pkm.client.workflows import (apply_batch, edit_block, list_todos,
                                  raw_page, save_blocks, upload_and_link)
from pkm.contracts.ops import UID_RE
from pkm.contracts.responses import BlockPayload, PagePayload, WorkDays
from pkm.contracts.titles import as_raw_title
from pkm.planning import BuildError
from pkm.refs import canonical_daily_title
from pkm.render import (RenderError, clip_depth, render_assets,
                        render_backlinks, render_block, render_changed,
                        render_clusters,
                        render_goodlinks_check, render_groups,
                        render_local_check, render_ops_ack, render_page,
                        render_rename,
                        render_search,
                        render_title_migration_apply,
                        render_title_migration_audit, render_todos,
                        select_section)
from pkm.todo import (StatusFilter, TodoState, TodoWordError, given_due,
                      given_topic, parse_when)
from pkm.todo_topics import with_topics

_RELATIVE = {"today": 0, "yesterday": -1, "tomorrow": 1}

_DATE_HELP = "YYYY-MM-DD, today, tomorrow, a weekday name or none"

_LOGIN_EPILOG = """\
example:
  pkm login --url http://127.0.0.1:8974

Prompts for a password interactively unless --password-stdin is
given, in which case the password is read from stdin (one line, no
prompt) instead -- use this in scripts and CI, e.g.:
  echo "mypassword" | pkm login --url http://host:port --password-stdin
On success the session token is saved to the CLI config file; every
other command reads it from there, so no further auth flags exist.
"""

_GET_EPILOG = """\
target forms:
  "Page Title"                   an exact page title
  today / yesterday / tomorrow   the daily note for that relative date
  a uid (6-32 chars, letters/digits/_/-)   fetches that single block,
                                 e.g. pkm get abcd1234wxyz -- if no
                                 block matches, falls back to a page
                                 lookup on that same string

a uid starting with "-" (from an import, or created by an older version --
no uid this CLI mints ever starts that way) looks like an option to
argparse -- address it with the standard "--" end-of-options marker,
e.g. pkm get -- -abc123wxyz9

flags:
  --uids           annotate each block with a trailing ^uid marker
  --resolve-refs   inline ((uid)) block refs as "text" ((uid))
  --section "## Heading"   marked spec matches that heading level and
                            exact text; bare text matches regardless of
                            heading, taking the first match in document
                            order (pages only, not a bare uid target)
  --depth N        clip nesting below N levels deep
  --json           raw JSON payload instead of rendered markdown

example:
  pkm get "Machine Learning" --section "## Papers" --depth 2
"""

_SEARCH_EPILOG = """\
full-text search over page titles and block text. By default the
last word of TERM is prefix-matched (e.g. "test" also matches
"testing"); --exact matches whole words only, no prefix wildcard.
--compact prints titles/uids only, without snippets -- useful when
you just want uids to feed into other commands. --limit caps results
(default 10, and applies separately to pages and blocks).

example:
  pkm search "machine learning" --limit 5
  pkm search proj --exact --compact
"""

_REFS_EPILOG = """\
lists every block that links to TITLE via [[Page Title]], #tag, or
{{alias}} syntax -- i.e. this page's backlinks -- grouped by the page
each linking block lives on.

example:
  pkm refs "Machine Learning"
"""

_QUERY_EPILOG = """\
structured query syntax over [[Page Title]] operands, nestable:
  {and: [[A]] [[B]]}          blocks referencing both A and B
  {or: [[A]] [[B]]}           blocks referencing either A or B
  {and: [[A]] {not: [[B]]}}   blocks referencing A but not B
"not" is only valid nested inside an "and" clause (matching Roam) --
a bare {not: ...} or one nested inside {or: ...} is an error.

--expand makes [[X]] also match blocks that reference some page Y
which itself references X (one hop of transitivity), in addition to
blocks that reference X directly.

When the query's total is 0, the output also lists a per-[[Page]]
block count for each operand, so you can tell an empty operand (typo,
wrong title) apart from operands that individually have matches but
whose combination doesn't.

example:
  pkm query "{and: [[Project Alpha]] {not: [[Done]]}}"
"""

_TODOS_EPILOG = """\
lists every open todo block ({{TODO}}, {{DOING}} or {{WAITING}}, not
{{DONE}}), grouped by page. A due date is shown in the marker, as in
{{TODO | due: 2026-12-25}}; a todo with none has "(written <day>)", the
day the block was created, after its ^uid.

--due keeps the todos due in a period:
  overdue      before today
  today        today
  week         today and the next six days
  none         no due date
  YYYY-MM-DD   that day
"today" is this machine's day. --status lists one status, done
included; the default, open, is every status but done.

A todo's topic is shown after its ^uid, as "(topic Work)", or as "topic"
with --json, left out when it has none. It is the first of these that
gives one:
  - the "topic:" in its marker, as in {{TODO | topic: Work}}, or that of
    the todo it is nested under
  - the line it is under
  - the title of its page, unless that is TODO or a daily note
--topic NAME keeps one topic's todos, whatever the case, and --topic none
those that have no topic. No filter changes a todo's topic. The total
counts the todos shown.

Everything below a block starting with "[[conflict]] " is left out: that
is where a conflict saves its copies, but a todo you put there yourself
is not listed either.

examples:
  pkm todos -p "Project Alpha"
  pkm todos --due overdue
  pkm todos --due week --status waiting
  pkm todos --topic Work
"""

_CHANGED_EPILOG = """\
lists blocks whose edit time falls in [since, until), grouped by page.

DAY is today (default), yesterday, or an explicit YYYY-MM-DD date --
resolved to that one calendar day's window. Give --since (optionally
with --until) instead for a custom window; DAY and --since are
mutually exclusive. Each of --since/--until accepts a YYYY-MM-DD date
(local midnight) or a full ISO datetime; --until defaults to now and
is exclusive.

Only the latest edit time is kept per block, so one edited yesterday
and again today shows up only under today. Deleted blocks are
invisible. A move, indent, or page-rename rewrite counts as an edit,
same as a text change.

examples:
  pkm changed
  pkm changed yesterday
  pkm changed --since 2026-09-01 --until 2026-09-08 -p "Project Alpha"
"""

_CURRENT_WORK_EPILOG = """\
lists the pages edited lately in clusters: pages joined by the links
written in the blocks edited in that time. A cluster is named after its
most linked page, and the latest edited comes first. Lines of daily notes
that link to a cluster follow its pages, each with its ^uid. Pages that
link to no other edited page are listed under "Not in a cluster".

A page that many pages link to does not join others together. An edit
that changed many pages at once, such as a rename or an import, does not
count; the last line says how many pages that leaves out.

--days is 7, 14 (default) or 28.

examples:
  pkm current-work
  pkm current-work --days 28 --json
"""

_SAVE_EPILOG = """\
creates one or more blocks. A single-line TEXT creates one block;
multi-line TEXT (or piped via stdin using "-") is parsed as an
outline: each 2-space indent step (a tab also counts as one level)
nests one level deeper than its parent line. A line may not jump more
than one level deeper than the line before it.

--parent nests the new block(s) under an existing block, given as
either "## Heading" (a heading at that level with that exact text --
if more than one matches, the first in document order; created at
page top level first if no heading at that level and text exists) or
"((uid))" (an existing block's uid). Without --parent, blocks are
appended at page top level. Without -p/--page, the target is today's
daily note or, with --todo, the page "TODO".

--todo makes only the top-level item(s) todos, due today:
{{TODO | due: YYYY-MM-DD}}. --due DATE sets another date. An item that
already starts with a todo marker, whatever its status, becomes {{TODO}}
and keeps the date it has, or its lack of one, unless --due is given.
DATE is one of:
  YYYY-MM-DD        that day
  today, tomorrow
  a weekday name    the next one, never today (friday or fri)
  none              no due date
"today" is this machine's day.

--topic NAME, also with --todo, puts a topic in the marker:
{{TODO | due: YYYY-MM-DD | topic: NAME}}. A todo under a line, or on a
page that is not TODO or a daily note, has a topic without one; see
`pkm todos --help`. NAME loses the # of a tag, any ((uid)) and the
characters a marker cannot hold: { } [ ] ` | and line breaks. An item's
own topic stays unless --topic is given, and none clears it.

A line beginning "# ", "## " or "### " becomes a real heading block at
that level (1-3); the hashes are not stored as text. "#Tag" (no space)
is a tag, not a heading, and is stored as written -- as is "#### " and
deeper, since blocks only carry levels 1-3.

example:
  pkm save "Buy milk" --todo
  pkm save "Book the room" --todo --due friday --topic Work
  printf "Groceries\\n  Milk\\n  Eggs\\n" | pkm save - --parent "## Notes"
"""

_UPDATE_EPILOG = """\
updates a block's text, or its status, date and topic as a todo. The uid
goes without the ^ it is printed with. Give either TEXT or a todo change,
not both. TEXT may be "-" to read replacement text from stdin.

A todo change is any of one status (-D {{DONE}}, -T {{TODO}}, --doing
{{DOING}}, --waiting {{WAITING}}), --due DATE and --topic NAME. It
changes only the todo marker, and what is not given stays as it is. A
block that is not a todo becomes one, {{TODO}} unless a status is given,
and due today unless --due is given or it is marked done. DATE is one of:
  YYYY-MM-DD        that day
  today, tomorrow
  a weekday name    the next one, never today (friday or fri)
  none              clears the due date
"today" is this machine's day. NAME is as for `pkm save`; none clears the
marker's topic, which leaves the todo the one its place gives.

Text updates are hash-guarded, but the write always wins -- it is
never rejected. `update` records the hash of the text you fetched; if
the block changed since then (another writer got there first), your
new text is still applied, and the text you overwrote is preserved,
unmodified, as a child of a "[[conflict]] ..." header block appended
to today's daily note -- find it via `pkm search`/`pkm refs
conflict` and merge by hand if needed. If the block was deleted
underneath you, your text lands on today's daily note the same way,
under a header saying the server no longer has the block (plus a
"heading change skipped" note if TEXT also changed its heading level).

A TEXT beginning "# ", "## " or "### " makes the block a heading at
that level; TEXT without those hashes makes it plain text, clearing any
heading it had. A todo change never touches the heading level. Since
`pkm get` prints a heading AS "## text", a fetch-then-update round trip
preserves the level on its own.

A uid starting with "-" (from an import, or created by an older version --
no uid this CLI mints ever starts that way) looks like an option to
argparse -- address it with "--", putting any flag before it:
pkm update -- -abc123wxyz9 "new text" or pkm update -D -- -abc123wxyz9

example:
  pkm update abcd1234wxyz "Finalize the report"
  pkm update abcd1234wxyz -D
  pkm update abcd1234wxyz --waiting --due friday
  pkm update abcd1234wxyz --topic Work
"""

_UPLOAD_EPILOG = """\
uploads FILE to the server's asset store and prints its URL. Unless
--no-block is given, a block linking the asset is also created (on
-p PAGE, default today's daily note; optionally nested under
--parent, same "## Heading"/"((uid))" forms as `pkm save`). The block
text depends on FILE's mime type: an image (image/*) embeds as
"![filename](url)", a PDF (application/pdf) links via the
{{[[pdf]]: url}} viewer macro, anything else links as a plain
"[filename](url)".

example:
  pkm upload ./diagram.png
  pkm upload ./report.pdf --parent "## Attachments"
  pkm upload ./data.csv --no-block
"""

_BATCH_EPILOG = """\
applies a JSON array of {"command": "...", "params": {...}} objects,
read from stdin, as one atomic write. Commands and their params:

  create   {page, text, parent?, index?, as?}
      appends one block. "as": "name" lets later commands in the same
      batch reference the created block via a parent/uid param of
      "{{name}}". Use each "as" name once per batch, and only after the
      command that makes it. A text beginning "# ", "## " or "### " becomes a
      heading block at that level (1-3), hashes not stored; a heading
      created this way also satisfies a later "## Heading" parent for
      the same level and text rather than creating a second one.
  todo     same params as create, plus due? and topic?; the text is stored
      as a todo due today, or on "due": "YYYY-MM-DD", "today",
      "tomorrow", a weekday name (the next one, never today), or "none"
      for no date. "topic": "NAME" puts a topic in its marker. A text
      that already starts with a todo marker, whatever its status,
      becomes {{TODO}} and keeps the date and topic it has, or its lack
      of one, unless "due" or "topic" is given.
  update   {uid, text}
      replaces a block's text (uid may be "{{alias}}"). A text
      beginning "# ", "## " or "### " sets the heading level; text
      without hashes clears it. Unlike standalone `pkm update`, batch
      update carries NO hash guard: it always overwrites, and never
      preserves a concurrent edit. It also costs
      two ops (update_text, set_heading) against the server's 500-op
      batch limit, so an update-heavy batch tops out at half the command
      count you might expect -- the client does not split an oversized
      batch, it just rejects it.
  mark     {uid, mark?, due?, topic?}
      sets a todo's status, date and topic, leaving the rest of its text
      and its heading level alone (uid may be "{{alias}}"). "mark" is
      "TODO", "DOING", "WAITING" or "DONE"; "due" and "topic" are as for
      todo, "none" clearing the date or topic. Give at least one; what is
      not given stays as it is. A block that is not a todo becomes one,
      due today unless "due" says otherwise or it is marked "DONE". It
      applies to the text as earlier commands in this batch left it, and
      is hash-guarded like `pkm update`: text changed by another writer
      since the batch read it is kept under a "[[conflict]] ..." header
      on today's daily note.
      A uid no block has fails the whole batch before anything is sent,
      where an update of one is skipped.
  move     {uid, page, parent?, index?}
      relocates a block to page/parent (uid and parent may use
      "{{alias}}"). Unlike create/todo/outline, move's "## Heading"
      destination is NOT created if missing -- the whole batch fails
      during planning (before any op is applied) if it doesn't
      already exist on the page.
  delete   {uid}
      removes a block (uid may be "{{alias}}").
  outline  {page, parent?, items}
      creates a nested outline; items is a list of strings and
      nested lists, one nesting level per indent, e.g.
      ["Groceries", ["Milk", "Eggs"]]. An item text beginning "# ",
      "## " or "### " becomes a heading at that level (1-3), same as
      create.

parent (create/todo/outline) accepts, and move's destination accepts
except where noted:
  "## Heading"   a heading at that level with that exact text -- if
                 more than one matches (on the page, or created
                 earlier in this batch), the first in document order;
                 create/todo/outline create it once at page top level
                 if no heading at that level and text exists yet --
                 repeating the same missing "## Heading" (same page,
                 same level, same text) elsewhere in the batch reuses
                 that one heading rather than creating it again (a
                 different page, level, or text makes its own
                 heading). move requires a matching heading to already
                 exist; see above.
  "((uid))"      an existing block's uid
  "{{alias}}"    a block created earlier in this same batch via "as"

"index" (create/todo/move only) is a 0-based position among the parent's
(or, for move, the destination's) current children; past the end
appends. It counts against the page as earlier commands in this batch
have left it, not as originally fetched: their creates, moves and
deletes all count. "index": 0 twice in one batch puts the second create
first; a delete then an indexed create counts against the survivors. An
indexed move lands at its final position, measured among the
destination's children without the moving block itself.

An update, move or delete whose uid no longer exists, a create or move
whose parent no longer exists, or a move under the block itself or one
of its descendants, is skipped by the server rather than failing the
batch: the other commands still apply, each skipped op is printed with
where its note or text landed on today's daily page, and the command
exits 1. A mark of a block deleted earlier in the batch, or since the
batch read it, is skipped the same way. The batch is committed by then,
so fix the skipped ops on their own; re-running it repeats the rest. A
"((uid))" parent and the uid of a mark are checked before anything is
sent, so a mistyped one fails the whole batch instead. So does any
malformed uid, such as one with the ^ it is printed with.

example:
  pkm batch <<'EOF'
  [
    {"command": "create",
     "params": {"page": "Groceries", "text": "Shopping list",
                "as": "list"}},
    {"command": "todo",
     "params": {"page": "Groceries", "parent": "{{list}}",
                "text": "Buy milk", "due": "friday"}},
    {"command": "outline",
     "params": {"page": "Groceries", "parent": "## Notes",
                "items": ["Aisle 4", ["Oat milk", "Almond milk"]]}},
    {"command": "mark",
     "params": {"uid": "abcd1234wxyz", "mark": "WAITING",
                "due": "friday"}}
  ]
  EOF
"""

_ASSETS_EPILOG = """\
examples:
  # find images by their LLM-generated description or filename
  pkm assets search "bar chart revenue"

  # queue undescribed images for description; --force retries failures
  pkm assets scan
  pkm assets scan --force

search output: one asset per block — filename (mime, size, status), URL
path usable in a block as ![](url), then the description when present.
scan requires the server to have image descriptions enabled
(OPENAI_API_KEY set); when disabled it prints the reason and exits 1.
"""

_MIGRATE_TITLES_EPILOG = """\
audit by default: title canonicalization is reviewed first and the
digest is printed for any later apply step.
It does not run automatically on startup; operators must invoke it
manually after reviewing the audit.

flags:
  --apply DIGEST   apply exactly the audited plan for DIGEST
  --json           raw JSON payload instead of human output

examples:
  pkm migrate-titles
  pkm migrate-titles --json
  pkm migrate-titles --apply DIGEST
  pkm migrate-titles --apply DIGEST --json
"""


_RENAME_EPILOG = """\
renames TITLE to NEW_TITLE, rewriting every [[link]], #tag, and attr::
reference to TITLE found in block text so it points at NEW_TITLE
instead. Renaming is case-sensitive, like page titles generally --
"Ai" and "AI" are different pages -- and does not apply to daily-note
pages (e.g. "July 26th, 2026"), which cannot be renamed.

If NEW_TITLE already names an existing page, the rename is refused
unless --allow-merge is given. With --allow-merge, TITLE's page is
merged into NEW_TITLE instead: TITLE's top-level blocks are appended
after NEW_TITLE's existing ones, every reference to TITLE is rewritten
to NEW_TITLE, and TITLE's now-empty page row is dropped. This cannot
be undone, so it is never the default.

flags:
  --allow-merge   merge into NEW_TITLE if it already exists, instead
                  of failing with an error
  --json          raw JSON payload instead of a one-line summary

examples:
  pkm rename "Old Title" "New Title"
  pkm rename "Draft" "Machine Learning" --allow-merge
"""

_LOCAL_EPILOG = """\
examples:
  # list Local copy:: links whose file is missing, not downloaded or unreadable
  pkm local check
  pkm local check --json

exit status: 0 clean, 1 problems found, 2 local files not configured
"""

_GOODLINKS_EPILOG = """\
examples:
  # list Local copy:: Goodlinks links whose saved page is gone
  pkm goodlinks check
  pkm goodlinks check --json

exit status: 0 clean, 1 problems found, 2 Goodlinks not configured
"""


def _login_http(url: str) -> httpx2.Client:
    return httpx2.Client(base_url=url)  # seam: tests inject a TestClient


def _emit(data: BaseModel, rendered: str, as_json: bool) -> None:
    # minified: agent loops resend tool output every turn.
    # Dumping the contract model, not the raw body, is what makes --json
    # and the rendered output two views of the same validated payload.
    print(data.model_dump_json() if as_json else rendered, end="")
    if as_json:
        print()


def cmd_login(args: argparse.Namespace) -> int:
    url = args.url.rstrip("/")
    if args.password_stdin:
        password = sys.stdin.readline().rstrip("\n")
    else:
        password = getpass.getpass(f"password for {url}: ")
    token = client_api.login(url, password, http=_login_http(url))
    client_api.save_config(CliConfig(url=url, token=token))
    print(f"logged in — config saved to {client_api.config_path()}")
    return 0


def cmd_get(args: argparse.Namespace, client: PkmClient) -> int:
    target = args.target
    if target in _RELATIVE:
        page_title = canonical_daily_title(
            date.today() + timedelta(days=_RELATIVE[target]))
    else:
        page_title = as_raw_title(target)
        if UID_RE.fullmatch(target):
            try:
                block_payload = client.get_block(target)
                if args.section:
                    print("--section only applies to pages", file=sys.stderr)
                    return 1
                if args.depth:
                    clipped = clip_depth([block_payload.block], args.depth)[0]
                    block_payload = BlockPayload(
                        page=block_payload.page, block=clipped,
                        breadcrumbs=block_payload.breadcrumbs,
                        block_ref_texts=block_payload.block_ref_texts)
                _emit(block_payload,
                      render_block(block_payload, args.uids,
                                   resolve_refs=args.resolve_refs), args.json)
                return 0
            except ApiError as e:
                if e.status != 404:
                    raise
    payload = client.get_page(page_title)
    blocks = payload.blocks
    if args.section:
        blocks = select_section(blocks, args.section)
    if args.depth:
        blocks = clip_depth(blocks, args.depth)
    payload = PagePayload(
        page=payload.page, blocks=blocks, backlinks=payload.backlinks,
        block_ref_texts=payload.block_ref_texts,
        block_ref_counts=payload.block_ref_counts)
    _emit(payload, render_page(payload, args.uids,
                               resolve_refs=args.resolve_refs), args.json)
    return 0


def cmd_search(args: argparse.Namespace, client: PkmClient) -> int:
    payload = client.search(args.term, limit=args.limit, exact=args.exact)
    _emit(payload, render_search(payload, compact=args.compact), args.json)
    return 0


def cmd_refs(args: argparse.Namespace, client: PkmClient) -> int:
    title = as_raw_title(args.title)
    backlinks = client.get_backlinks(title)
    _emit(backlinks, render_backlinks(title, backlinks), args.json)
    return 0


def cmd_query(args: argparse.Namespace, client: PkmClient) -> int:
    payload = client.run_query(args.expr, expand=args.expand)
    _emit(payload, render_groups(payload), args.json)
    return 0


def cmd_todos(args: argparse.Namespace, client: PkmClient) -> int:
    today = datetime.now().date()
    when = None if args.due is None else parse_when(args.due, today)
    topic = given_topic(args.topic)
    listed = list_todos(client, page=args.page, status=args.status,
                        when=when, topic=topic)
    _emit(with_topics(listed.payload, listed.topics),
          render_todos(listed.payload, listed.topics, local_day), args.json)
    return 0


def cmd_changed(args: argparse.Namespace, client: PkmClient) -> int:
    if args.day is not None and args.since is not None:
        print("DAY and --since are mutually exclusive", file=sys.stderr)
        return 1
    since, until = args.since, args.until
    if since is None:
        try:
            since_date, until_date = resolve_day(args.day or "today",
                                                 date.today())
        except ChangedWindowError as e:
            print(str(e), file=sys.stderr)
            return 1
        since = since_date.isoformat()
        if until is None:
            until = until_date.isoformat()
    payload = client.changed(since, until=until, page=args.page,
                             limit=args.limit)
    _emit(payload, render_changed(payload, local_tz(datetime.now().astimezone())),
         args.json)
    return 0


def cmd_current_work(args: argparse.Namespace, client: PkmClient) -> int:
    payload = client.work_clusters(args.days)
    _emit(payload, render_clusters(payload), args.json)
    return 0


def _read_text_arg(text: str | None) -> str:
    if text is None or text == "-":
        return sys.stdin.read()
    return text


def cmd_save(args: argparse.Namespace, client: PkmClient) -> int:
    for flag, word in (("--due", args.due), ("--topic", args.topic)):
        if word is not None and not args.todo:
            print(f"{flag} needs --todo", file=sys.stderr)
            return 1
    text = _read_text_arg(args.text)
    today = date.today()  # after stdin, which can take past midnight
    save_ops = save_blocks(client, text, page=raw_page(args.page),
                           parent=args.parent, todo=args.todo,
                           due=given_due(args.due, today),
                           topic=given_topic(args.topic), today=today)
    for op in save_ops:
        print(f"created ^{op.uid}")
    return 0


def cmd_update(args: argparse.Namespace, client: PkmClient) -> int:
    marks: set[TodoState] = set(args.marks or ())
    todo_change = (bool(marks) or args.due is not None
                   or args.topic is not None)
    if len(marks) > 1 or (args.text is not None) == todo_change:
        print("give either TEXT, or a todo change: any of one status (-D, -T,"
              " --doing or --waiting), --due DATE and --topic NAME",
              file=sys.stderr)
        return 1
    if todo_change:
        today = date.today()
        edit_block(client, args.uid, mark=marks.pop() if marks else None,
                   due=given_due(args.due, today),
                   topic=given_topic(args.topic), today=today)
    else:
        new_text = _read_text_arg(args.text)
        if args.text in (None, "-"):
            new_text = new_text.rstrip("\n")
        edit_block(client, args.uid, text=new_text, today=date.today())
    print(f"updated ^{args.uid}")
    return 0


def cmd_upload(args: argparse.Namespace, client: PkmClient) -> int:
    if args.no_block:
        print(client.upload(Path(args.file)).url)
        return 0
    linked = upload_and_link(client, Path(args.file),
                             page=raw_page(args.page),
                             parent=args.parent)
    print(linked.url)
    print(f"created ^{linked.uid}")
    return 0


def cmd_batch(args: argparse.Namespace, client: PkmClient) -> int:
    raw = sys.stdin.read()
    try:
        commands = json.loads(raw)
    except ValueError as e:
        print(f"stdin is not valid JSON: {e}", file=sys.stderr)
        return 1
    # BuildError from validation/planning propagates to main()'s handler
    # below, same as every other planning error.
    ack = apply_batch(client, commands, today=date.today())
    print(render_ops_ack(ack))
    # a skipped op usually means a mistyped or stale uid: not a clean run.
    # Exit 1 here means "committed, partly skipped", never "nothing
    # happened", so say so where a script checking the status will see it.
    if ack.skipped:
        print(f"pkm batch: {len(ack.skipped)} op(s) skipped; the rest were"
              " committed, do not re-run the batch", file=sys.stderr)
        return 1
    return 0


def cmd_assets(args: argparse.Namespace, client: PkmClient) -> int:
    if args.assets_action == "search":
        print(render_assets(client.search_assets(args.query,
                                                 limit=args.limit)))
        return 0
    result = client.scan_assets(force=args.force)
    if not result.enabled:
        print(f"image descriptions are disabled: {result.reason}",
              file=sys.stderr)
        return 1
    print(f"queued {result.queued} asset(s) for description")
    return 0


def cmd_local(args: argparse.Namespace, client: PkmClient) -> int:
    payload = client.local_check()
    if args.json:
        print(payload.model_dump_json())
    if not payload.enabled:
        print("local files are not configured on the server"
              " (set local_docs_root in config.json)", file=sys.stderr)
        return 2
    if not args.json:
        print(render_local_check(payload))
    return 1 if payload.problems else 0


def cmd_goodlinks(args: argparse.Namespace, client: PkmClient) -> int:
    payload = client.goodlinks_check()
    if args.json:
        print(payload.model_dump_json())
    if not payload.enabled:
        print("Goodlinks is not configured on the server"
              " (write the API token to the goodlinks_key file)", file=sys.stderr)
        return 2
    if not args.json:
        print(render_goodlinks_check(payload))
    return 1 if payload.problems else 0


def cmd_migrate_titles(args: argparse.Namespace, client: PkmClient) -> int:
    if args.apply is None:
        payload = client.audit_title_migration()
        _emit(payload, render_title_migration_audit(payload), args.json)
        return 0
    payload = client.apply_title_migration(args.apply)
    _emit(payload, render_title_migration_apply(payload), args.json)
    return 0


def cmd_rename(args: argparse.Namespace, client: PkmClient) -> int:
    try:
        payload = client.rename_page(as_raw_title(args.title), as_raw_title(args.new_title),
                                     allow_merge=args.allow_merge)
    except ApiError as e:
        if e.status == 409 and not args.allow_merge:
            print(f"{e.message} — pass --allow-merge to merge into the"
                 " existing page", file=sys.stderr)
            return 1
        raise
    _emit(payload, render_rename(as_raw_title(args.title), payload) + "\n", args.json)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pkm", description="CLI for the PKM server")
    sub = parser.add_subparsers(dest="command", required=True)

    def _add(name: str, help: str, epilog: str) -> argparse.ArgumentParser:
        # every verb gets a worked example in its own --help: agents call
        # `pkm <verb> --help` in isolation and need it self-sufficient.
        return sub.add_parser(
            name, help=help,
            formatter_class=argparse.RawDescriptionHelpFormatter,
            epilog=epilog)

    p = _add("login", "log in and save the session", _LOGIN_EPILOG)
    p.add_argument("--url", default="http://127.0.0.1:8974")
    p.add_argument("--password-stdin", action="store_true",
                   help="read the password from stdin instead of a prompt")

    def _common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--json", action="store_true",
                       help="raw JSON payload instead of markdown")

    p = _add("get", "fetch a page, daily note, or block", _GET_EPILOG)
    p.add_argument("target",
                   help='page title, uid, or today/yesterday/tomorrow')
    p.add_argument("--uids", action="store_true",
                   help="annotate blocks with ^uid markers")
    p.add_argument("--resolve-refs", action="store_true",
                   help="inline ((uid)) block refs as '\"text\" ((uid))'")
    p.add_argument("--section", default=None, metavar='"## Heading"',
                   help="only the subtree under this heading/block text --"
                        " marked specs match level and exact text, bare"
                        " text matches regardless of heading")
    p.add_argument("--depth", type=int, default=None,
                   help="clip nesting deeper than N levels")
    _common(p)

    p = _add("search", "full-text search", _SEARCH_EPILOG)
    p.add_argument("term")
    p.add_argument("--limit", type=int, default=10)
    p.add_argument("--exact", action="store_true",
                   help="match whole words only (no prefix wildcard)")
    p.add_argument("--compact", action="store_true",
                   help="titles and uids only, no snippets")
    _common(p)

    p = _add("refs", "backlinks for a page", _REFS_EPILOG)
    p.add_argument("title")
    _common(p)

    p = _add("query", "structured {and:/or:/not:} query", _QUERY_EPILOG)
    p.add_argument("expr")
    p.add_argument("--expand", action="store_true",
                   help="[[X]] also matches blocks referencing a page that"
                        " itself references X (one hop)")
    _common(p)

    p = _add("todos", "list todo blocks by date, topic and status",
             _TODOS_EPILOG)
    p.add_argument("-p", "--page", default=None)
    p.add_argument("--due", default=None, metavar="WHEN",
                   help="overdue, today, week, none or YYYY-MM-DD")
    p.add_argument("--topic", default=None, metavar="NAME",
                   help="one topic's todos, or none for those without")
    p.add_argument("--status", type=str.lower, default="open",
                   choices=get_args(StatusFilter),
                   help="default: open, every status but done")
    _common(p)

    p = _add("current-work", "list the pages edited lately, in clusters",
             _CURRENT_WORK_EPILOG)
    p.add_argument("--days", type=int, default=14,
                   choices=get_args(WorkDays.__value__))
    _common(p)

    p = _add("changed", "list blocks changed in a time window",
             _CHANGED_EPILOG)
    p.add_argument("day", nargs="?", default=None, metavar="DAY",
                   help="today (default), yesterday, or YYYY-MM-DD")
    p.add_argument("--since", default=None,
                   help="YYYY-MM-DD or ISO datetime -- mutually exclusive"
                        " with DAY")
    p.add_argument("--until", default=None,
                   help="YYYY-MM-DD or ISO datetime, exclusive"
                        " (default: now)")
    p.add_argument("-p", "--page", default=None)
    p.add_argument("--limit", type=int, default=500)
    _common(p)

    p = _add("save", "create block(s); outline via stdin", _SAVE_EPILOG)
    p.add_argument("text", nargs="?", default=None,
                   help='block text, or "-" for stdin (multi-line = outline)')
    p.add_argument("-p", "--page", default=None,
                   help="target page (default: today's daily note, or TODO "
                        "with --todo)")
    p.add_argument("--parent", default=None,
                   help='"## Heading" (created if missing) or "((uid))"')
    p.add_argument("--todo", action="store_true",
                   help="make each top-level item a todo, due today")
    p.add_argument("--due", default=None, metavar="DATE",
                   help=f"with --todo: {_DATE_HELP}")
    p.add_argument("--topic", default=None, metavar="NAME",
                   help="with --todo: the topic to put in its marker")

    p = _add("update", "update a block's text or task state", _UPDATE_EPILOG)
    p.add_argument("uid")
    p.add_argument("text", nargs="?", default=None)
    states: list[tuple[list[str], TodoState]] = [
        (["-D", "--done"], "DONE"), (["-T", "--todo"], "TODO"),
        (["--doing"], "DOING"), (["--waiting"], "WAITING")]
    for flags, state in states:
        p.add_argument(*flags, dest="marks", action="append_const",
                       const=state, help=f"mark {{{{{state}}}}}")
    p.add_argument("--due", default=None, metavar="DATE",
                   help=f"set the due date: {_DATE_HELP}")
    p.add_argument("--topic", default=None, metavar="NAME",
                   help="set the marker's topic, or none to clear it")

    p = _add("upload", "upload a file and link it in a page",
             _UPLOAD_EPILOG)
    p.add_argument("file")
    p.add_argument("-p", "--page", default=None)
    p.add_argument("--parent", default=None)
    p.add_argument("--no-block", action="store_true",
                   help="upload only; print the URL, create no block")

    _add("batch", "apply a JSON array of commands from stdin atomically",
         _BATCH_EPILOG)

    p = _add("assets", "search asset descriptions / queue a describe scan",
             _ASSETS_EPILOG)
    sub_assets = p.add_subparsers(dest="assets_action", required=True)
    sp = sub_assets.add_parser("search", help="search descriptions+filenames")
    sp.add_argument("query")
    sp.add_argument("--limit", type=int, default=50)
    sub_assets.add_parser("scan", help="queue undescribed images") \
        .add_argument("--force", action="store_true",
                      help="also retry previously failed images")

    p = _add("local", "check Local copy:: links against the server's disk",
             _LOCAL_EPILOG)
    sub_local = p.add_subparsers(dest="local_action", required=True)
    sp = sub_local.add_parser("check", help="report missing, evicted or unreadable local files")
    _common(sp)

    p = _add("goodlinks", "check Local copy:: Goodlinks links against the Goodlinks library",
             _GOODLINKS_EPILOG)
    sub_goodlinks = p.add_subparsers(dest="goodlinks_action", required=True)
    sp = sub_goodlinks.add_parser("check", help="report links Goodlinks no longer has")
    _common(sp)

    p = _add("migrate-titles", "audit or apply the title migration",
             _MIGRATE_TITLES_EPILOG)
    p.add_argument("--apply", metavar="DIGEST", default=None,
                   help="apply exactly the audited plan for DIGEST")
    _common(p)

    p = _add("rename", "rename a page, rewriting references to it",
             _RENAME_EPILOG)
    p.add_argument("title")
    p.add_argument("new_title")
    p.add_argument("--allow-merge", action="store_true",
                   help="merge into new_title if it already exists")
    _common(p)

    return parser


_HANDLERS: dict[str, Callable[[argparse.Namespace, PkmClient], int]] = {
    "get": cmd_get, "search": cmd_search, "refs": cmd_refs,
    "query": cmd_query, "todos": cmd_todos, "changed": cmd_changed,
    "current-work": cmd_current_work,
    "save": cmd_save, "update": cmd_update, "upload": cmd_upload,
    "batch": cmd_batch, "assets": cmd_assets, "local": cmd_local,
    "goodlinks": cmd_goodlinks,
    "migrate-titles": cmd_migrate_titles, "rename": cmd_rename,
}


def main(argv: list[str] | None = None,
         make_client: Callable[[], PkmClient] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.command == "login":
            return cmd_login(args)
        if make_client is None:
            make_client = lambda: PkmClient(client_api.load_config())  # noqa: E731
        return _HANDLERS[args.command](args, make_client())
    except (ApiError, BuildError, ConfigError, RenderError,
            TodoWordError) as e:
        print(str(e), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
