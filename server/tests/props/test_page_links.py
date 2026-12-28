"""`PageLinks.judge` on histories where a stale edit's link could open a
page that took the title since. Unmarked: these run in the default suite.
`typed_back` draws two of the three too rarely to rely on."""
from collections.abc import Callable

import pytest

from pkm.server import ops_apply, replay_core
from pkm.test_data.ids import uid_of
from props.harness import fresh_app, template_db_path
from props.page_links import PageLinks, link_pairs
from props.test_teeth import expect_caught
from test_ops_endpoint import (_chained_push, _latest_seq, _ml_texts, _rename,
                               _type)

BASE = "see [[Aa]]"
LENT = [("rename", "Aa", "Dd"), ("rename", "Bb", "Aa"), ("delete", "Aa")]

ownership = replay_core.ownership


def as_if_reached(linked, followed, current, _, *rest):
    return ownership(linked, followed, current, True, *rest)


def deletes_unknown(linked, followed, current, reached, _, *rest):
    return ownership(linked, followed, current, reached, frozenset(), *rest)


def block_links_all(linked, followed, _, reached, deleted, older, live,
                    canonical):
    text = " ".join(f"[[{name}]]" for name in live)
    return ownership(linked, followed, text, reached, deleted, older, live,
                     canonical)


# Each history, and the part of the rule it needs, undone.
@pytest.mark.parametrize("steps, undone", [
    ([("type", "see [[Aa]] and [[Bb]]"), ("delete", "Aa"),
      ("rename", "Bb", "Aa")], as_if_reached),
    ([*LENT, ("type", "see [[Dd]] and [[Ff]]"), ("delete", "Dd"),
      ("rename", "Ff", "Dd")], deletes_unknown),
    ([*LENT, ("type", "see [[Dd]] typed"), ("rename", "Dd", "Ee"),
      ("rename", "Ff", "Dd")], block_links_all),
], ids=["its own title", "a title renamed to", "a title renamed from"])
def test_a_stale_link_opens_no_page_that_took_its_title(
        monkeypatch: pytest.MonkeyPatch, steps: list[tuple[str, ...]],
        undone: Callable) -> None:
    def judge() -> None:
        app = fresh_app(template_db_path())
        try:
            client = app.client
            _type(client, "[[Aa]] [[Bb]] [[Ff]]")
            _type(client, BASE)
            seen = _latest_seq(client)
            links = PageLinks(app, uid_of("uid_b1"))
            links.saw(sent=BASE)
            for step, *names in steps:
                if step == "type":
                    _type(client, names[0])
                    links.saw(sent=names[0])
                elif step == "rename":
                    _rename(client, *names)
                    links.saw(moved=(names[0], names[1]))
                else:
                    r = client.delete(f"/api/page/{names[0]}")
                    assert r.status_code == 200, r.text
                    links.saw(died=names[0])
            until = len(links.moments)
            _chained_push(client, BASE, BASE + " x", seen_seq=seen)
            links.saw(sent=BASE + " x")
            for name, now in link_pairs(BASE + " x", _ml_texts(client)[0]):
                links.judge(name, now, [BASE], 0, until)
        finally:
            app.close()

    judge()
    monkeypatch.setattr(ops_apply, "ownership", undone)
    expect_caught(judge, "links_open_their_pages")
