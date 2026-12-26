---
# pkm-gqr8
title: update_block refuses new text that is only a JSON object, a list or null
status: completed
type: bug
priority: normal
created_at: 2026-12-24T13:46:00Z
updated_at: 2026-12-26T20:19:19Z
---

When the whole text the assistant passes to save_note is a JSON object, a JSON list or the word null, the MCP argument model decodes it before the tool sees it, so the approval gate refuses the write. The refusal message does not say why.

Found while reviewing the approval card. It is older than the todo topics.

- [x] Such a text is saved as written
- [x] A test for each of the three, through the gate and through the MCP server
- [x] The same for the other optional string arguments (see below)
- [x] Any refusal left says what the caller should send, and names no type or validator


## Correction (2026-12-26)

The tool is `update_block`, not `save_note`. The SDK's `pre_parse_json` leaves an argument annotated as plain `str` alone, which `save_note`'s `text` is, and decodes one annotated `str | None`, which `update_block`'s is. Run through both argument models: `save_note` keeps all three texts as written. `update_block` refuses the object and the list with "Input should be a valid string", and reads `null` as no text given. JSON beside any other text, or in a code fence, is kept by both.

It is the text of one block, never a page. The MCP server's own calls go through the same decoding, not only the assistant's.


## Fix (2026-12-26)

Keep the text as sent. Wrapping it in a code block would change what was asked for, and once decoded the original spacing is lost, so the fix has to come before the decoding either way.

`pre_parse_json` skips an argument whose annotation is `str`. Tried on a stand-in function: `Annotated[str, WrapValidator(...)]` that lets None through, with `WithJsonSchema` for string or null, keeps all three texts exactly, still takes a missing or null argument as None, and still refuses a number or an object.

The other optional string arguments are decoded too. `save_note` with `page`, `parent` or `topic` set to the string `null` gets None, so a note for a page titled null would go to today's daily note.

## Summary of Changes

Observed: `update_block` refused new text that was only a JSON object or list
("Input should be a valid string") and read `null` as no text; "null" sent as
`save_note`'s page, parent or topic was dropped. A title or uid of those
shapes did not arrive as text either, so a page titled `null` could not be read
or renamed. The approval card did the same.

Cause: MCPServer's `pre_parse_json` JSON-decodes a string sent to any argument
not annotated plain `str`; `str | None`, `RawTitle` and `BlockUid` are not.

`_read_strings_as_sent` (`server/src/pkm/mcp/tools.py`) rewrites the runtime
signature of every tool in `TOOLS`, leaving the declared annotations and the
published schemas as they were. A test walks the published schemas and fails
for any free-text argument, required or optional, that is still decoded.

Rule: docs/architecture/cli-and-mcp.md, "The MCP tool surface".

"Any refusal left names no type or validator" holds at the approval gate
only. Through MCPServer a non-string is refused with the same words, and the
SDK appends its own `[type=..., input_type=...]` text.
