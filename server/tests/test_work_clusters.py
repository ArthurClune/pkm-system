"""Current Work's clusters: the rule, then the route that feeds it."""
import pytest

from pkm.contracts.ops import BlockUid, PageId
from pkm.contracts.responses import WorkClustersPayload
from pkm.server.db import open_db
from pkm.server.work_clusters import EditedBlock, TopBlock, build_clusters
from pkm.test_data.ids import canonical_title_of, page_id_of, uid_of

MIN = 60_000
DAY = 24 * 60 * MIN
NOW = 1_800_000_000_000


class Notes:
    """Edits, and the links in them. A page is named by its number."""

    def __init__(self) -> None:
        self.blocks: list[EditedBlock] = []
        self.links: dict[BlockUid, set[PageId]] = {}
        self.linked_from: dict[PageId, int] = {}
        self.tops: dict[BlockUid, TopBlock] = {}

    def edit(self, page: int, at: int, *to: int, on: str | None = None,
             under: str | None = None) -> str:
        name = f"tuid-{len(self.blocks):05}"
        uid = uid_of(name)
        self.blocks.append(EditedBlock(
            uid, page_id_of(page), canonical_title_of(on or f"P{page}"),
            at))
        self.links[uid] = {page_id_of(t) for t in to}
        top = under or name
        self.tops[uid] = TopBlock(uid_of(top), f"text of {top}")
        return name

    def clusters(self) -> WorkClustersPayload:
        return build_clusters(14, self.blocks, self.links, self.linked_from,
                              self.tops)


def shape(payload: WorkClustersPayload) -> list[tuple[str, list[int]]]:
    return [(c.title, [p.id for p in c.pages]) for c in payload.clusters]


def test_pages_that_link_are_a_cluster_and_the_rest_are_listed():
    n = Notes()
    n.edit(1, 5 * MIN, 2)
    n.edit(2, 9 * MIN)
    n.edit(3, 7 * MIN)
    n.edit(4, 8 * MIN, 99)  # not edited in the window
    out = n.clusters()
    assert shape(out) == [("P2", [2, 1])]
    assert [p.id for p in out.rest] == [4, 3]
    assert out.bulk_pages == 0


def test_a_chain_is_one_cluster_named_after_the_most_joined_page():
    n = Notes()
    n.edit(1, 9 * MIN, 2)
    n.edit(2, 1 * MIN, 3)
    n.edit(3, 5 * MIN)
    assert shape(n.clusters()) == [("P2", [1, 3, 2])]


def test_a_cluster_is_as_long_as_its_chain():
    n = Notes()
    for page in range(1, 3001):
        n.edit(page, page * MIN, page + 1)
    assert [len(c.pages) for c in n.clusters().clusters] == [3000]


def test_a_page_that_links_to_itself_is_no_cluster():
    n = Notes()
    n.edit(1, MIN, 1)
    out = n.clusters()
    assert out.clusters == []
    assert [p.id for p in out.rest] == [1]


@pytest.mark.parametrize(("pages", "joins"), [(30, True), (31, False)])
def test_a_page_that_many_others_link_to_joins_nothing(pages, joins):
    n = Notes()
    n.edit(1, 1 * MIN, 9)
    n.edit(2, 2 * MIN, 9)
    n.edit(9, 3 * MIN)
    n.linked_from = {page_id_of(9): pages}
    out = n.clusters()
    assert len(out.clusters) == (1 if joins else 0)
    assert len(out.rest) == (0 if joins else 3)


@pytest.mark.parametrize(("pages", "bulk"), [(20, 0), (21, 21)])
def test_a_minute_that_changed_many_pages_does_not_count(pages, bulk):
    n = Notes()
    for page in range(1, pages + 1):
        n.edit(page, 5 * MIN + page, 1)
    out = n.clusters()
    assert out.bulk_pages == bulk
    assert (out.clusters == []) == (bulk > 0)
    assert out.rest == []


def test_a_page_with_an_edit_of_its_own_is_not_left_out():
    n = Notes()
    for page in range(1, 22):
        n.edit(page, 5 * MIN, 1)
    n.edit(1, 2 * MIN)
    out = n.clusters()
    assert [(p.id, p.updated_at) for p in out.rest] == [(1, 2 * MIN)]
    assert out.bulk_pages == 20


def test_a_daily_note_counts_towards_a_bulk_edit():
    n = Notes()
    for page in range(1, 21):
        n.edit(page, 5 * MIN, 1)
    n.edit(50, 5 * MIN, on="July 10th, 2026")
    assert n.clusters().bulk_pages == 20


def test_a_page_many_link_to_joins_nothing_by_its_own_links_either():
    n = Notes()
    n.edit(1, 5 * MIN, 2)
    n.edit(2, 4 * MIN)
    n.linked_from[page_id_of(1)] = 31
    out = n.clusters()
    assert (out.clusters, [p.id for p in out.rest]) == ([], [1, 2])


def test_a_page_is_as_late_as_its_latest_edit():
    n = Notes()
    for at in (3, 9, 6):
        n.edit(1, at * MIN)
    assert [p.updated_at for p in n.clusters().rest] == [9 * MIN]


def test_ties_go_to_the_latest_edited_then_the_lowest_id():
    n = Notes()
    n.edit(4, 5 * MIN, 3)
    n.edit(3, 5 * MIN)
    n.edit(1, 5 * MIN, 2)
    n.edit(2, 6 * MIN)
    n.edit(8, 6 * MIN)
    n.edit(7, 6 * MIN)
    out = n.clusters()
    assert shape(out) == [("P2", [2, 1]), ("P3", [3, 4])]
    assert [p.id for p in out.rest] == [7, 8]


def test_a_daily_line_is_in_each_cluster_it_links_to_once():
    n = Notes()
    n.edit(1, 5 * MIN, 2)
    n.edit(2, 5 * MIN)
    n.edit(3, 4 * MIN, 4)
    n.edit(4, 4 * MIN)
    day = "July 10th, 2026"
    old = n.edit(50, 1 * MIN, 1, on=day)
    line = n.edit(50, 1 * MIN, on=day)
    n.edit(50, 2 * MIN, 1, 3, on=day, under=line)
    n.edit(50, 3 * MIN, 2, on=day, under=line)
    n.edit(50, 9 * MIN, 77, on=day)
    out = n.clusters()
    assert [[x.uid for x in c.lines] for c in out.clusters] == [
        [line, old], [line]]
    assert out.clusters[1].lines[0].text == f"text of {line}"
    assert out.clusters[1].lines[0].page_title == day
    assert out.rest == []


def test_lines_go_by_the_latest_edit_in_them_then_by_uid():
    n = Notes()
    n.edit(1, 5 * MIN, 2)
    n.edit(2, 5 * MIN)
    day = "July 10th, 2026"
    first = n.edit(50, 9 * MIN, 1, on=day)
    n.edit(50, 2 * MIN, 1, on=day, under=first)
    middle = n.edit(50, 7 * MIN, 1, on=day)
    late = n.edit(50, 3 * MIN, 1, on=day, under="tuid-late")
    tied = n.edit(50, 3 * MIN, 1, on=day, under="tuid-early")
    assert late < tied
    assert [x.uid for x in n.clusters().clusters[0].lines] == [
        first, middle, "tuid-early", "tuid-late"]


def test_a_daily_line_changed_by_a_bulk_edit_is_not_shown():
    n = Notes()
    n.edit(1, 5 * MIN, 2)
    n.edit(2, 5 * MIN)
    n.edit(50, 8 * MIN, 1, on="July 10th, 2026")
    for page in range(100, 120):
        n.edit(page, 8 * MIN)
    assert n.clusters().clusters[0].lines == []


def test_two_daily_notes_that_link_are_no_cluster():
    n = Notes()
    n.edit(50, MIN, 51, on="July 10th, 2026")
    n.edit(51, MIN, 50, on="July 11th, 2026")
    out = n.clusters()
    assert (out.clusters, out.rest, out.bulk_pages) == ([], [], 0)


URL = "/api/current-work/clusters"


@pytest.fixture
def seed(client, seeded_config, fixed_now):
    fixed_now(NOW)

    def add(pages, blocks, refs):
        con = open_db(seeded_config.db_path)
        con.executemany("INSERT INTO pages(id, title) VALUES (?,?)", pages)
        con.executemany(
            "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
            " updated_at) VALUES (?,?,?,0,?,?)", blocks)
        con.executemany("INSERT INTO refs VALUES (?,?,?)", refs)
        con.commit()
        con.close()
    return add


def titles(body) -> list[list[str]]:
    return [[p["title"] for p in c["pages"]] for c in body["clusters"]]


def test_the_route_joins_by_links_and_tags_not_attribute_names(client, seed):
    seed([(901, "Oak"), (902, "Elm"), (903, "Ash"), (904, "Fir")],
         [("wcuid-1", 901, None, "x", NOW), ("wcuid-2", 902, None, "x", NOW - 1),
          ("wcuid-3", 903, None, "x", NOW - 2),
          ("wcuid-4", 904, None, "x", NOW - 3)],
         [("wcuid-1", 902, "link"), ("wcuid-1", 903, "tag"),
          ("wcuid-1", 904, "attribute")])
    body = client.get(URL).json()
    assert titles(body) == [["Oak", "Elm", "Ash"]]
    assert [p["title"] for p in body["rest"]] == ["Fir"]
    assert body["days"] == 14


@pytest.mark.parametrize("days", [7, 14, 28])
def test_the_window_ends_now_and_leaves_out_its_first_moment(
        client, seed, days):
    seed([(901, "In"), (902, "Now"), (903, "Out"), (904, "Ahead")],
         [("wcuid-1", 901, None, "x", NOW - days * DAY + 1),
          ("wcuid-2", 902, None, "x", NOW),
          ("wcuid-3", 903, None, "x", NOW - days * DAY),
          ("wcuid-4", 904, None, "x", NOW + 1)], [])
    body = client.get(URL, params={"days": days}).json()
    assert [p["title"] for p in body["rest"]] == ["Now", "In"]


def test_a_nested_daily_block_brings_its_top_level_line(client, seed):
    seed([(901, "Oak"), (902, "Elm"), (903, "May 4th, 2027")],
         [("wcuid-1", 901, None, "x", NOW), ("wcuid-2", 902, None, "x", NOW),
          ("wcuid-3", 903, None, "Walk", None),
          ("wcuid-4", 903, "wcuid-3", "on", None),
          ("wcuid-5", 903, "wcuid-4", "[[Oak]]", NOW)],
         [("wcuid-1", 902, "link"), ("wcuid-5", 901, "link")])
    assert client.get(URL).json()["clusters"][0]["lines"] == [
        {"uid": "wcuid-3", "page_title": "May 4th, 2027", "text": "Walk"}]


@pytest.mark.parametrize(("others", "clusters"), [(29, 1), (30, 0)])
def test_the_pages_that_link_to_a_page_are_counted_once_each(
        client, seed, others, clusters):
    """Oak links to Elm too. A daily note, Elm itself, an attribute and a
    second link from one page do not count."""
    many = range(1000, 1000 + others)
    seed([(901, "Oak"), (902, "Elm"), (903, "May 4th, 2027"), (904, "Fir"),
          *((i, f"Old {i}") for i in many)],
         [("wcuid-1", 901, None, "x", NOW), ("wcuid-2", 902, None, "x", NOW),
          ("wcuid-3", 903, None, "x", None), ("wcuid-4", 904, None, "x", None),
          ("wcuid-5", 901, None, "x", None),
          *((f"wcold-{i}", i, None, "x", None) for i in many)],
         [("wcuid-1", 902, "link"), ("wcuid-2", 902, "link"),
          ("wcuid-3", 902, "link"), ("wcuid-4", 902, "attribute"),
          ("wcuid-5", 902, "tag"),
          *((f"wcold-{i}", 902, "link") for i in many)])
    assert len(client.get(URL).json()["clusters"]) == clusters


@pytest.mark.parametrize("days", ["9", "0", "-7", "x", ""])
def test_another_window_is_refused(client, days):
    assert client.get(URL, params={"days": days}).status_code == 422


def test_it_needs_a_login(anon_client):
    assert anon_client.get(URL).status_code == 401


def test_it_answers_at_the_int64_extremes(client, fixed_now):
    for now in (-(2 ** 63), 2 ** 63 - 1):
        fixed_now(now)
        assert client.get(URL).status_code == 200, now
