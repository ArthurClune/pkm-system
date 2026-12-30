"""page_deletions: a user's page delete leaves its title and journal seq;
daily pages and the journal cleanup record nothing. `test_page_events.py` has
the load that reads them back."""
from __future__ import annotations

from datetime import date, timedelta

from pkm.contracts.daily import title_for_date
from pkm.database import connect


def _rows(config, sql, params=()):
    con = connect(config.db_path)
    try:
        return [tuple(row.values()) for row in con.select(sql, params)]
    finally:
        con.close()


def test_delete_records_title_and_seq(client, seeded_config):
    assert client.delete("/api/page/Machine Learning").status_code == 200
    rows = _rows(seeded_config, "SELECT title, seq FROM page_deletions")
    latest = _rows(seeded_config, "SELECT MAX(seq) AS seq FROM changes")[0][0]
    assert rows == [("Machine Learning", latest)]


def test_daily_page_delete_is_not_recorded(client, seeded_config):
    assert client.delete("/api/page/July 7th, 2026").status_code == 200
    assert _rows(seeded_config, "SELECT * FROM page_deletions") == []


def test_cleanup_journal_does_not_record(client, seeded_config):
    title = title_for_date(date.today() - timedelta(days=2))
    con = connect(seeded_config.db_path)
    con.execute("INSERT INTO pages(title, created_at, updated_at)"
                " VALUES (?, 1, 1)", (title,))
    con.commit()
    con.close()
    r = client.post("/api/journal/cleanup")
    assert r.status_code == 200
    assert title in r.json()["deleted"]
    assert _rows(seeded_config, "SELECT * FROM page_deletions") == []


def test_rows_past_retention_are_pruned(client, seeded_config):
    con = connect(seeded_config.db_path)
    con.execute("INSERT INTO page_deletions VALUES ('Old', 1, 1)")
    con.commit()
    con.close()
    assert client.delete("/api/page/Machine Learning").status_code == 200
    titles = [r[0] for r in _rows(seeded_config,
                                  "SELECT title FROM page_deletions")]
    assert titles == ["Machine Learning"]


def test_rename_leaves_old_rows_for_the_delete_path(client, seeded_config):
    con = connect(seeded_config.db_path)
    con.execute("INSERT INTO page_deletions VALUES ('Old', 1, 1)")
    con.commit()
    con.close()
    r = client.post("/api/page/Machine Learning/rename",
                    json={"new_title": "ML Renamed", "allow_merge": False})
    assert r.status_code == 200
    titles = [r[0] for r in _rows(seeded_config,
                                  "SELECT title FROM page_deletions")]
    assert titles == ["Old"]
