import json
import sqlite3
import subprocess
import time
from datetime import date
from pathlib import Path

import pytest

from rawread import read
from pkm.backup.__main__ import main
from pkm.backup.restore import restore_snapshot
from pkm.backup.rotation import backup_name
from pkm.backup.success import last_success, record_success
from pkm.schema import DDL


@pytest.fixture()
def data_dir(tmp_path):
    d = tmp_path / "data"
    d.mkdir()
    con = sqlite3.connect(d / "pkm.sqlite3")
    con.executescript(DDL)
    con.execute("INSERT INTO pages VALUES (1, 'Alpha', NULL, NULL)")
    con.execute("INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
                " heading, collapsed, created_at, updated_at) VALUES "
                "('blk001', 1, NULL, 0, 'hello', NULL, 0, NULL, NULL)")
    con.commit()
    con.close()
    (d / "assets").mkdir()
    (d / "config.json").write_text(json.dumps({
        "db_file": "pkm.sqlite3", "assets_dir": "assets",
        "password_salt": "ab", "password_hash": "cd",
        "session_secret": "ef"}))
    return d


def git_commits(export: Path) -> int:
    out = subprocess.run(["git", "-C", str(export), "rev-list", "--count",
                          "HEAD"], capture_output=True, text=True, check=True)
    return int(out.stdout)


def test_backup_creates_snapshot_export_and_commit(data_dir, tmp_path):
    backups = tmp_path / "backups"
    assert main(["--data-dir", str(data_dir),
                 "--backups-dir", str(backups)]) == 0
    dated = backups / "sqlite" / backup_name(date.today())
    con = sqlite3.connect(f"file:{dated}?mode=ro", uri=True)
    assert read(con, "SELECT COUNT(*) FROM blocks").fetchone()[0] == 1
    con.close()
    assert (backups / "export" / "pages" / "Alpha.md").is_file()
    assert git_commits(backups / "export") == 1


def test_backup_output_reports_copy_and_repair_counts(data_dir, tmp_path, capsys):
    backups = tmp_path / "backups"

    assert main(["--data-dir", str(data_dir),
                 "--backups-dir", str(backups)]) == 0

    output = capsys.readouterr().out
    assert "'assets_copied': 0" in output
    assert "'assets_repaired': 0" in output


def test_second_run_with_no_changes_commits_nothing(data_dir, tmp_path):
    backups = tmp_path / "backups"
    main(["--data-dir", str(data_dir), "--backups-dir", str(backups)])
    assert main(["--data-dir", str(data_dir),
                 "--backups-dir", str(backups)]) == 0
    assert git_commits(backups / "export") == 1


def test_rotation_prunes_old_dailies(data_dir, tmp_path):
    backups = tmp_path / "backups"
    (backups / "sqlite").mkdir(parents=True)
    old = backups / "sqlite" / "pkm-2020-05-05.sqlite3"
    mid = backups / "sqlite" / "pkm-2020-05-06.sqlite3"  # May 2020's latest
    old.write_bytes(b"x")
    mid.write_bytes(b"x")
    main(["--data-dir", str(data_dir), "--backups-dir", str(backups),
          "--keep-daily", "1"])
    assert not old.exists()
    assert mid.exists()  # latest of its month: kept forever
    assert (backups / "sqlite" / backup_name(date.today())).exists()


def test_rotation_removes_the_wal_files_of_what_it_prunes(data_dir, tmp_path):
    backups = tmp_path / "backups"
    folder = backups / "sqlite"
    folder.mkdir(parents=True)
    for day in ("05", "06"):  # 06 is May 2020's latest, so it is kept
        for suffix in ("", "-wal", "-shm"):
            (folder / f"pkm-2020-05-{day}.sqlite3{suffix}").write_bytes(b"x")
    main(["--data-dir", str(data_dir), "--backups-dir", str(backups),
          "--keep-daily", "1"])
    assert sorted(p.name for p in folder.glob("pkm-2020-*")) == [
        "pkm-2020-05-06.sqlite3", "pkm-2020-05-06.sqlite3-shm",
        "pkm-2020-05-06.sqlite3-wal"]


def test_the_snapshot_of_a_wal_database_can_be_restored(data_dir, tmp_path):
    con = sqlite3.connect(data_dir / "pkm.sqlite3")
    con.execute("PRAGMA journal_mode=WAL")  # as the server's database is
    con.close()
    backups = tmp_path / "backups"
    main(["--data-dir", str(data_dir), "--backups-dir", str(backups)])
    name = backup_name(date.today())
    assert [p.name for p in (backups / "sqlite").iterdir()] == [name]
    assert restore_snapshot(backups / "sqlite" / name,
                            tmp_path / "restored.sqlite3")


def test_live_db_is_untouched(data_dir, tmp_path):
    live = data_dir / "pkm.sqlite3"
    before = live.stat().st_mtime_ns
    main(["--data-dir", str(data_dir), "--backups-dir", str(tmp_path / "b")])
    assert live.stat().st_mtime_ns == before


def test_a_complete_run_records_when_it_succeeded(data_dir, tmp_path):
    backups = tmp_path / "backups"
    before = int(time.time() * 1000)
    main(["--data-dir", str(data_dir), "--backups-dir", str(backups)])
    recorded = last_success(backups, "backup")
    assert recorded is not None
    assert before <= recorded <= int(time.time() * 1000)


def test_a_run_that_fails_after_its_snapshot_keeps_the_previous_record(
        data_dir, tmp_path, monkeypatch):
    backups = tmp_path / "backups"
    record_success(backups, "backup", 123)

    def broken(*_: object) -> str:
        raise subprocess.CalledProcessError(69, "git")

    monkeypatch.setattr("pkm.backup.__main__.git_commit_export", broken)
    with pytest.raises(subprocess.CalledProcessError):
        main(["--data-dir", str(data_dir), "--backups-dir", str(backups)])
    assert (backups / "sqlite" / backup_name(date.today())).is_file()
    assert last_success(backups, "backup") == 123
