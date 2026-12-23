# pattern: Imperative Shell
"""This machine's calendar, for the CLI and the MCP server."""
from __future__ import annotations

from datetime import date


def local_day(ms: int) -> date:
    """The local day of an epoch-ms time, by the clock change in force then:
    today's UTC offset puts a time near midnight on the wrong day."""
    return date.fromtimestamp(ms / 1000)
