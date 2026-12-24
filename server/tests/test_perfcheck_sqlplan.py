from perfcheck.sqlplan import aliases, full_scans, index_scans, plannable

TABLES = {"blocks", "pages", "refs"}


def test_plannable_only_dml_and_select():
    assert plannable("SELECT 1")
    assert plannable("  with x as (select 1) select * from x")
    assert plannable("UPDATE blocks SET text='a' WHERE uid='b'")
    assert not plannable("-- TRIGGER blocks_fts_ai")
    assert not plannable("PRAGMA foreign_keys=ON")
    assert not plannable("BEGIN")


def test_full_scans_ignores_indexed_virtual_and_cte():
    details = ["SCAN blocks", "SCAN pages USING INDEX idx_x", "SEARCH refs USING INDEX r (b=?)",
               "SCAN blocks_fts VIRTUAL TABLE INDEX 0:M1", "SCAN chain", "SCAN CONSTANT ROW",
               "SCAN refs USING COVERING INDEX r2"]
    assert full_scans(details, TABLES) == ["SCAN blocks"]


def test_aliases_maps_from_and_join_aliases_to_tables():
    sql = ("WITH RECURSIVE anc(uid) AS (SELECT uid FROM blocks WHERE uid='x') "
           "SELECT b.uid FROM blocks b JOIN pages AS p ON p.title = b.page_title "
           "LEFT JOIN refs r ON r.src = b.uid JOIN anc a ON a.uid = b.uid "
           "WHERE b.text LIKE '%x%'")
    assert aliases(sql) == {"b": "blocks", "p": "pages", "r": "refs", "a": "anc"}


def test_aliases_skips_keywords_after_unaliased_tables():
    sql = "SELECT * FROM blocks WHERE uid IN (SELECT uid FROM refs JOIN pages ON 1) ORDER BY 1"
    assert aliases(sql) == {}


def test_aliases_keeps_the_next_aliased_table_after_an_unaliased_one():
    # an unaliased table directly followed by JOIN must not swallow that
    # JOIN as its own (bogus, filtered) alias and so skip the real one after it
    sql = "SELECT * FROM blocks JOIN pages p ON p.title = blocks.page_title"
    assert aliases(sql) == {"p": "pages"}


def test_aliases_sees_into_a_parenthesised_join_but_not_a_subquery():
    sql = ("SELECT c.uid FROM blocks c LEFT JOIN (refs r JOIN pages a ON a.id = r.t) "
           "ON r.src = c.uid JOIN (SELECT uid u FROM blocks) s ON s.u = c.uid")
    assert aliases(sql) == {"c": "blocks", "r": "refs", "a": "pages"}


def test_full_scans_resolves_aliased_rows():
    details = ["SCAN b", "SCAN p USING INDEX idx_p", "SCAN a", "SEARCH r USING INDEX r (src=?)"]
    names = {"b": "blocks", "p": "pages", "a": "anc", "r": "refs"}
    assert full_scans(details, TABLES, names) == ["SCAN b"]


def test_index_scans_are_the_whole_index_rows_full_scans_leaves_out():
    details = ["SCAN b", "SCAN p USING INDEX idx_p", "SCAN r USING COVERING INDEX r2",
               "SCAN a USING INDEX x", "SCAN blocks_fts VIRTUAL TABLE INDEX 0:M1",
               "SEARCH r USING INDEX r (src=?)", "SCAN CONSTANT ROW"]
    names = {"b": "blocks", "p": "pages", "a": "anc", "r": "refs"}
    assert index_scans(details, TABLES, names) == [
        "SCAN p USING INDEX idx_p", "SCAN r USING COVERING INDEX r2"]
    assert full_scans(details, TABLES, names) == ["SCAN b"]


def test_a_search_that_matches_most_of_an_index_is_not_an_index_scan():
    # `parent_uid IS NULL` plans as this search, though it visits every
    # top-level block: only the VM step count sees its size
    details = ["SEARCH c USING INDEX idx_blocks_parent (parent_uid=?)"]
    assert index_scans(details, TABLES, {"c": "blocks"}) == []
