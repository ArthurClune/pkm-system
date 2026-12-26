---
# pkm-fwx1
title: pkm changed is an hour off for days on the other side of a clock change
status: completed
type: bug
priority: normal
created_at: 2026-12-23T15:22:40Z
updated_at: 2026-12-26T20:22:42Z
---

**Symptom.** In winter, `pkm changed 2026-07-10` misses an edit made at 00:30 that day, and `pkm changed 2026-07-09` lists it as 23:30. Any day in the other half of the year is an hour off, with or without a clock change inside the window. The MCP `changed_blocks` tool does the same.

**Cause.** `local_tz` (`server/src/pkm/changed.py`) returns the tzinfo of `datetime.now().astimezone()`, which is today's fixed offset, not the zone's rules. It is used to read the window's dates (the `/api/changed` route and the CLI) and to print each block's time (`render_changed`).

**Reproduce.** With `TZ=Europe/London` and the clock on a December day, parse the window for 2026-07-10 and compare its start with 2026-07-09T23:00Z.

**Fix.** Convert each moment by the zone's rules on its own date. The todo list already does: its renderer takes a function from epoch ms to a local day, made in the shell.

- [x] A window's bounds follow the rules on their own dates
- [x] The times shown do too, in the CLI and the MCP tool

## Summary of Changes

Observed: `pkm changed` and `changed_blocks` were an hour off for days on the
other side of a clock change: a 00:30 edit was missing from its day and listed
as 23:30 on the day before.

Cause: `local_tz` returned `datetime.now().astimezone().tzinfo`, today's fixed
offset, used for the window's bounds and the times shown.

`server/src/pkm/local_time.py` now converts each moment by the zone's rules on
its own date (it replaces `client/local_day.py`); the pure core takes the
conversion as a function. `local_tz` is gone.

Rule: docs/architecture/cli-and-mcp.md, "Local time".
