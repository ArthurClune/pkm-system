import io
import json

import pytest

from pkm.cli.main import main
from pkm.client.core import ApiError
from pkm.contracts.daily import title_for_date
from pkm.contracts.ops import BatchId, BlockUid
from pkm.contracts.responses import BlockNode, BlockPayload
from pkm.contracts.titles import RawTitle
from pkm.test_data.ids import batch_id_of, raw_title_of


@pytest.fixture()
def run(pkm_client, capsys, monkeypatch):
    def _run(*argv: str, stdin: str | None = None) -> tuple[int, str, str]:
        if stdin is not None:
            monkeypatch.setattr("sys.stdin", io.StringIO(stdin))
        code = main(list(argv), make_client=lambda: pkm_client)
        out, err = capsys.readouterr()
        return code, out, err
    return _run


def _page_texts(pkm_client, title_text: str):
    def _flat(nodes):
        for n in nodes:
            yield n.text
            yield from _flat(n.children)
    return list(_flat(pkm_client.get_page(raw_title_of(title_text)).blocks))


def test_save_to_named_page(run, pkm_client):
    code, out, _ = run("save", "-p", "AI", "quick note")
    assert code == 0
    assert out.startswith("created ^")
    assert "quick note" in _page_texts(pkm_client, "AI")


def test_save_defaults_to_today(run, pkm_client):
    from datetime import date
    code, _, _ = run("save", "note for today")
    assert code == 0
    assert "note for today" in _page_texts(
        pkm_client, title_for_date(date.today()))


def test_save_creates_missing_page(run, pkm_client):
    code, _, _ = run("save", "-p", "Brand New Page", "first note")
    assert code == 0
    assert "first note" in _page_texts(pkm_client, "Brand New Page")


def test_save_propagates_forbidden_page_title_server_error(run, pkm_client):
    code, out, err = run("save", "-p", "New #Old", "must not land")

    assert code == 1
    assert out == ""
    assert (
        "400: op 0: unsupported page_title title syntax: 'New #Old'"
        in err
    )
    with pytest.raises(ApiError) as missing:
        pkm_client.get_page("New #Old")
    assert missing.value.status == 404


def test_save_propagates_the_nesting_refusal(run, pkm_client):
    code, out, err = run("save", "-p", "Lim",
                         "[[a//" * 33 + "x" + "]]" * 33)

    # op 0 is the create_page for the missing page; the block is op 1
    assert code == 1
    assert out == ""
    assert "400: op 1: block " in err
    assert "[[ nested 33 levels deep is over the limit of 32" in err
    with pytest.raises(ApiError) as missing:
        pkm_client.get_page("Lim")
    assert missing.value.status == 404


def test_save_propagates_the_title_length_refusal(run, pkm_client):
    long_title = "t" * 1001
    code, out, err = run("save", "-p", long_title, "x")

    assert code == 1
    assert out == ""
    assert ("400: op 0: page_title title of 1001 characters is over the"
            " limit of 1000") in err
    with pytest.raises(ApiError) as missing:
        pkm_client.get_page(raw_title_of(long_title))
    assert missing.value.status == 404


def test_save_stdin_outline_nests(run, pkm_client):
    code, _out, _ = run("save", "-p", "AI", "-",
                       stdin="- [[Henderson]]\n  detail line\n")
    assert code == 0
    texts = _page_texts(pkm_client, "AI")
    assert "- [[Henderson]]" in texts  # leading '-' is content, not a flag
    assert "detail line" in texts


@pytest.mark.usefixtures("a_wednesday")
@pytest.mark.parametrize("text, flags, stored", [
    ("follow up", [], ["{{TODO | due: 2026-12-23}} follow up"]),
    ("x", ["--due", "none"], ["{{TODO}} x"]),
    ("x", ["--due", "friday"], ["{{TODO | due: 2026-12-25}} x"]),
    ("x", ["--due", "Wed"], ["{{TODO | due: 2026-12-30}} x"]),
    ("{{TODO}} x", [], ["{{TODO}} x"]),
    ("{{TODO}} x", ["--due", "friday"], ["{{TODO | due: 2026-12-25}} x"]),
    ("a\n  b\nc", ["--due", "2027-01-02"],
     ["{{TODO | due: 2027-01-02}} a", "b", "{{TODO | due: 2027-01-02}} c"]),
    ("x", ["--topic", "Work"], ["{{TODO | due: 2026-12-23 | topic: Work}} x"]),
    ("x", ["--topic", "[[Work]]", "--due", "none"],
     ["{{TODO | topic: Work}} x"]),
    ("a\n  b\n{{DONE | topic: Home}} c", ["--topic", "Work"],
     ["{{TODO | due: 2026-12-23 | topic: Work}} a", "b",
      "{{TODO | topic: Work}} c"]),
    ("{{TODO | topic: Home}} x", ["--topic", "none"], ["{{TODO}} x"]),
    ("{{TODO | topic: Home}} x", [], ["{{TODO | topic: Home}} x"]),
])
def test_save_todo_flag(run, pkm_client, text, flags, stored):
    code, _, _ = run("save", "-p", "New Todos", "--todo", *flags, text)
    assert code == 0
    assert _page_texts(pkm_client, "New Todos") == stored


@pytest.mark.usefixtures("a_day_per_read")
@pytest.mark.parametrize("flags", [[], ["--due", "today"]])
def test_a_todo_with_no_page_goes_to_the_end_of_the_todo_page(
        run, pkm_client, flags):
    run("save", "-p", "TODO", "already here")
    code, _, _ = run("save", "--todo", *flags, "x")
    assert code == 0
    # dated on the command's own first reading of the clock, the 24th
    assert _page_texts(pkm_client, "TODO") == [
        "already here", "{{TODO | due: 2026-12-24}} x"]
    # The page itself exists on the real 24th: the server makes today's.
    blocks, _ = pkm_client.get_page_blocks("December 24th, 2026")
    assert blocks == []


def test_a_todo_with_no_page_creates_the_todo_page_and_its_heading(
        run, pkm_client):
    assert pkm_client.get_page_blocks("TODO") == ([], True)
    code, _, _ = run("save", "--todo", "--parent", "## Home", "x")
    assert code == 0
    (heading,) = pkm_client.get_page("TODO").blocks
    assert (heading.text, heading.heading) == ("Home", 2)
    assert len(heading.children) == 1


@pytest.mark.usefixtures("a_day_per_read")
def test_a_marker_typed_into_a_note_stays_on_the_daily_note(run, pkm_client):
    code, _, _ = run("save", "{{TODO}} x")
    assert code == 0
    assert "{{TODO}} x" in _page_texts(pkm_client, "December 23rd, 2026")


@pytest.mark.parametrize("flags, page, stored", [
    ([], "December 24th, 2026", "x"),
    (["--todo", "--due", "today"], "TODO", "{{TODO | due: 2026-12-24}} x")])
def test_a_save_reads_the_day_after_its_stdin(
        run, pkm_client, monkeypatch, a_day_per_read, flags, page, stored):
    class Slow(io.StringIO):
        def read(self, *args):
            a_day_per_read()
            return super().read(*args)
    monkeypatch.setattr("sys.stdin", Slow("x"))
    code, _, _ = run("save", "-", *flags)
    assert code == 0
    assert _page_texts(pkm_client, page) == [stored]


@pytest.mark.usefixtures("no_requests")
def test_save_refuses_a_date_without_todo(run):
    code, out, err = run("save", "-p", "AI", "--due", "today", "x")
    assert (code, out) == (1, "")
    assert "--due" in err and "--todo" in err


@pytest.mark.usefixtures("no_requests")
def test_save_refuses_a_topic_without_todo(run):
    assert run("save", "-p", "AI", "--topic", "Work", "x") == (
        1, "", "--topic needs --todo\n")


@pytest.mark.usefixtures("no_requests")
@pytest.mark.parametrize("argv", [
    ["save", "--todo", "--topic", "[|]", "x"],
    ["update", "uid_b6", "--topic", "[|]"],
    ["update", "uid_b6", "-D", "--topic", "[|]"]])
def test_a_topic_with_no_name_is_refused_before_any_request(run, argv):
    assert run(*argv) == (
        1, "", '"[|]" is not a topic: use a name or none\n')


@pytest.mark.usefixtures("no_requests")
@pytest.mark.parametrize("argv", [
    ["save", "--todo", "--due", "soon", "x"],
    ["update", "uid_b6", "--due", "soon"],
    ["update", "uid_b6", "-D", "--due", "soon"]])
def test_a_mistyped_date_is_refused_before_any_request(run, argv):
    code, out, err = run(*argv)
    assert (code, out) == (1, "")
    assert '"soon"' in err
    for word in ("YYYY-MM-DD", "today", "tomorrow", "weekday", "none"):
        assert word in err


@pytest.mark.usefixtures("no_requests")
def test_a_mistyped_date_in_a_batch_is_refused_before_any_request(run):
    code, out, err = run("batch", stdin=json.dumps([
        {"command": "create", "params": {"page": "AI", "text": "a"}},
        {"command": "todo", "params": {"page": "AI", "text": "b",
                                       "due": "soon"}}]))
    assert (code, out) == (1, "")
    assert err.startswith("batch[1]: ") and '"soon"' in err


@pytest.mark.usefixtures("a_wednesday")
def test_batch_todo_takes_a_date(run, pkm_client):
    code, _, _ = run("batch", stdin=json.dumps([
        {"command": "todo", "params": {"page": "New Todos", "text": "a"}},
        {"command": "todo", "params": {"page": "New Todos", "text": "b",
                                       "due": "tomorrow"}}]))
    assert code == 0
    assert _page_texts(pkm_client, "New Todos") == [
        "{{TODO | due: 2026-12-23}} a", "{{TODO | due: 2026-12-24}} b"]


def test_save_under_new_heading(run, pkm_client):
    code, _, _ = run("save", "-p", "AI", "--parent", "## Notes", "beneath")
    assert code == 0
    page = pkm_client.get_page("AI")
    heading = next(n for n in page.blocks if n.text == "Notes")
    assert heading.heading == 2
    assert heading.children[0].text == "beneath"


def test_save_twice_to_a_control_whitespace_titled_page_appends_and_reuses_the_heading(
        run, pkm_client):
    """A page title holding control whitespace (e.g. a stray tab) is
    normalized at creation -- "Ctrl\tTitle" is only ever stored, and
    addressable, as "Ctrl Title". A second `pkm save` to the SAME raw
    (pre-normalization) title must see the page's real, already-saved
    blocks -- not a false-empty placeholder that would reset the append
    position to the top of the page and mint a second "## Notes" heading
    the first save already created."""
    run("save", "-p", "Ctrl\tTitle", "--parent", "## Notes", "first")
    code, _, _ = run("save", "-p", "Ctrl\tTitle", "--parent", "## Notes", "second")
    assert code == 0
    page = pkm_client.get_page("Ctrl Title")
    headings = [n for n in page.blocks if n.text == "Notes"]
    assert len(headings) == 1
    assert [c.text for c in headings[0].children] == ["first", "second"]


def test_update_text(run, pkm_client):
    code, out, _ = run("update", "uid_b6", "rewritten")
    assert code == 0
    assert out == "updated ^uid_b6\n"
    assert pkm_client.get_block("uid_b6").block.text == "rewritten"


@pytest.mark.usefixtures("a_wednesday")
def test_update_done_and_todo_flags(run, pkm_client):
    run("save", "-p", "AI", "--todo", "task x")
    uid = pkm_client.todos(page="AI").groups[0].items[0].uid
    run("update", uid, "-D")
    assert pkm_client.get_block(uid).block.text == \
        "{{DONE | due: 2026-12-23}} task x"
    run("update", uid, "-T")
    assert pkm_client.get_block(uid).block.text == \
        "{{TODO | due: 2026-12-23}} task x"


@pytest.mark.usefixtures("a_wednesday")
@pytest.mark.parametrize("text, flags, stored", [
    ("{{TODO | due: 2026-12-25}} x", ["--waiting"],
     "{{WAITING | due: 2026-12-25}} x"),
    ("{{TODO | due: 2026-12-25}} x", ["--doing", "--due", "MON"],
     "{{DOING | due: 2026-12-28}} x"),
    ("{{TODO | due: 2026-12-25}} x", ["-D", "--due", "none"], "{{DONE}} x"),
    ("{{DONE}} x", ["--due", "today"], "{{DONE | due: 2026-12-23}} x"),
    ("x", ["--due", "tomorrow"], "{{TODO | due: 2026-12-24}} x"),
    ("x", ["-T"], "{{TODO | due: 2026-12-23}} x"),
    ("x", ["-D"], "{{DONE}} x"),
    ("x", ["-D", "-D"], "{{DONE}} x"),
    ("{{DOING | due: 2026-12-25}} x", ["--topic", "R&D [core] | ops"],
     "{{DOING | due: 2026-12-25 | topic: R&D core ops}} x"),
    ("{{TODO | topic: Work}} x", ["-D", "--due", "mon", "--topic", "Home"],
     "{{DONE | due: 2026-12-28 | topic: Home}} x"),
    ("{{TODO | topic: Work}} x", ["--topic", "NONE"], "{{TODO}} x"),
    ("x", ["--topic", "Work"], "{{TODO | due: 2026-12-23 | topic: Work}} x"),
    ("x", ["-D", "--topic", "Work"], "{{DONE | topic: Work}} x"),
])
def test_update_sets_status_and_date_and_keeps_the_heading(
        run, pkm_client, text, flags, stored):
    run("update", "uid_b6", f"## {text}")
    code, out, _ = run("update", "uid_b6", *flags)
    assert (code, out) == (0, "updated ^uid_b6\n")
    block = pkm_client.get_block("uid_b6").block
    assert (block.text, block.heading) == (stored, 2)


@pytest.mark.usefixtures("no_requests")
@pytest.mark.parametrize("argv", [
    [], ["-D", "-T"], ["--doing", "--waiting"], ["-T", "--doing"],
    ["-D", "-T", "--doing", "--waiting", "--due", "today"],
    ["new text", "-D"], ["new text", "--waiting"],
    ["new text", "--due", "today"], ["-", "--due", "today"],
    ["new text", "--topic", "Work"], ["-", "--topic", "none"]])
def test_update_refuses_no_change_or_two(run, argv):
    code, out, err = run("update", "uid_b6", *argv)
    assert (code, out) == (1, "")
    for choice in ("TEXT", "-D", "-T", "--doing", "--waiting", "--due",
                   "--topic"):
        assert choice in err


def test_update_stdin_strips_trailing_newline(run, pkm_client):
    code, _, _ = run("update", "uid_b6", "-", stdin="rewritten\n")
    assert code == 0
    assert pkm_client.get_block("uid_b6").block.text == "rewritten"


def test_update_stdin_strips_multiple_trailing_newlines_only(run, pkm_client):
    code, _, _ = run("update", "uid_b6", "-", stdin="rewritten  \n\n")
    assert code == 0
    assert pkm_client.get_block("uid_b6").block.text == "rewritten  "


def test_update_requires_exactly_one_change(run):
    code, _, err = run("update", "uid_b6")
    assert code == 1
    assert "either TEXT, or a todo change" in err


def test_upload_appends_image_block(run, pkm_client, tmp_path):
    png = tmp_path / "pic.png"
    png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 100)
    code, out, _ = run("upload", str(png), "-p", "AI")
    assert code == 0
    assert "/assets/" in out
    assert any(t.startswith("![pic.png](/assets/")
               for t in _page_texts(pkm_client, "AI"))


def test_upload_no_block(run, pkm_client, tmp_path):
    f = tmp_path / "doc.txt"
    f.write_text("hi")
    code, out, _ = run("upload", str(f), "--no-block")
    assert code == 0
    assert out.startswith("/assets/")
    assert not any("doc.txt" in t for t in _page_texts(pkm_client, "AI"))


def test_upload_invalid_parent_is_rejected_before_any_upload(
        run, pkm_client, tmp_path):
    png = tmp_path / "pic.png"
    png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 100)
    code, out, err = run("upload", str(png), "-p", "AI",
                         "--parent", "((no-such-uid))")
    assert code == 1
    assert "not on page" in err
    assert out == ""  # nothing printed -- the asset was never uploaded
    assert pkm_client.search_assets("pic.png").total == 0


def test_upload_post_ops_failure_deletes_the_orphaned_asset(
        run, pkm_client, tmp_path, monkeypatch):
    png = tmp_path / "pic.png"
    png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 100)

    def _fail(ops, batch_id: BatchId):
        raise ApiError(500, "boom")

    monkeypatch.setattr(pkm_client, "post_ops", _fail)
    code, out, err = run("upload", str(png), "-p", "AI")
    assert code == 1
    assert "boom" in err
    assert out == ""  # success output withheld until the link actually lands
    assert pkm_client.search_assets("pic.png").total == 0
    assert not any("pic.png" in t for t in _page_texts(pkm_client, "AI"))


def test_upload_post_ops_failure_does_not_delete_a_pre_existing_asset(
        run, pkm_client, tmp_path, monkeypatch):
    png = tmp_path / "pic.png"
    png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 100)
    code, _, _ = run("upload", str(png), "-p", "AI")
    assert code == 0  # first upload lands for real -- the asset is now in use

    def _fail(ops, batch_id: BatchId):
        raise ApiError(500, "boom")

    monkeypatch.setattr(pkm_client, "post_ops", _fail)
    code, _, _ = run("upload", str(png), "-p", "Machine Learning")
    assert code == 1
    # same content re-uploads to the same sha256 (content-addressed) --
    # it must survive since the first upload's block still references it
    assert pkm_client.search_assets("pic.png").total == 1


def test_batch_atomic_create_with_alias(run, pkm_client):
    cmds = [
        {"command": "create",
         "params": {"page": "AI", "text": "[[Meeting]] notes", "as": "mtg"}},
        {"command": "outline",
         "params": {"page": "AI", "parent": "{{mtg}}",
                    "items": ["Attendees", "Actions"]}},
    ]
    code, out, _ = run("batch", stdin=json.dumps(cmds))
    assert code == 0
    assert out == "applied 3 ops\n"
    page = pkm_client.get_page("AI")
    mtg = next(n for n in page.blocks if n.text == "[[Meeting]] notes")
    assert [c.text for c in mtg.children] == ["Attendees", "Actions"]


def _gap_seed(run, pkm_client, page, order, drop):
    """Seed `page` with plain (dense) appends in `order`, then batch-delete
    the `drop` texts by uid -- a delete leaves a gap in order_idx (nothing
    ever renumbers), the same gap a real edit history would, wherever
    `drop` falls between two kept texts in `order`. Returns the surviving
    blocks' order_idx, keyed by text, so a caller can assert the gap is
    really there before testing against it."""
    seed = [{"command": "create", "params": {"page": page, "text": t}}
            for t in order]
    code, _, _ = run("batch", stdin=json.dumps(seed))
    assert code == 0
    page_blocks = pkm_client.get_page(page).blocks
    drop_uids = [n.uid for n in page_blocks if n.text in drop]
    code, _, _ = run("batch", stdin=json.dumps(
        [{"command": "delete", "params": {"uid": u}} for u in drop_uids]))
    assert code == 0
    return {n.text: n.order_idx for n in pkm_client.get_page(page).blocks}


def test_batch_append_lands_last_on_a_page_whose_order_keys_have_a_gap(
        run, pkm_client):
    # "first" and "gap-second" land on order_idx 0 and 5 once the three
    # blocks between them are deleted -- the gap a real edit history
    # leaves (nothing ever renumbers order_idx). A later plain append (no
    # index) must land after both, not between them: the server's
    # ShiftSiblings only moves siblings at/after the append's own
    # order_idx, so an append key chosen by sibling COUNT (2, here) would
    # land second instead of last.
    order = _gap_seed(
        run, pkm_client, "Gappy",
        order=["first", "t1", "t2", "t3", "t4", "gap-second"],
        drop={"t1", "t2", "t3", "t4"})
    assert order == {"first": 0, "gap-second": 5}

    code, _, _ = run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "Gappy", "text": "appended"}}]))
    assert code == 0

    assert _page_texts(pkm_client, "Gappy") == [
        "first", "gap-second", "appended"]


def test_batch_create_at_position_lands_correctly_on_a_page_with_gaps(
        run, pkm_client):
    # Same gap as above (A@0, B@5, C@6): a position-2 create must land
    # before the page's THIRD child (C), not at raw order_idx 2 (which
    # would splice it between A and B instead -- the bug this bean fixes).
    order = _gap_seed(
        run, pkm_client, "Gappy2",
        order=["A", "t1", "t2", "t3", "t4", "B", "C"],
        drop={"t1", "t2", "t3", "t4"})
    assert order == {"A": 0, "B": 5, "C": 6}

    code, _, _ = run("batch", stdin=json.dumps(
        [{"command": "create",
          "params": {"page": "Gappy2", "text": "X", "index": 2}}]))
    assert code == 0
    assert _page_texts(pkm_client, "Gappy2") == ["A", "B", "X", "C"]


def test_batch_mixed_indexed_and_appended_create_compose_in_order(
        run, pkm_client):
    run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "Mixed1", "text": t}}
         for t in ["A", "B"]]))
    code, _, _ = run("batch", stdin=json.dumps([
        {"command": "create",
         "params": {"page": "Mixed1", "text": "X", "index": 0}},
        {"command": "create", "params": {"page": "Mixed1", "text": "Y"}},
    ]))
    assert code == 0
    assert _page_texts(pkm_client, "Mixed1") == ["X", "A", "B", "Y"]


def test_batch_two_indexed_creates_at_index_zero_compose_second_first(
        run, pkm_client):
    run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "Compose1", "text": t}}
         for t in ["A", "B"]]))
    code, _, _ = run("batch", stdin=json.dumps([
        {"command": "create",
         "params": {"page": "Compose1", "text": "X", "index": 0}},
        {"command": "create",
         "params": {"page": "Compose1", "text": "Y", "index": 0}},
    ]))
    assert code == 0
    assert _page_texts(pkm_client, "Compose1") == ["Y", "X", "A", "B"]


def test_batch_two_indexed_creates_at_index_one_compose(run, pkm_client):
    run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "Compose2", "text": t}}
         for t in ["A", "B"]]))
    code, _, _ = run("batch", stdin=json.dumps([
        {"command": "create",
         "params": {"page": "Compose2", "text": "Z", "index": 1}},
        {"command": "create",
         "params": {"page": "Compose2", "text": "W", "index": 1}},
    ]))
    assert code == 0
    assert _page_texts(pkm_client, "Compose2") == ["A", "W", "Z", "B"]


def test_batch_delete_then_indexed_create_counts_against_remaining_siblings(
        run, pkm_client):
    run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "DelCreate1", "text": t}}
         for t in ["A", "B", "C"]]))
    page = pkm_client.get_page("DelCreate1")
    a_uid = next(n.uid for n in page.blocks if n.text == "A")
    code, _, _ = run("batch", stdin=json.dumps([
        {"command": "delete", "params": {"uid": a_uid}},
        {"command": "create",
         "params": {"page": "DelCreate1", "text": "X", "index": 1}},
    ]))
    assert code == 0
    assert _page_texts(pkm_client, "DelCreate1") == ["B", "X", "C"]


def test_batch_indexed_move_within_parent_forwards(run, pkm_client):
    run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "MoveF1", "text": t}}
         for t in ["A", "B", "C", "D"]]))
    page = pkm_client.get_page("MoveF1")
    a_uid = next(n.uid for n in page.blocks if n.text == "A")
    code, _, _ = run("batch", stdin=json.dumps(
        [{"command": "move",
          "params": {"uid": a_uid, "page": "MoveF1", "index": 2}}]))
    assert code == 0
    assert _page_texts(pkm_client, "MoveF1") == ["B", "C", "A", "D"]


def test_batch_indexed_move_within_parent_backwards(run, pkm_client):
    run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "MoveB1", "text": t}}
         for t in ["A", "B", "C", "D"]]))
    page = pkm_client.get_page("MoveB1")
    d_uid = next(n.uid for n in page.blocks if n.text == "D")
    code, _, _ = run("batch", stdin=json.dumps(
        [{"command": "move",
          "params": {"uid": d_uid, "page": "MoveB1", "index": 0}}]))
    assert code == 0
    assert _page_texts(pkm_client, "MoveB1") == ["D", "A", "B", "C"]


def test_batch_indexed_move_onto_its_own_slot_is_a_no_op(run, pkm_client):
    run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "MoveSame1", "text": t}}
         for t in ["A", "B", "C", "D"]]))
    page = pkm_client.get_page("MoveSame1")
    b_uid = next(n.uid for n in page.blocks if n.text == "B")
    code, _, _ = run("batch", stdin=json.dumps(
        [{"command": "move",
          "params": {"uid": b_uid, "page": "MoveSame1", "index": 1}}]))
    assert code == 0
    assert _page_texts(pkm_client, "MoveSame1") == ["A", "B", "C", "D"]


def test_batch_indexed_move_across_parents_lands_at_position(run, pkm_client):
    seed = [
        {"command": "create",
         "params": {"page": "MoveX1", "text": "Home", "as": "home"}},
        {"command": "outline",
         "params": {"page": "MoveX1", "parent": "{{home}}",
                    "items": ["P", "Q"]}},
        {"command": "create", "params": {"page": "MoveX1", "text": "Mover"}},
    ]
    code, _, _ = run("batch", stdin=json.dumps(seed))
    assert code == 0
    page = pkm_client.get_page("MoveX1")
    home = next(n for n in page.blocks if n.text == "Home")
    mover_uid = next(n.uid for n in page.blocks if n.text == "Mover")
    code, _, _ = run("batch", stdin=json.dumps([
        {"command": "move",
         "params": {"uid": mover_uid, "page": "MoveX1",
                    "parent": f"(({home.uid}))", "index": 1}},
    ]))
    assert code == 0
    home = next(n for n in pkm_client.get_page("MoveX1").blocks
               if n.text == "Home")
    assert [c.text for c in home.children] == ["P", "Mover", "Q"]


def test_batch_index_past_the_end_appends_for_create(run, pkm_client):
    run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "PastEnd1", "text": t}}
         for t in ["A", "B"]]))
    code, _, _ = run("batch", stdin=json.dumps(
        [{"command": "create",
          "params": {"page": "PastEnd1", "text": "C", "index": 50}}]))
    assert code == 0
    assert _page_texts(pkm_client, "PastEnd1") == ["A", "B", "C"]


def test_batch_index_past_the_end_appends_for_move(run, pkm_client):
    run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "PastEnd2", "text": t}}
         for t in ["A", "B", "C"]]))
    page = pkm_client.get_page("PastEnd2")
    a_uid = next(n.uid for n in page.blocks if n.text == "A")
    code, _, _ = run("batch", stdin=json.dumps(
        [{"command": "move",
          "params": {"uid": a_uid, "page": "PastEnd2", "index": 50}}]))
    assert code == 0
    assert _page_texts(pkm_client, "PastEnd2") == ["B", "C", "A"]


def test_batch_propagates_indexed_forbidden_reference_server_error(
        run, pkm_client):
    commands = [
        {"command": "create", "params": {"page": "AI", "text": "first"}},
        {"command": "create",
         "params": {"page": "AI", "text": "[[New #Old]]"}},
    ]

    code, out, err = run("batch", stdin=json.dumps(commands))

    assert code == 1
    assert out == ""
    assert (
        "400: op 1: unsupported reference title syntax: 'New #Old'"
        in err
    )
    assert "first" not in _page_texts(pkm_client, "AI")


def test_save_empty_text_on_new_page_leaves_no_page_behind(run, pkm_client):
    # plan_save rejects empty text after the page would already have been
    # fetched/created -- the page must not persist when the save as a
    # whole fails: page creation rides the same atomic batch.
    code, _, err = run("save", "-p", "Brand New Page", "")
    assert code == 1
    assert "empty" in err
    with pytest.raises(ApiError) as e:
        pkm_client.get_page("Brand New Page")
    assert e.value.status == 404


def test_batch_failure_after_new_page_leaves_no_page_or_blocks(run, pkm_client):
    cmds = [
        {"command": "create",
         "params": {"page": "Brand New Page", "text": "hello"}},
        {"command": "zap", "params": {}},
    ]
    code, _, err = run("batch", stdin=json.dumps(cmds))
    assert code == 1
    assert "unknown command" in err
    with pytest.raises(ApiError) as e:
        pkm_client.get_page("Brand New Page")
    assert e.value.status == 404


def test_batch_bad_json_exits_1(run):
    code, _, err = run("batch", stdin="not json")
    assert code == 1
    assert "JSON" in err


def test_batch_unknown_command_exits_1(run):
    code, _, err = run("batch", stdin=json.dumps(
        [{"command": "zap", "params": {}}]))
    assert code == 1
    assert "unknown command" in err


def test_batch_non_object_item_exits_1(run):
    code, _, err = run("batch", stdin=json.dumps(["not a dict"]))
    assert code == 1
    assert "batch[0]" in err


def test_batch_missing_field_exits_1(run):
    code, _, err = run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"text": "x"}}]))
    assert code == 1
    assert "page" in err


def test_batch_wrong_typed_field_exits_1(run):
    code, _, err = run("batch", stdin=json.dumps(
        [{"command": "create", "params": {"page": "AI", "text": 123}}]))
    assert code == 1
    assert "text" in err


def test_batch_negative_index_exits_1(run):
    code, _, err = run("batch", stdin=json.dumps(
        [{"command": "create",
         "params": {"page": "AI", "text": "x", "index": -1}}]))
    assert code == 1
    assert "index" in err


def test_batch_unknown_alias_exits_1(run):
    code, _, err = run("batch", stdin=json.dumps(
        [{"command": "create",
         "params": {"page": "AI", "text": "x", "parent": "{{nope}}"}}]))
    assert code == 1
    assert "unknown alias" in err


def test_batch_reused_alias_exits_1(run):
    cmd = {"command": "create",
           "params": {"page": "AI", "text": "x", "as": "n"}}
    code, _, err = run("batch", stdin=json.dumps([cmd, cmd]))
    assert code == 1
    assert "already names" in err


def test_batch_nested_but_empty_outline_items_exits_1(run):
    # items=[[]] flattens to zero leaf strings -- must fail loudly, not
    # silently apply a zero-op batch.
    code, _, err = run("batch", stdin=json.dumps(
        [{"command": "outline", "params": {"page": "AI", "items": [[]]}}]))
    assert code == 1
    assert "items" in err


def test_batch_schema_failure_leaves_no_page_or_blocks(run, pkm_client):
    # A schema-invalid second command must fail the whole batch before the
    # first command's brand-new page is fetched/created at all: validation
    # runs before any page discovery or I/O.
    cmds = [
        {"command": "create",
         "params": {"page": "Brand New Batch Page", "text": "hello"}},
        {"command": "create", "params": {"page": "AI", "text": 123}},
    ]
    code, _, err = run("batch", stdin=json.dumps(cmds))
    assert code == 1
    assert "text" in err
    with pytest.raises(ApiError) as e:
        pkm_client.get_page("Brand New Batch Page")
    assert e.value.status == 404


def test_save_heading_text_becomes_a_real_heading(run, pkm_client):
    code, _, _ = run("save", "-p", "AI", "## Overview\n  detail")
    assert code == 0
    page = pkm_client.get_page("AI")
    overview = next(n for n in page.blocks if n.text == "Overview")
    assert overview.heading == 2
    assert overview.children[0].text == "detail"


def test_update_to_a_heading_sets_the_level(run, pkm_client):
    code, _, _ = run("update", "uid_b6", "## Rewritten")
    assert code == 0
    block = pkm_client.get_block("uid_b6").block
    assert (block.text, block.heading) == ("Rewritten", 2)


def test_update_to_plain_text_clears_the_level(run, pkm_client):
    run("update", "uid_b6", "## Rewritten")
    run("update", "uid_b6", "Rewritten again")
    block = pkm_client.get_block("uid_b6").block
    assert (block.text, block.heading) == ("Rewritten again", None)


def test_update_done_flag_keeps_the_heading(run, pkm_client):
    run("update", "uid_b6", "## Task x")
    run("update", "uid_b6", "-D")
    block = pkm_client.get_block("uid_b6").block
    assert (block.text, block.heading) == ("{{DONE}} Task x", 2)


def test_rename_prints_one_line(run, pkm_client):
    code, out, err = run("rename", "Paper", "Papers Renamed")
    assert code == 0
    assert err == ""
    assert out == 'renamed "Paper" -> "Papers Renamed"\n'
    assert pkm_client.get_page("Papers Renamed").page.title == "Papers Renamed"


@pytest.mark.parametrize(("argv", "stdin", "stored"), [
    (("-D",), None, "{{DONE}} see [[Paper]]"),
    (("see [[Paper]] too",), None, "see [[Paper]] too"),
    (None, '[{"command": "mark", "params": {"uid": "%s", "mark": "DONE"}}]',
     "{{DONE}} see [[Paper]]"),
])
def test_an_edit_keeps_a_link_typed_back_after_a_rename(
        run, pkm_client, argv, stdin, stored):
    uid = "uid_b6"
    assert run("update", uid, "see [[Paper]]")[0] == 0
    assert run("rename", "Paper", "Papers Renamed")[0] == 0
    assert pkm_client.get_block(uid).block.text == "see [[Papers Renamed]]"
    assert run("update", uid, "see [[Paper]]")[0] == 0

    code, _, err = (run("batch", stdin=stdin % uid) if stdin
                    else run("update", uid, *argv))

    assert (code, err) == (0, "")
    assert pkm_client.get_block(uid).block.text == stored
    with pytest.raises(ApiError) as missing:
        pkm_client.get_page("conflict")
    assert missing.value.status == 404


def test_rename_allow_merge_prints_merged_line(run, pkm_client):
    code, out, err = run("rename", "AI", "Machine Learning", "--allow-merge")
    assert code == 0
    assert err == ""
    assert out == 'merged "AI" into "Machine Learning"\n'


def test_rename_collision_without_allow_merge_hints_the_flag(run):
    code, out, err = run("rename", "AI", "Machine Learning")
    assert code == 1
    assert out == ""
    assert "already exists" in err
    assert "--allow-merge" in err


def test_rename_json_emits_the_response_model(run):
    code, out, err = run("rename", "Paper", "Papers Renamed", "--json")
    assert code == 0
    assert err == ""
    assert json.loads(out) == {"result": "renamed", "title": "Papers Renamed"}


def test_update_addresses_a_legacy_leading_dash_uid_via_double_dash(
        run, pkm_client):
    # Same argparse hazard as `pkm get`: a uid starting with '-' must be
    # addressed with `--` to end option parsing.
    legacy_uid = "-legacy1a2b3c"
    pkm_client.post_ops([
        {"op": "create", "uid": legacy_uid, "page_title": "AI",
         "parent_uid": None, "order_idx": 52, "text": "legacy dash block"},
    ], batch_id="legacy-dash-update")
    code, out, _ = run("update", "--", legacy_uid, "rewritten legacy block")
    assert code == 0
    assert out == f"updated ^{legacy_uid}\n"
    assert pkm_client.get_block(legacy_uid).block.text == \
        "rewritten legacy block"


def test_update_done_flag_on_a_legacy_leading_dash_uid_puts_flags_before_the_guard(
        run, pkm_client):
    # -D/-T must come before `--` since everything after it is positional.
    legacy_uid = "-legacy4d5e6f"
    pkm_client.post_ops([
        {"op": "create", "uid": legacy_uid, "page_title": "AI",
         "parent_uid": None, "order_idx": 53, "text": "{{TODO}} legacy task"},
    ], batch_id="legacy-dash-update-done")
    code, _, _ = run("update", "-D", "--", legacy_uid)
    assert code == 0
    assert pkm_client.get_block(legacy_uid).block.text == \
        "{{DONE}} legacy task"


def test_batch_reports_a_move_that_would_make_a_cycle_and_exits_1(
        run, pkm_client):
    # Moving a block under its own child is skipped, not a 400
    from datetime import date
    today = title_for_date(date.today())
    cmds = [
        {"command": "move", "params": {"uid": "uid_b2",
                                       "page": "Machine Learning",
                                       "parent": "((uid_b3))"}},
        {"command": "create", "params": {"page": "AI", "text": "kept"}},
    ]
    code, out, err = run("batch", stdin=json.dumps(cmds))
    assert code == 1
    assert out.splitlines()[:2] == [
        "warning: skipped 1 of 2 ops; the other 1 was applied",
        "  move ^uid_b2: target is the block itself or one of its"
        f" descendants; noted on [[{today}]]"]
    assert "do not re-run the batch" in err
    assert "kept" in _page_texts(pkm_client, "AI")


def test_batch_reports_ops_skipped_for_a_missing_uid_and_exits_1(
        run, pkm_client):
    # batch update/move/delete send the uid unchecked; a mistyped one is
    # skipped server-side (never a 400), so the ack's `skipped` list is
    # the only signal -- it must not read as a clean success
    from datetime import date
    today = title_for_date(date.today())
    cmds = [
        {"command": "update", "params": {"uid": "uid_typo99",
                                         "text": "meant for b3"}},
        {"command": "delete", "params": {"uid": "uid_typo98"}},
        {"command": "create", "params": {"page": "AI", "text": "kept"}},
    ]
    code, out, err = run("batch", stdin=json.dumps(cmds))
    assert code == 1
    assert out == (
        "warning: skipped 3 of 4 ops; the other 1 was applied\n"
        f"  update_text ^uid_typo99: block not found; noted on [[{today}]]\n"
        f"  set_heading ^uid_typo99: block not found; noted on [[{today}]]\n"
        "  delete ^uid_typo98: block not found; nothing written\n"
        "the batch is committed: fix the skipped ops on their own, do not re-run it\n")
    assert "do not re-run the batch" in err
    assert "kept" in _page_texts(pkm_client, "AI")


def _seed_root_with_child(pkm_client, batch_id: BatchId):
    pkm_client.post_ops([
        {"op": "create", "uid": "gdroot0001", "page_title": "AI",
         "parent_uid": None, "order_idx": 60, "text": "doomed root"},
        {"op": "create", "uid": "gdchild001", "page_title": "AI",
         "parent_uid": "gdroot0001", "order_idx": 0, "text": "server child"},
    ], batch_id=batch_id)


def _today_texts(pkm_client):
    from datetime import date
    try:
        return _page_texts(pkm_client, title_for_date(date.today()))
    except ApiError as e:
        assert e.status == 404
        return []


def test_batch_delete_matching_subtree_lands_no_copy(run, pkm_client):
    _seed_root_with_child(pkm_client, batch_id_of("gd-seed-match"))
    code, out, _ = run("batch", stdin=json.dumps(
        [{"command": "delete", "params": {"uid": "gdroot0001"}}]))
    assert code == 0
    assert out == "applied 1 ops\n"
    assert "doomed root" not in _page_texts(pkm_client, "AI")
    assert not any("[[conflict]]" in t for t in _today_texts(pkm_client))


def test_batch_delete_stale_fetch_lands_the_copy(
        run, pkm_client, monkeypatch):
    # The fetch saw an older child text than the server now holds: the
    # delete still applies, and the server's texts are kept under the
    # conflict header on today's daily page. A lone `delete` names no
    # page, so `apply_batch` learns "AI" from `get_block` and then hashes
    # the subtree from `get_page_blocks("AI")` (see `_delete_subtrees`);
    # both are staled here so the hash reflects the same older snapshot
    # regardless of which one the resolution path lands on.
    _seed_root_with_child(pkm_client, batch_id_of("gd-seed-stale"))
    real_get_block = pkm_client.get_block
    real_get_page_blocks = pkm_client.get_page_blocks

    def _rebuilt(node: BlockNode, text: str, children: list[BlockNode]):
        return BlockNode(uid=node.uid, text=text, heading=node.heading,
                         view_type=node.view_type, collapsed=node.collapsed,
                         order_idx=node.order_idx, created_at=node.created_at,
                         updated_at=node.updated_at, children=children)

    def _stale_children(children):
        return [_rebuilt(c, "what the fetch saw", c.children)
                for c in children]

    def _stale_get_block(uid: BlockUid):
        payload = real_get_block(uid)
        block = payload.block
        staled = _rebuilt(block, block.text, _stale_children(block.children))
        return BlockPayload(page=payload.page, block=staled,
                            breadcrumbs=payload.breadcrumbs,
                            block_ref_texts=payload.block_ref_texts)

    def _stale_get_page_blocks(title: RawTitle):
        blocks, missing = real_get_page_blocks(title)
        if title != "AI":
            return blocks, missing
        staled = [_rebuilt(b, b.text, _stale_children(b.children))
                  if b.uid == "gdroot0001" else b for b in blocks]
        return staled, missing

    monkeypatch.setattr(pkm_client, "get_block", _stale_get_block)
    monkeypatch.setattr(pkm_client, "get_page_blocks", _stale_get_page_blocks)
    code, _, _ = run("batch", stdin=json.dumps(
        [{"command": "delete", "params": {"uid": "gdroot0001"}}]))
    assert code == 0
    assert "doomed root" not in _page_texts(pkm_client, "AI")
    from datetime import date
    today = pkm_client.get_page(title_for_date(date.today()))
    [header] = [n for n in today.blocks if n.text ==
                "[[conflict]] [[AI]] — deleted while edited elsewhere"]
    [root_copy] = header.children
    assert root_copy.text == "doomed root"
    assert [c.text for c in root_copy.children] == ["server child"]


def test_batch_delete_of_a_missing_uid_still_reports_skipped(run, pkm_client):
    code, out, err = run("batch", stdin=json.dumps(
        [{"command": "delete", "params": {"uid": "gdmissing1"}}]))
    assert code == 1
    assert out.splitlines()[:2] == [
        "warning: skipped 1 of 1 ops; nothing else was applied",
        "  delete ^gdmissing1: block not found; nothing written"]
    assert "do not re-run the batch" in err


def test_batch_delete_fetch_failure_fails_the_batch(
        run, pkm_client, monkeypatch):
    # Only a 404 means "no such block"; any other fetch failure must not
    # quietly send the delete unguarded.
    _seed_root_with_child(pkm_client, batch_id_of("gd-seed-fail"))

    def _broken_get_block(uid: BlockUid):
        raise ApiError(503, "unavailable")

    monkeypatch.setattr(pkm_client, "get_block", _broken_get_block)
    code, out, err = run("batch", stdin=json.dumps(
        [{"command": "delete", "params": {"uid": "gdroot0001"}}]))
    assert code == 1
    assert out == ""
    assert "503" in err
    assert "doomed root" in _page_texts(pkm_client, "AI")


def test_batch_naming_one_page_by_two_spellings_keeps_command_order(
        run, pkm_client):
    # Each spelling was planned against its own copy of the page, so the
    # second spelling's append took the first's slot and landed above it.
    code, _, _ = run("batch", stdin=json.dumps([
        {"command": "create", "params": {"page": "AI\n", "text": "one"}},
        {"command": "create", "params": {"page": "AI", "text": "two"}},
        {"command": "create", "params": {"page": "Spelled\tTwice", "text": "three"}},
        {"command": "create", "params": {"page": "Spelled Twice", "text": "four"}},
    ]))
    assert code == 0
    assert _page_texts(pkm_client, "AI")[-2:] == ["one", "two"]
    assert _page_texts(pkm_client, "Spelled Twice") == ["three", "four"]


def test_batch_folds_padded_spellings_of_a_new_page_under_the_plain_space_flag(
        run, pkm_client, seeded_config):
    from pkm.server.db import open_db
    from pkm.server.sync_meta import set_plain_space_title_canonicalization
    con = open_db(seeded_config.db_path)
    set_plain_space_title_canonicalization(con, True)
    con.commit()
    con.close()
    code, _, _ = run("batch", stdin=json.dumps([
        {"command": "create", "params": {"page": " Padded New", "text": "one"}},
        {"command": "create", "params": {"page": "Padded New ", "text": "two"}},
    ]))
    assert code == 0
    assert _page_texts(pkm_client, "Padded New") == ["one", "two"]


def test_batch_keeps_padded_spellings_apart_without_the_plain_space_flag(
        run, pkm_client):
    code, _, _ = run("batch", stdin=json.dumps([
        {"command": "create", "params": {"page": " Kept Apart", "text": "one"}},
        {"command": "create", "params": {"page": "Kept Apart", "text": "two"}},
    ]))
    assert code == 0
    assert _page_texts(pkm_client, " Kept Apart") == ["one"]
    assert _page_texts(pkm_client, "Kept Apart") == ["two"]


def test_batch_page_that_folds_to_nothing_still_lands(run, pkm_client):
    # A whitespace-only page spelling folded to "", which no op may carry.
    code, _, _ = run("batch", stdin=json.dumps([
        {"command": "create", "params": {"page": "\n", "text": "kept"}}]))
    assert code == 0
    assert "kept" in _page_texts(pkm_client, "Untitled")
