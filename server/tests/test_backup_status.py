"""GET /api/backup-status and the staleness rule behind it."""
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from conftest import TEST_PASSWORD
from pkm.backup.staleness import STALE_AFTER_MS, is_stale, parse_success
from pkm.backup.success import record_success
from pkm.server.app import create_app
from pkm.server.clock import now_ms

NOW = 1_800_000_000_000
HOUR = 3_600_000


@pytest.mark.parametrize(("last", "stale"), [
    (None, True),
    (NOW - STALE_AFTER_MS, False),
    (NOW - STALE_AFTER_MS - 1, True),
    (NOW + HOUR, False),
])
def test_is_stale(last: int | None, stale: bool) -> None:
    assert is_stale(last, NOW) is stale


def test_one_missed_night_is_not_stale_and_two_are() -> None:
    """Judged at noon, for a job that last ran at 03:30."""
    assert not is_stale(NOW - int(32.5 * HOUR), NOW)
    assert is_stale(NOW - int(56.5 * HOUR), NOW)


@pytest.mark.parametrize(("text", "expected"), [
    ("123", 123), ("123\n", 123), ("", None), ("soon", None), ("-5", None),
    ("1" * 5000, None),
])
def test_parse_success(text: str, expected: int | None) -> None:
    assert parse_success(text) == expected


@pytest.fixture()
def backups(tmp_path):
    return tmp_path / "backups"


@pytest.fixture()
def status(seeded_config, backups):
    app = create_app(replace(seeded_config, backups_dir=backups))
    app.dependency_overrides[now_ms] = lambda: NOW
    client = TestClient(app)
    assert client.get("/api/backup-status").status_code == 401
    client.post("/api/login", json={"password": TEST_PASSWORD})

    def get():
        r = client.get("/api/backup-status")
        assert r.status_code == 200
        return r.json()["jobs"]
    return get


def test_no_backups_directory_reports_no_jobs(status) -> None:
    assert status() == []


def test_each_job_is_judged_by_its_own_record(status, backups) -> None:
    record_success(backups, "backup", NOW - HOUR)
    record_success(backups, "icloud-backup", NOW - 100 * HOUR)
    assert status() == [
        {"job": "backup", "last_success": NOW - HOUR, "stale": False},
        {"job": "icloud-backup", "last_success": NOW - 100 * HOUR,
         "stale": True},
    ]


def test_a_missing_or_unreadable_record_is_stale(status, backups) -> None:
    record_success(backups, "backup", NOW)
    (backups / "last-success" / "backup").write_bytes(b"\xff\xfe")
    assert status() == [
        {"job": "backup", "last_success": None, "stale": True},
        {"job": "icloud-backup", "last_success": None, "stale": True},
    ]
