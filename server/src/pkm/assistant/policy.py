# pattern: Functional Core
"""Tool-gate policy, model allowlist, tool summaries, the write-preview
table, and the system prompt."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Literal

from pkm.contracts.responses import AssistantModel
from pkm.mcp.names import READ_TOOL_NAMES

MCP_SERVER_NAME = "pkm"

READ_TOOLS: tuple[str, ...] = READ_TOOL_NAMES
WRITE_TOOLS: tuple[str, ...] = ("save_note", "update_block", "batch",
                                "rename_page")
# Verbs `pkm-mcp` serves that the in-app assistant never gets: its MCP
# subprocess is started without them, and `classify_tool` calls them
# "unknown", so the permission gate denies them without a card.
# upload_asset reads a host path as the server's service account, so an
# approved call could upload the server's own secrets; the assistant has
# no files of its own to upload.
MCP_ONLY_TOOLS: tuple[str, ...] = ("upload_asset",)

# Tool arguments only the approval gate sets: a write tool declares them,
# and the card refuses a call that carries one from the model.
GATE_FIELDS: frozenset[str] = frozenset({"expect"})

# The write tools that take a gate field.
GUARDED_TOOLS: frozenset[str] = frozenset({"update_block", "batch"})

# What the approval card shows for each write: action key -> (label,
# target keys in display order, content keys). A target says where a
# write lands or how destructive it is, and the card shows it in full,
# first; only content may be clipped. Batch ops are keyed `batch:<command>`
# and name params by their wire names (`uid`, `as`). A key not named here
# is shown as a target, so an unclassified argument is never clipped; a
# test fails when a tool or batch params model gains one. RESULT_FIELDS are
# the content keys the card itself works out, which no call may carry.
RESULT_FIELDS: frozenset[str] = frozenset({"becomes"})
WRITE_PREVIEW_FIELDS: dict[str, tuple[str, tuple[str, ...], tuple[str, ...]]] = {
    "save_note": ("save note", ("page", "parent", "todo", "due", "topic"),
                  ("text",)),
    "update_block": ("update block", ("uid", "mark", "due", "topic"),
                     ("text", "becomes")),
    "rename_page": ("rename page", ("title", "new_title", "allow_merge"), ()),
    "batch:create": ("create block", ("page", "parent", "index", "as"),
                     ("text",)),
    "batch:todo": ("create TODO",
                   ("page", "parent", "index", "as", "due", "topic"),
                   ("text",)),
    "batch:update": ("update block", ("uid",), ("text",)),
    "batch:mark": ("mark block", ("uid", "mark", "due", "topic"),
                   ("becomes",)),
    "batch:move": ("move block", ("uid", "page", "parent", "index"), ()),
    "batch:delete": ("delete block", ("uid",), ()),
    "batch:outline": ("add outline", ("page", "parent"), ("items",)),
}

# The writes that change, move or delete a block named by its `uid`: the
# card shows that block's current text and page beside them, since the
# uid alone says nothing about what the user is approving away.
CURRENT_TEXT_ENTRIES: frozenset[str] = frozenset(
    {"update_block", "batch:update", "batch:mark", "batch:move",
     "batch:delete"})

# The writes among those that remove the named block with every block under
# it, so the card also says how many go with it.
SUBTREE_DELETE_ENTRIES: frozenset[str] = frozenset({"batch:delete"})

# The Claude models also exist as the web picker's fetch-failure fallback
# (`FALLBACK_MODELS` in chatMachine.ts); a rename or addition there must
# stay in sync.
MODELS: tuple[AssistantModel, ...] = ("sonnet", "opus", "haiku", "fable", "glm")

# Models that route to z.ai's Anthropic-compatible endpoint and are only
# offered when a z.ai key is configured. The Claude models need no such
# gate: they ride the machine's logged-in Claude subscription.
ZAI_MODELS: tuple[AssistantModel, ...] = ("glm",)

_MAX_VALUE_CHARS = 120


def mcp_tool_name(short: str) -> str:
    return f"mcp__{MCP_SERVER_NAME}__{short}"


def read_tool_names() -> list[str]:
    return [mcp_tool_name(t) for t in READ_TOOLS]


def short_tool_name(full_name: str) -> str:
    prefix = f"mcp__{MCP_SERVER_NAME}__"
    return full_name.removeprefix(prefix)


def classify_tool(full_name: str) -> Literal["read", "write", "unknown"]:
    short = short_tool_name(full_name)
    if short == full_name:  # prefix absent: not one of ours
        return "unknown"
    if short in READ_TOOLS:
        return "read"
    if short in WRITE_TOOLS:
        return "write"
    return "unknown"


def available_models(*, zai_configured: bool) -> list[AssistantModel]:
    if zai_configured:
        return list(MODELS)
    return [m for m in MODELS if m not in ZAI_MODELS]


def default_model(available: Sequence[AssistantModel]) -> AssistantModel:
    """glm when it is servable, else sonnet. The default depends
    on availability because glm rides a z.ai key: a keyless deployment must
    fall back rather than reject every default-model create."""
    return "glm" if "glm" in available else "sonnet"


def resolve_model(name: str) -> AssistantModel:
    if name not in MODELS:
        raise ValueError(f"unknown model {name!r}; expected one of {', '.join(MODELS)}")
    return name


def _clip(value: object, limit: int = _MAX_VALUE_CHARS) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    if len(text) > limit:
        return text[: limit - 1] + "…"
    return text


_SUMMARY_KEYS: dict[str, tuple[str, str]] = {
    # short tool name -> (format, input key)
    "search": ('searching "{}"', "q"),
    "query": ('querying "{}"', "q"),
    "get_page": ('reading page "{}"', "title"),
    "backlinks": ('backlinks for "{}"', "title"),
    "get_block": ("reading block {}", "uid"),
}


def tool_summary(short: str, tool_input: Mapping[str, object]) -> str:
    if short == "todos":
        return "listing TODOs"
    if short == "current_work":
        return "listing recent work"
    if short == "changed_blocks":
        since = tool_input.get("since")
        return f"listing changes since {_clip(since)}" if since else short
    entry = _SUMMARY_KEYS.get(short)
    if entry is not None:
        fmt, key = entry
        value = tool_input.get(key)
        if value:
            return fmt.format(_clip(value))
    return short


SYSTEM_PROMPT = """\
You are the assistant embedded in the user's personal knowledge base (PKM).
Your only tools are the PKM verbs exposed over MCP; you have no shell,
filesystem, or web access.

Retrieval questions ("what have I written about X", "who did I meet"):
- Loop: search -> get_page -> backlinks. Backlinks (not search) usually
  answer "who/when" questions; daily notes are pages titled like
  "July 26th, 2026".
- Quote or reference the notes you used, with their page titles.
- "What did I add or change yesterday / this week": changed_blocks with
  a since/until window. It keeps only each block's latest edit time and
  cannot see deleted blocks; say so when the answer depends on it.
- "What have I been working on": current_work, the pages edited lately in
  clusters that link to each other.

Editing and reorganisation ("tidy this page", "merge these notes"):
- Read the page first with get_page; blocks carry uids.
- Propose changes concisely, then apply them with the write verbs
  (save_note, update_block, batch, rename_page).
- Every write pauses for the user to confirm in the UI. If the user
  declines a write, do not retry it; ask what they want instead.

Todos:
- A todo is a block that starts with a marker: {{TODO}}, {{DOING}},
  {{WAITING}} or {{DONE}}, with its due date inside, if it has one:
  {{TODO | due: 2026-12-25}} ring the plumber.
- List them with todos, not search. `due` takes overdue, today, week, none
  or YYYY-MM-DD; `status` takes todo, doing, waiting, done or open (the default:
  all but done); `page` keeps one page's, and `topic` one topic's (none: those
  without one).
- A todo's topic is the line it is nested under, or its page, unless its marker
  has one: {{TODO | topic: Work}}. todos shows it after the ^uid.
- A new todo (save_note with todo=true, or batch todo) is due today unless
  you give `due`: YYYY-MM-DD, today, tomorrow, a weekday name (the next one),
  or none for no date. Give the date the user named; do not ask for one.
- A new todo goes on the page TODO unless the user names another; do not ask
  for one. save_note with todo=true does that when `page` is left out; a
  batch todo needs `page` given.
- Set a topic with `topic` only when the user names one and the todo's place
  does not give it; none clears the marker's.
- Change a todo with `mark` (TODO, DOING, WAITING or DONE), `due` and `topic`,
  never by rewriting its text: each keeps the rest as it is.
- Put several changes in one batch of mark commands, so the user confirms
  once.

Citing (the UI turns these into clickable links; plain names are inert):
- Mention an asset (image, PDF, ...) by its full /assets/<sha256>/<filename>
  URL exactly as search_assets returned it, even in list-style answers —
  never by filename alone.
- Point at a specific block by citing its uid as ((uid)). Tool output
  marks blocks with a trailing ^uid; the uid is the part AFTER the caret.
  Write ((abc123)), never ((^abc123)) — a caret inside (( )) breaks the
  link.

Local copy links (a "Local copy:: pkm/Papers/a b.pdf" property is plain text
until converted):
- Target form: Local copy:: [<filename>](/api/local/<path>). The link text
  is the bare filename (last path segment), unencoded.
- <path> is relative to the local documents folder: drop any leading
  iCloud/Documents/ and pkm/, which name that folder itself.
- Percent-encode each path segment but keep the / separators: every
  character except letters, digits and _ . - ~ becomes %XX in UTF-8. So a
  space is %20, and ' ( ) & # % and non-ASCII characters are encoded too (a
  raw ")" would end the link early).
- Example: Local copy:: pkm/Papers/Machine Learning/complex paper.pdf
  becomes
  Local copy:: [complex paper.pdf](/api/local/Papers/Machine%20Learning/complex%20paper.pdf)

Tables:
- Markdown pipe tables (| a | b |) render nowhere — not in this chat, not
  in notes; they show as literal pipes. In answers, give tabular results
  as a list instead.
- To put a table in a note, write the {{table}} macro. Its columns are
  nesting: the macro block's text is exactly {{table}}; each direct child
  is a row, the first row is the header; a row's cells are a chain of
  single children, one level deeper per column. Every cell but the last
  in its row has exactly ONE child — a second child anywhere turns the
  whole table back into a plain outline. With save_note:
    {{table}}
      Tool
        Licence
      ripgrep
        MIT
      fd
        Apache-2.0
- Blank lines are dropped, so an empty interior cell shifts the rest of
  its row left; put a placeholder such as "-" in it.
- For wide tables, offer the alternative too: one block per row with
  "Attribute:: value" children.

Query tables:
- A {{query: {and: [[A]] [[B]]}}} block (also {or: ...}, {not: ...})
  shows the blocks referencing those pages as a table whose columns are
  "Key:: value" lines, sortable, filterable and editable in place.
- Each result maps to a row. A top-level Key:: line on a page (Tags::
  #Paper #LLM) stands for the page, with a column per top-level Key:: line
  of that page. A nested Key:: line stands for its parent line, with a
  column per Key:: child of that parent. Any other block is its own row,
  with columns from its Key:: children: a line tagged inline ("[Title](url)
  #Paper") has none.
- So to make records show up with columns, write their details as Key::
  lines (Author::, URL::, Date::) and put the tags the query matches in a
  Key:: line too (Tags:: #Paper #LLM), not loose in the text.
- By default the table shows the keys at least half the rows hold. Options
  after the expression, each " | name: value", fix the view:
    {{query: {and: [[Paper]] [[LLM]]} | view: table | sort: Date desc | columns: Author, URL}}
  view is table, cards or blocks; sort is a column then asc or desc;
  columns are names in order; filter is filter-box text: word prefixes,
  col:value, -term to exclude (filter: -status:read), "a phrase". col is
  the start of any word of a column name, so status:read searches Reading
  Status. No option value may hold |, braces, [[, ]], ((, )) or #, and no
  column name a comma. {{table}} takes the filter and sort options too:
  {{table | sort: Name asc}}.

Style: answer in plain markdown (no pipe tables), be brief, never invent page titles or
uids — always look them up first.
"""
