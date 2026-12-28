# pattern: Imperative Shell
"""Dump offline-shim parity fixtures: a
deterministic seed graph plus the exact JSON the FastAPI read routes return
for a set of requests. The TS local-API handlers (web/src/replica/localApi)
replay the same requests over a replica loaded with the same seed and must
produce identical JSON. Regenerate with `uv run python -m
pkm.server.shim_parity_dump`, writing stdout to
shared/fixtures/shim_parity.json. Guarded by
tests/test_shim_parity_fixture.py."""
from __future__ import annotations

import json
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

from pkm.server.app import create_app
from pkm.server.auth_core import hash_password
from pkm.server.clock import now_ms
from pkm.server.config import Config
from pkm.server.db import init_db, open_db

_PASSWORD = "fixture-pw"

# The clock both engines answer by: parity.test.ts has the same one.
NOW_MS = 1752364800000  # 2025-07-13 UTC
_HOUR_MS = 60 * 60 * 1000
_BULK_MS = NOW_MS - 30 * _HOUR_MS

# Deterministic seed: nested blocks, block refs, backlinks with breadcrumbs,
# an unlinked mention, a past daily page, sidebar entries. updated_at values
# drive backlink group ordering (DESC NULLS LAST).
SEED = {
    "pages": [
        [1, "Machine Learning", 1000, 5000],
        [2, "AI", 1000, 9000],
        [3, "July 10th, 2026", 1000, 3000],
        [4, "Paper", 1000, None],
        [5, "Attention Is All You Need", 1000, 8000],
        # empty daily: no blocks of its own, but uid_b9 [[links]]
        # to it -- still surfaced on the journal scroll for that day.
        [6, "July 9th, 2026", None, None],
        # the todo cases' own pages; a title holding an "a" would join
        # titles_a
        [7, "Shed Jobs", 1000, 4000],
        [8, "conflict", 1000, 4000],
        # title order (before Shed Jobs) is not id order
        [9, "Loft Jobs", 1000, 4000],
        # Current Work's clusters: three pages in a chain, a pair, a page on
        # its own, a daily note, and an import that changed 21 pages at once
        [20, "Kiln", 1000, 4000],
        [21, "Glue", 1000, 4000],
        [22, "Clog", 1000, 4000],
        [23, "Fern", 1000, 4000],
        [24, "Moss", 1000, 4000],
        [25, "Tent", 1000, 4000],
        [26, "July 8th, 2025", 1000, 4000],
        *([30 + n, f"Bolt {n}", 1000, 4000] for n in range(29)),
        [60, "April 31st, 2025", 1000, 4000],  # no such day: a page
        [61, "Silt", 1000, 4000],
        [62, "Reed", 1000, 4000],
    ],
    "blocks": [
        # [uid, page_id, parent_uid, order_idx, text, heading, collapsed,
        # created, updated]
        ["uid_b1", 1, None, 0, "Tags:: #AI", None, 0, 1000, 2000],
        ["uid_b2", 1, None, 1, "Papers", 2, 0, 1000, 2000],
        ["uid_b3", 1, "uid_b2", 0, "[[Attention Is All You Need]] is a [[Paper]]",
         None, 0, 1000, 2000],
        ["uid_b4", 1, "uid_b3", 0, "deep child mentioning [[AI]]", None, 1,
         1000, 2000],
        ["uid_b5", 3, None, 0, "Studying [[Machine Learning]] today", None, 0,
         1000, 2000],
        ["uid_b6", 3, None, 1, "See ((uid_b3)) for details", None, 0, 1000, 2000],
        ["uid_b7", 2, None, 0, "AI overview mentions Machine Learning in plain text",
         None, 0, 1000, 2000],
        ["uid_b8", 5, None, 0, "Cites ((uid_b6)) which cites more", None, 0,
         1000, 2000],
        ["uid_b9", 2, None, 1, "Remind me on [[July 9th, 2026]] to check this",
         None, 0, 1000, 2000],
        # second ((uid_b3)) referrer on a different page: page 5's
        # updated_at 8000 beats page 3's 3000, so block_backlinks now pins the
        # group ORDER BY (updated_at DESC NULLS LAST) and multi-group shaping.
        ["uid_b10", 5, None, 1, "Follow-up to ((uid_b3)) findings", None, 0,
         1000, 2000],
        # self-reference: a block on Machine Learning that links
        # [[Machine Learning]] must not appear in that page's backlinks, on
        # either engine.
        ["uid_b11", 1, None, 2, "{{[[TODO]]}} revisit [[Machine Learning]]",
         None, 0, 1000, 2000],
        # one todo in each state, undated and dated, then a quoted one and a
        # {{query}} block, which holds braces but is no todo
        ["uid_t1", 7, None, 0, "{{TODO}} oil the hinge", None, 0, 1000, 2000],
        ["uid_t2", 7, None, 1, "{{[[TODO]] | due: 2026-07-12}} fix the gutter",
         None, 0, 1000, 2000],
        ["uid_t3", 7, None, 2, "{{DOING}} sort the screws", None, 0,
         None, None],
        ["uid_t4", 7, None, 3, "{{DOING | due: 2026-07-13}} sweep the floor",
         None, 0, 1000, 2000],
        ["uid_t5", 7, None, 4, "{{WAITING}} hear from the roofer", None, 0,
         1000, 2000],
        ["uid_t6", 7, None, 5, "{{WAITING | due: 2026-07-14}} order timber",
         None, 0, 1000, 2000],
        ["uid_t7", 7, None, 6, "{{DONE}} empty the butt", None, 0, 1000, 2000],
        ["uid_t8", 7, None, 7, "{{[[DONE]] | due: 2026-07-09}} paint the door",
         None, 0, 1000, 2000],
        ["uid_t9", 7, None, 8, "> {{TODO}} quoted: check the latch", None, 0,
         1000, 2000],
        ["uid_t10", 7, None, 9, '{{query: {search: "hinge"}}}', None, 0,
         1000, 2000],
        # a saved conflict copy: the todo two levels below the header is left
        # out, the one beside the header is listed
        ["uid_c1", 7, None, 10, "Sync notes", None, 0, 1000, 2000],
        ["uid_c2", 7, "uid_c1", 0,
         "[[conflict]] [[Shed Jobs]] — deleted while edited elsewhere",
         None, 0, 1000, 2000],
        ["uid_c3", 7, "uid_c2", 0, "the copy that was saved", None, 0,
         1000, 2000],
        ["uid_c4", 7, "uid_c3", 0, "{{TODO}} saved copy, not listed", None, 0,
         1000, 2000],
        ["uid_c5", 7, "uid_c1", 1, "{{TODO}} beside the header", None, 0,
         1000, 2000],
        # links to the conflict page but does not start as a header does, so
        # the todo below it is listed
        ["uid_c6", 7, None, 11, "read the [[conflict]] page", None, 0,
         1000, 2000],
        ["uid_c7", 7, "uid_c6", 0, "{{TODO}} below a mention", None, 0,
         1000, 2000],
        ["uid_l1", 9, None, 0, "{{TODO}} lag the pipes", None, 0,
         1000, 2000],
        # page order differs from uid order: depth first, then position,
        # then uid for the two sharing one
        ["uid_l2", 9, None, 1, "Roof", None, 0, 1000, 2000],
        ["uid_l7", 9, "uid_l2", 0, "{{TODO}} clear the moss", None, 0,
         1000, 2000],
        ["uid_l6", 9, "uid_l7", 0, "{{TODO}} borrow the steps", None, 0,
         1000, 2000],
        ["uid_l5", 9, "uid_l2", 1, "{{TODO}} brush the slope", None, 0,
         1000, 2000],
        ["uid_l4", 9, "uid_l2", 1, "{{TODO}} bin the moss", None, 0,
         1000, 2000],
        ["uid_l3", 9, None, 2, "{{TODO}} close the hole", None, 0,
         1000, 2000],
        # what a todo is under: a note under a finished todo, a line under
        # another line, and a todo with no line above it
        ["uid_l8", 9, "uid_l2", 2, "{{DONE}} sweep the gutter", None, 0,
         1000, 2000],
        ["uid_l9", 9, "uid_l8", 0, "once it is dry", None, 0, 1000, 2000],
        ["uid_l10", 9, "uid_l9", 0, "{{TODO}} rinse the gutter", None, 0,
         1000, 2000],
        ["uid_l11", 9, "uid_l2", 3, "Tools", None, 0, 1000, 2000],
        ["uid_l12", 9, "uid_l11", 0, "{{TODO}} return the ladder", None, 0,
         1000, 2000],
        ["uid_l13", 9, "uid_l3", 0, "{{TODO}} buy filler", None, 0,
         1000, 2000],
        ["uid_w1", 20, None, 0, "fires the [[Glue]]", None, 0,
         1000, NOW_MS - 50 * _HOUR_MS],
        ["uid_w2", 21, None, 0, "goes on the #Clog", None, 0,
         1000, NOW_MS - 90 * _HOUR_MS],
        ["uid_w3", 22, None, 0, "of wood", None, 0,
         1000, NOW_MS - 70 * _HOUR_MS],
        # one of the pair is older than a week
        ["uid_w4", 23, None, 0, "beside the [[Moss]]", None, 0, 1000, NOW_MS],
        ["uid_w5", 24, None, 0, "in the shade", None, 0,
         1000, NOW_MS - 200 * _HOUR_MS],
        ["uid_w6", 25, None, 0, "Kiln:: pegs", None, 0,
         1000, NOW_MS - _HOUR_MS],
        # a line of a daily note, by the blocks below it: two clusters
        ["uid_w7", 26, None, 0, "Morning in the workshop", None, 0,
         1000, 2000],
        ["uid_w8", 26, "uid_w7", 0, "lit the [[Kiln]]", None, 0,
         1000, NOW_MS - 60 * _HOUR_MS],
        ["uid_w9", 26, "uid_w8", 0, "and cut the [[Fern]]", None, 0,
         1000, NOW_MS - 61 * _HOUR_MS],
        ["uid_w10", 26, None, 1, "More [[Clog]] making", None, 0,
         1000, NOW_MS - 59 * _HOUR_MS],
        *([f"uid_bolt{n}", 30 + n, None, 0, "imported [[Kiln]]", None, 0,
           1000, _BULK_MS] for n in range(21)),
        # Moss has links from 30 pages, the most a page can have and still
        # join. One more counted here takes it out of its cluster: a page's
        # second link, its own, a daily note's, or an attribute name.
        *([f"uid_rod{n}", 30 + n, None, 1, "on the [[Moss]]", None, 0,
           1000, 2000] for n in range(29)),
        ["uid_rod_again", 30, None, 2, "and the [[Moss]]", None, 0,
         1000, 2000],
        ["uid_rod_self", 24, None, 1, "[[Moss]]", None, 0, 1000, 2000],
        ["uid_rod_day", 26, None, 2, "[[Moss]]", None, 0, 1000, 2000],
        ["uid_rod_attr", 20, None, 1, "Moss:: soft", None, 0, 1000, 2000],
        ["uid_w11", 60, None, 0, "by the [[Tent]]", None, 0,
         1000, NOW_MS - 2 * _HOUR_MS],
        # Silt has links from 31 pages, one too many to join: Reed, edited
        # beside it, stays on its own
        ["uid_w12", 61, None, 0, "from the river", None, 0,
         1000, NOW_MS - 3 * _HOUR_MS],
        ["uid_w13", 62, None, 0, "grows in the [[Silt]]", None, 0,
         1000, NOW_MS - 4 * _HOUR_MS],
        *([f"uid_silt{n}", 30 + n, None, 3, "under the [[Silt]]", None, 0,
           1000, 2000] for n in range(29)),
        ["uid_silt_glue", 21, None, 1, "not for [[Silt]]", None, 0,
         1000, 2000],
    ],
    "refs": [
        ["uid_b1", 2, "attribute"],
        ["uid_b1", 2, "tag"],
        ["uid_b3", 5, "link"],
        ["uid_b3", 4, "link"],
        ["uid_b4", 2, "link"],
        ["uid_b5", 1, "link"],
        ["uid_b9", 6, "link"],
        ["uid_b11", 1, "link"],
        ["uid_c2", 8, "link"],
        ["uid_c2", 7, "link"],
        ["uid_c6", 8, "link"],
        ["uid_w1", 21, "link"],
        ["uid_w2", 22, "tag"],
        ["uid_w4", 24, "link"],
        ["uid_w8", 20, "link"],
        ["uid_w9", 23, "link"],
        ["uid_w10", 22, "link"],
        *([f"uid_bolt{n}", 20, "link"] for n in range(21)),
        *([f"uid_rod{n}", 24, "link"] for n in range(29)),
        ["uid_rod_again", 24, "link"],
        ["uid_rod_self", 24, "link"],
        ["uid_rod_day", 24, "link"],
        ["uid_rod_attr", 24, "attribute"],
        ["uid_w6", 20, "attribute"],
        ["uid_w11", 25, "link"],
        ["uid_w13", 61, "link"],
        *([f"uid_silt{n}", 61, "link"] for n in range(29)),
        ["uid_silt_glue", 61, "link"],
    ],
    # Derived from the block texts above (uid_b6 cites uid_b3, uid_b8 cites
    # uid_b6): the write path maintains these on both engines, so the seed
    # states them rather than either engine re-deriving them.
    "block_refs": [
        ["uid_b6", "uid_b3"],
        ["uid_b8", "uid_b6"],
        ["uid_b10", "uid_b3"],
    ],
    "sidebar": [
        [1, "Machine Learning", 0],
        [2, "AI", 1],
    ],
}

# Attribute rows: refs seed uses (uid_b1 -> AI) twice with different kinds
# to exercise ref-kind fan-out in backlinks (DISTINCT page grouping).

CASES = [
    ("page_with_backlinks", "/api/page/Machine%20Learning"),
    ("page_ai", "/api/page/AI"),
    ("page_daily_existing", "/api/page/July%2010th,%202026"),
    ("page_backlinks_paged", "/api/page/AI?bl_offset=1&bl_limit=1"),
    ("unlinked_ai", "/api/unlinked?title=AI"),
    ("unlinked_ml", "/api/unlinked?title=Machine%20Learning&limit=5&offset=0"),
    ("journal_pinned", "/api/journal?before=2026-07-11&days=3"),
    ("journal_referenced_empty_day", "/api/journal?before=2026-07-10&days=5"),
    ("titles_a", "/api/titles?q=a"),
    ("titles_ml", "/api/titles?q=Machine"),
    ("block_refs", "/api/block-refs?uids=uid_b8,uid_missing"),
    ("block_backlinks", "/api/block/uid_b3/backlinks"),
    ("sidebar", "/api/sidebar"),
    ("search_attention", "/api/search?q=attention"),
    ("search_machine", "/api/search?q=machine"),
    ("search_phrase", "/api/search?q=plain%20text"),
    ("search_empty", "/api/search?q=%20"),
    ("search_exact_miss", "/api/search?q=machi&exact=1"),
    ("search_exact_hit", "/api/search?q=machine&exact=1"),
    ("todos_open", "/api/todos"),
    ("todos_page", "/api/todos?page=Shed%20Jobs"),
    ("todos_done", "/api/todos?status=done"),
    ("todos_unknown_page", "/api/todos?page=Nowhere"),
    ("current_work", "/api/current-work"),
    ("work_clusters", "/api/current-work/clusters"),
    ("work_clusters_week", "/api/current-work/clusters?days=7"),
]


def fixture() -> dict[str, object]:
    with tempfile.TemporaryDirectory() as tmp:
        db_path = Path(tmp) / "pkm.sqlite3"
        init_db(db_path)
        con = open_db(db_path)
        con.executemany("INSERT INTO pages VALUES (?,?,?,?)", SEED["pages"])
        con.executemany(
            "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
            " heading, collapsed, created_at, updated_at)"
            " VALUES (?,?,?,?,?,?,?,?,?)", SEED["blocks"])
        con.executemany("INSERT INTO refs VALUES (?,?,?)", SEED["refs"])
        con.executemany("INSERT INTO block_refs VALUES (?,?)",
                        SEED["block_refs"])
        con.executemany("INSERT INTO sidebar_entries VALUES (?,?,?)",
                        SEED["sidebar"])
        con.commit()
        con.close()
        salt = bytes.fromhex("00" * 16)
        (Path(tmp) / "assets").mkdir()
        config = Config(
            db_path=db_path,
            assets_dir=Path(tmp) / "assets",
            password_salt=salt.hex(),
            password_hash=hash_password(_PASSWORD, salt),
            session_secret="cd" * 32,
            cookie_secure=False,
        )
        app = create_app(config)
        app.dependency_overrides[now_ms] = lambda: NOW_MS
        client = TestClient(app)
        r = client.post("/api/login", json={"password": _PASSWORD})
        assert r.status_code == 200
        cases = []
        for name, path in CASES:
            resp = client.get(path)
            assert resp.status_code == 200, f"{name}: {resp.status_code}"
            cases.append({"name": name, "path": path, "response": resp.json()})
        return {"seed": SEED, "cases": cases}


def main() -> int:
    print(json.dumps(fixture(), indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
