# pattern: Imperative Shell
"""The PKM's MCP tools: thin wrappers over PkmClient, the shared write
workflows in `pkm.client.workflows`, and the pure renderers. The only
thing this file owns is how a result is phrased for an LLM, and the tool
docstrings, which are the LLM-facing contracts.

`pkm.mcp.server` registers these on an `MCPServer`. They live apart from it
because constructing an `MCPServer` configures the root logger, and the
web server imports these signatures (the
assistant's write preview) without running an MCP server."""
from __future__ import annotations

import inspect
from collections.abc import Callable, Sequence
from datetime import date, datetime
from pathlib import Path
from types import NoneType, UnionType
from typing import Annotated, Union, get_args, get_origin

from pydantic import TypeAdapter, WithJsonSchema, WrapValidator
from pydantic_core import PydanticCustomError

from pkm.client import api as client_api
from pkm.client.api import PkmClient
from pkm.client.workflows import (apply_batch, edit_block, list_todos,
                                  raw_page, save_blocks, upload_and_link)
from pkm.contracts.ops import BlockUid, ExpectedBlock
from pkm.contracts.responses import WorkDays
from pkm.contracts.titles import RawTitle
from pkm.local_time import local_day, local_time
from pkm.todo import (StatusFilter, TodoState, given_due, given_topic,
                      parse_when)
from pkm.render import (render_assets, render_backlinks_bounded,
                        render_block_bounded, render_changed_bounded,
                        render_clusters_bounded, render_groups_bounded,
                        render_ops_ack, render_rename,
                        render_page_bounded, render_search,
                        render_todos_bounded)

_client_factory = lambda: PkmClient(client_api.load_mcp_config())  # noqa: E731
_cached_client: PkmClient | None = None
# Set by `pkm-mcp --require-expect`, as the in-app assistant starts it.
# There every update_block and batch has passed the approval card, which
# always sets `expect` (`[]` when the call names no stored block) and
# refuses one from the model; a call without it means the card's input
# never reached this tool, so it is refused rather than run unguarded.
_require_expect = False
# Also stays under Claude Code's default MCP token cap on its `chars / 4`
# estimate, for a pkm-mcp started without --max-chars.
DEFAULT_MAX_CHARS = 45_000
# The result size every read tool (`READ_TOOL_NAMES`) declares to Claude Code
# through its `anthropic/maxResultSizeChars` meta. Claude Code saves a longer
# result to a file instead of passing it on (50,000 characters for a tool
# that declares nothing), so --max-chars stays at or under it.
MAX_RESULT_CHARS = 100_000
_max_chars = DEFAULT_MAX_CHARS


def _client() -> PkmClient:
    global _cached_client
    if _cached_client is None:
        _cached_client = _client_factory()
    return _cached_client


def require_expect() -> None:
    """From now on, update_block and batch refuse a call without `expect`."""
    global _require_expect
    _require_expect = True


def set_max_chars(n: int) -> None:
    """From now on, get_page and get_block outline, and the list tools cut
    to a partial list, past `n` characters."""
    global _max_chars
    _max_chars = n


def _card_expect(tool: str, expect: Sequence[ExpectedBlock] | None
                 ) -> Sequence[ExpectedBlock]:
    """The `expect` tool `tool` forwards, checked before any request."""
    if expect is not None:
        return expect
    if _require_expect:
        raise ValueError(
            f"{tool}: no expect argument, so nothing was written: in the "
            "PKM assistant the approval card always sets it")
    return ()


def get_page(title: RawTitle, resolve_refs: bool = False) -> str:
    """Fetch a page as a markdown outline. Blocks are annotated with
    trailing ^uid markers usable with update_block/batch. `title` may be
    a daily-note title like 'July 19th, 2026'. resolve_refs=True inlines
    ((uid)) block refs as '"referenced text" ((uid))'. A page past a size
    limit comes back as an outline headed "(Outline only: ...)" instead;
    its ^uids fetch the parts with get_block. Pick the part that answers
    the question rather than fetching them all."""
    return render_page_bounded(_client().get_page(title), _max_chars,
                               resolve_refs=resolve_refs)


def get_block(uid: BlockUid, resolve_refs: bool = False) -> str:
    """Fetch one block's subtree (with its page and breadcrumb context)
    as markdown with ^uid markers. resolve_refs=True inlines ((uid)) block
    refs as '"referenced text" ((uid))'. A subtree past a size limit comes
    back as an outline headed "(Outline only: ...)" instead; its ^uids
    fetch the parts with get_block. Pick the part that answers the
    question rather than fetching them all."""
    return render_block_bounded(_client().get_block(uid), _max_chars,
                                resolve_refs=resolve_refs)


def search(q: str, limit: int = 20, exact: bool = False) -> str:
    """Full-text search over page titles and block text. exact=True
    matches whole words only (default prefix-matches the last term)."""
    return render_search(_client().search(q, limit=limit, exact=exact))


def query(expr: str, expand: bool = False) -> str:
    """Structured block query, Roam syntax: {and: [[A]] [[B]]},
    {or: ...}, {not: ...} (not only inside and). Operands are [[Page
    Title]] references. expand=True also matches blocks referencing a
    page that itself references the operand (one hop). An empty result
    includes per-operand match counts to steer the next query. Past a size
    limit the list is cut, says so, and says how to narrow it."""
    return render_groups_bounded(
        _client().run_query(expr, expand=expand), _max_chars,
        "Narrow it with another operand, e.g. {and: [[A]] [[B]]}.")


def backlinks(title: RawTitle) -> str:
    """Pages and blocks that reference [[title]], grouped by source page.
    Past a size limit the list is cut, says so, and says how to narrow it."""
    return render_backlinks_bounded(
        title, _client().get_backlinks(title), _max_chars)


def todos(page: str | None = None, due: str | None = None,
          topic: str | None = None, status: StatusFilter = "open") -> str:
    """List todo blocks grouped by page; optionally one page. `status` is
    'todo', 'doing', 'waiting', 'done' or 'open' (the default: every status
    but done). `due` keeps only the todos that are 'overdue', due 'today',
    due this 'week' (today and the next six days), due on a 'YYYY-MM-DD'
    day, or that have no due date ('none'). A due date is shown in the
    marker, as in {{TODO | due: 2026-12-25}}; a todo with none has
    '(written <day>)', the day the block was created, after its ^uid.
    A todo's topic is shown as '(topic <name>)' after its ^uid. It is the
    `topic:` in its marker, or that of the todo it is nested under, else the
    line it is under, else its page's title, unless that is TODO or a daily
    note. `topic` keeps one topic's todos, whatever the case it is written
    in, or with 'none' those that have no topic.
    Everything below a block starting with '[[conflict]] ' is left out:
    that is where a conflict saves its copies, but the user's own todos
    there are not listed either.
    Past a size limit the list is cut, says so, and says how to narrow it."""
    today = datetime.now().date()
    when = None if due is None else parse_when(due, today)
    wanted = given_topic(topic)
    listed = list_todos(_client(), page=page, status=status, when=when,
                        topic=wanted)
    return render_todos_bounded(
        listed.payload, listed.topics, local_day, _max_chars,
        "Narrow it with page=, topic=, due= or status=.")


def changed_blocks(since: str, until: str | None = None,
                   page: str | None = None, limit: int = 500) -> str:
    """List blocks whose edit time falls in [since, until), grouped by
    page, each line tagged new or edited. `since` and `until` are each
    either a 'YYYY-MM-DD' date (local midnight) or a full ISO datetime;
    `until` defaults to now and is exclusive, so "yesterday" is
    since=<yesterday's date>, until=<today's date>.

    Limits: only the LATEST edit time is stored per block, so one edited
    yesterday and again today shows up only under today, never both.
    Deleted blocks are invisible. Moving, indenting, or a page-rename
    rewrite counts as an edit, same as a text change.

    Past a size limit the list is cut, says so, and says how to narrow it."""
    payload = _client().changed(since, until=until, page=page, limit=limit)
    return render_changed_bounded(
        payload, local_time, _max_chars,
        "Narrow it with a shorter window or page=.")


def current_work(days: WorkDays = 14) -> str:
    """List what the user has been working on: the pages edited in the last
    7, 14 or 28 days, in clusters joined by the links written there. Each
    cluster has its pages, latest edited first, then the daily-note lines
    that link to it. The edited pages in no cluster come last. For the
    blocks that changed, use changed_blocks.

    Past a size limit the list is cut, says so, and says how to narrow it."""
    return render_clusters_bounded(
        _client().work_clusters(days), _max_chars,
        "Narrow it with a smaller days=.")


def save_note(text: str, page: str | None = None,
              parent: str | None = None, todo: bool = False,
              due: str | None = None, topic: str | None = None) -> str:
    """Create block(s). Multi-line `text` becomes an outline (2-space
    indent = nesting). A line beginning '# ', '## ' or '### ' becomes a
    real heading at that level (1-3) with the hashes stripped; '#Tag' (no
    space) and '#### ' or deeper stay literal text. `page` defaults to
    today's daily note, or to 'TODO' with todo=True, and is created if
    missing. `parent` is '## Heading' (created if missing) or '((uid))'.
    todo=True makes each top-level item a todo due today, as in
    {{TODO | due: 2026-12-25}}; an item that already starts with a todo
    marker, whatever its status, becomes {{TODO}} and keeps the date it
    has, or its lack of one. `due`, only with todo=True, sets another date:
    'YYYY-MM-DD', 'today', 'tomorrow', a weekday name (the next one, never
    today), or 'none' for no date. `topic`, only with todo=True, puts a
    topic in the marker, as in {{TODO | due: 2026-12-25 | topic: Work}}; a
    todo saved under a line or on a page of its topic needs none.
    Markdown pipe tables do not render; a table is a
    '{{table}}' block whose children are rows (first = header), each
    row's cells a chain of single children nested one level per column."""
    today = date.today()
    save_ops = save_blocks(_client(), text, page=raw_page(page), parent=parent,
                           todo=todo, due=given_due(due, today),
                           topic=given_topic(topic), today=today)
    return "\n".join(f"created ^{op.uid}" for op in save_ops)


def update_block(uid: BlockUid, text: str | None = None,
                 mark: TodoState | None = None, due: str | None = None,
                 topic: str | None = None,
                 expect: list[ExpectedBlock] | None = None) -> str:
    """Replace a block's text, or change it as a todo. Provide either
    `text`, or any of `mark` ('TODO', 'DOING', 'WAITING' or 'DONE'), `due`
    and `topic`. `due` is 'YYYY-MM-DD', 'today', 'tomorrow', a weekday name
    (the next one, never today), or 'none' to clear the date. `topic` is a
    name, or 'none' to clear the marker's own topic, which leaves the todo
    the one its place gives. Each keeps what the others set. A block that is
    not a todo becomes one, due today unless `due` says otherwise or it is
    marked 'DONE'. A `text` beginning '# ', '## ' or '### ' makes the block a
    heading at that level (1-3); '#Tag' (no space) and '#### ' or deeper
    stay literal text. Text without those hashes clears any heading it
    had. `mark`, `due` and `topic` change only the todo marker, never the
    rest of the text or the heading level. Concurrent-edit safe: the current
    text's hash rides along. `expect` is set by the PKM assistant's
    approval card, which refuses it from anyone else; leave it out."""
    guard = _card_expect("update_block", expect)
    today = date.today()
    edit_block(_client(), uid, text=text, mark=mark,
               due=given_due(due, today), topic=given_topic(topic),
               expect=guard, today=today)
    return f"updated ^{uid}"


def batch(commands: list[dict[str, object]],
          expect: list[ExpectedBlock] | None = None) -> str:
    """Apply several commands in ONE atomic transaction. Each item is
    {"command": ..., "params": {...}} with commands: create (page, text,
    parent?, index?, as?), todo (like create, plus due? and topic?: stored
    as a todo due today, or on `due`, which takes save_note's date words),
    update (uid, text), mark (uid, mark?: TODO, DOING, WAITING or DONE,
    due?, topic?; at least one: sets a todo's status, date and topic, or
    makes a plain block a todo, due today unless DONE or `due` is given;
    'none' clears a date or topic; the rest of the text stays;
    applies to the text as earlier commands in the batch left it), move
    (uid, page, parent?, index?), delete (uid), outline
    (page, parent?, items: nested string arrays). 'as' names a created
    block; later parents may reference it as '{{alias}}'; use each 'as'
    name once per batch, and only after the command that makes it. A
    '## Heading'
    parent is matched on the page or created once per batch: repeating
    the same spec across commands reuses the heading already created.
    'index' (create/todo/move) is a 0-based position among the parent's
    (or move's destination's) current children, past the end appends; it
    counts against the page as earlier commands in this same batch have
    left it, not as originally fetched. A create/todo/outline text
    beginning '# ', '## ' or '### ' becomes a heading at that level; an
    `update` text sets or clears the level the same way. An
    update/move/delete whose uid no longer exists, a create/move whose
    parent no longer exists, a move under the block itself or its
    descendant, or a mark of a block deleted earlier in the batch, is
    skipped rather than failing the batch (a skipped update's or mark's
    text goes to today's daily note); the result then starts with
    'warning:' and lists each skipped op and where its note landed, while
    the other ops were applied and committed (do not re-send the batch).
    A '((uid))' parent and a mark's uid are checked before sending, so a
    mistyped one fails the whole batch, as does any malformed uid, such
    as one with its '^'. `expect` is set by the PKM
    assistant's approval card, which refuses it from anyone else; leave
    it out."""
    guard = _card_expect("batch", expect)
    return render_ops_ack(apply_batch(_client(), commands, expect=guard,
                                      today=date.today()))


def upload_asset(path: str, page: str | None = None,
                 parent: str | None = None) -> str:
    """Upload a local file and link it from a page (default: today's
    daily note): images embed as ![](...), PDFs as the {{[[pdf]]}} macro,
    anything else as a plain link."""
    p = Path(path)
    if not p.is_file():
        raise ValueError(f"no such file: {path}")
    linked = upload_and_link(_client(), p, page=raw_page(page),
                             parent=parent)
    return f"{linked.url}\ncreated ^{linked.uid}"


def rename_page(title: RawTitle, new_title: RawTitle,
                allow_merge: bool = False) -> str:
    """Rename a page, rewriting every [[link]]/#tag/attr:: reference to it
    in block text so it points at new_title instead. Case-sensitive;
    daily-note pages cannot be renamed. If new_title already names an
    existing page, this fails unless allow_merge=True, in which case
    title's page is merged into new_title (its top-level blocks appended
    after new_title's, its page row then dropped) -- irreversible, so
    default to False and confirm with the user first."""
    result = _client().rename_page(title, new_title,
                                    allow_merge=allow_merge)
    return render_rename(title, result)


def search_assets(q: str, limit: int = 20) -> str:
    """Find uploaded images/files by LLM-generated image description or
    filename. Returns filename, status, a /assets/... URL embeddable in a
    block as ![](url), the description, and every block referencing the
    asset as 'in [[page title]] ((uid))' — cite those directly instead of
    searching for the asset's page with get_page. Images are described
    automatically after upload when the feature is enabled."""
    return render_assets(_client().search_assets(q, limit=limit))


def _as_sent(annotation: object) -> object:
    """`annotation`, or, for a string one (branded or not, or None), one that
    MCPServer and pydantic take as sent, publishing the same schema."""
    union = get_origin(annotation) in (Union, UnionType)
    kinds = set(get_args(annotation)) if union else {annotation}
    bases = kinds - {NoneType}
    if {getattr(b, "__supertype__", b) for b in bases} != {str}:
        return annotation
    optional = NoneType in kinds

    def check(value: object, _: object) -> str | None:
        if isinstance(value, str) or (optional and value is None):
            return value
        raise PydanticCustomError(
            "as_sent", "send this as a quoted string"
            + (", or leave it out" if optional else ""))

    return Annotated[str, WrapValidator(check),
                     WithJsonSchema(TypeAdapter(annotation).json_schema())]


def _read_strings_as_sent(tool: Callable[..., str]) -> None:
    """MCPServer JSON-decodes a string sent to any argument not annotated
    plain `str`, so a title of "null" or a block text of '{"a": 1}' would
    arrive as something else. It, and the assistant's approval gate, read
    the signature set here; type checkers read the declared one."""
    signature = inspect.signature(tool, eval_str=True)
    setattr(tool, "__signature__", signature.replace(parameters=[
        p.replace(annotation=_as_sent(p.annotation))
        for p in signature.parameters.values()]))


TOOLS = (get_page, get_block, search, query, backlinks, todos,
         changed_blocks, current_work, save_note, update_block, batch, upload_asset,
         search_assets, rename_page)
for _tool in TOOLS:
    _read_strings_as_sent(_tool)
