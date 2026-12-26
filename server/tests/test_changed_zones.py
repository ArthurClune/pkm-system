"""`changed` reads dates and shows times by the zone's rules on each day,
whatever offset is in force when it is asked."""
import time
from collections.abc import Callable, Iterator
from datetime import datetime, timezone, tzinfo
from typing import Self

import pytest

from pkm.cli import main as cli_main
from pkm.client.api import PkmClient
from pkm.contracts.ops import BlockUid
from pkm.mcp import tools as mcp_tools
from pkm.server import routes_search
from pkm.server.config import Config
from pkm.server.db import open_db
from pkm.test_data.ids import batch_id_of, uid_of


def _ms(utc: str) -> int:
    when = datetime.fromisoformat(utc).replace(tzinfo=timezone.utc)
    return int(when.timestamp() * 1000)


@pytest.fixture()
def london() -> Iterator[Callable[[str], None]]:
    """Put this process in London, asked on the day given."""
    try:
        with pytest.MonkeyPatch.context() as patch:
            patch.setenv("TZ", "Europe/London")
            time.tzset()

            def asked_on(day: str) -> None:
                class Clock(datetime):
                    @classmethod
                    def now(cls, tz: tzinfo | None = None) -> Self:
                        noon = cls.fromisoformat(f"{day}T12:00")
                        return noon if tz is None else noon.astimezone(tz)

                for module in (routes_search, cli_main, mcp_tools):
                    patch.setattr(module, "datetime", Clock)

            yield asked_on
    finally:
        # after the patch has put TZ back
        time.tzset()


@pytest.fixture()
def edit(pkm_client: PkmClient,
         seeded_config: Config) -> Callable[[BlockUid, str], None]:
    """Make a block on page AI last edited at a UTC time."""
    def _edit(uid: BlockUid, utc: str) -> None:
        pkm_client.post_ops(
            [{"op": "create", "uid": uid, "page_title": "AI",
              "parent_uid": None, "order_idx": 90, "text": uid}],
            batch_id=batch_id_of(f"{uid}-batch"))
        con = open_db(seeded_config.db_path)
        con.execute(
            "UPDATE blocks SET created_at = ?, updated_at = ? WHERE uid = ?",
            (_ms(utc), _ms(utc), uid))
        con.commit()
        con.close()
    return _edit


def _cli(pkm_client, capsys, *argv: str) -> str:
    assert cli_main.main(list(argv), make_client=lambda: pkm_client) == 0
    return capsys.readouterr().out


@pytest.fixture()
def tool(pkm_client, monkeypatch) -> Callable[..., str]:
    monkeypatch.setattr(mcp_tools, "_client_factory", lambda: pkm_client)
    monkeypatch.setattr(mcp_tools, "_cached_client", None)
    return mcp_tools.changed_blocks


# (day asked about, day asked on, 00:30 local that day, its two midnights)
_DAYS = {
    "summer-from-winter": (
        "2026-07-10", "2026-12-23", "2026-07-09T23:30",
        "2026-07-09T23:00", "2026-07-10T23:00"),
    "winter-from-summer": (
        "2026-12-10", "2026-07-23", "2026-12-10T00:30",
        "2026-12-10T00:00", "2026-12-11T00:00"),
    "spring-forward-23h": (
        "2026-03-29", "2026-12-23", "2026-03-29T00:30",
        "2026-03-29T00:00", "2026-03-29T23:00"),
    "autumn-back-25h": (
        "2026-10-25", "2026-07-23", "2026-10-24T23:30",
        "2026-10-24T23:00", "2026-10-26T00:00"),
}


@pytest.mark.parametrize("case", _DAYS)
def test_a_days_window_is_bounded_by_its_own_midnights(
        london, edit, pkm_client, case):
    day, asked_on, _, start, end = _DAYS[case]
    london(asked_on)
    before = datetime.fromisoformat(start).replace(tzinfo=timezone.utc)
    after = datetime.fromisoformat(end).replace(tzinfo=timezone.utc)
    edit(uid_of("zonefirst"), start)
    edit(uid_of("zonebefore"), datetime.fromtimestamp(
        before.timestamp() - 60, timezone.utc).strftime("%Y-%m-%dT%H:%M"))
    edit(uid_of("zonelast"), datetime.fromtimestamp(
        after.timestamp() - 60, timezone.utc).strftime("%Y-%m-%dT%H:%M"))
    edit(uid_of("zoneafter"), end)
    until = datetime.fromordinal(
        datetime.fromisoformat(day).toordinal() + 1).date().isoformat()
    payload = pkm_client.changed(day, until=until, page="AI")
    assert (payload.since, payload.until) == (_ms(start), _ms(end))
    assert {i.uid for g in payload.groups for i in g.items} == {
        "zonefirst", "zonelast"}


@pytest.mark.parametrize("case", _DAYS)
def test_cli_and_mcp_show_the_time_that_was_local_then(
        london, edit, pkm_client, capsys, tool, case):
    day, asked_on, half_past_midnight, _, _ = _DAYS[case]
    london(asked_on)
    edit(uid_of("zonehalfpast"), half_past_midnight)
    line = "[00:30] new: zonehalfpast  ^zonehalfpast"
    assert line in _cli(pkm_client, capsys, "changed", day, "-p", "AI")
    until = datetime.fromordinal(
        datetime.fromisoformat(day).toordinal() + 1).date().isoformat()
    assert line in tool(day, until=until, page="AI")


def test_a_window_across_a_clock_change_times_each_block_by_its_day(
        london, edit, pkm_client, capsys):
    london("2026-12-23")
    edit(uid_of("zonegmt"), "2026-03-28T09:00")
    edit(uid_of("zonebst"), "2026-03-30T09:00")
    out = _cli(pkm_client, capsys, "changed", "--since", "2026-03-28",
               "--until", "2026-03-31", "-p", "AI")
    assert "[2026-03-28 09:00] new: zonegmt" in out
    assert "[2026-03-30 10:00] new: zonebst" in out


def test_a_datetime_without_an_offset_is_read_by_its_own_day(
        london, pkm_client):
    london("2026-12-23")
    payload = pkm_client.changed(
        "2026-07-10T09:15", until="2026-07-10T10:00+00:00")
    assert (payload.since, payload.until) == (
        _ms("2026-07-10T08:15"), _ms("2026-07-10T10:00"))


@pytest.mark.parametrize("zone", [
    "UTC", "Europe/London", "America/New_York", "Pacific/Auckland"])
def test_a_window_over_the_whole_calendar_is_listed(
        london, edit, pkm_client, capsys, zone):
    """Neither end of `datetime`'s range has a local offset to work out."""
    edit(uid_of("zoneever"), "2026-03-28T12:00")
    # a context of its own, so that it is undone before `london` is
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("TZ", zone)
        time.tzset()
        out = _cli(pkm_client, capsys, "changed", "--since", "0001-01-01",
                   "--until", "9999-12-31", "-p", "AI")
    assert "new: zoneever" in out


@pytest.mark.parametrize(("since", "until"), [
    ("0001-01-01T00:00:00+14:00", "2027-01-01"),
    ("2026-01-01", "9999-12-31T23:59:59-12:00"),
])
def test_a_bound_with_an_offset_at_an_end_of_the_calendar_is_shown(
        london, edit, pkm_client, capsys, since, until):
    """Such a bound is taken as given, so the display gets it out of range."""
    edit(uid_of("zoneever"), "2026-03-28T12:00")
    out = _cli(pkm_client, capsys, "changed", "--since", since,
               "--until", until, "-p", "AI")
    assert "new: zoneever" in out
