---
# pkm-fwx1
title: pkm changed is an hour off for days on the other side of a clock change
status: todo
type: bug
created_at: 2026-12-23T15:22:40Z
updated_at: 2026-12-23T15:22:40Z
---

**Symptom.** In winter, `pkm changed 2026-07-10` misses an edit made at 00:30 that day, and `pkm changed 2026-07-09` lists it as 23:30. Any day in the other half of the year is an hour off, with or without a clock change inside the window. The MCP `changed_blocks` tool does the same.

**Cause.** `local_tz` (`server/src/pkm/changed.py`) returns the tzinfo of `datetime.now().astimezone()`, which is today's fixed offset, not the zone's rules. It is used to read the window's dates (the `/api/changed` route and the CLI) and to print each block's time (`render_changed`).

**Reproduce.** With `TZ=Europe/London` and the clock on a December day, parse the window for 2026-07-10 and compare its start with 2026-07-09T23:00Z.

**Fix.** Convert each moment by the zone's rules on its own date. The todo list already does: its renderer takes a function from epoch ms to a local day, made in the shell.

- [ ] A window's bounds follow the rules on their own dates
- [ ] The times shown do too, in the CLI and the MCP tool
