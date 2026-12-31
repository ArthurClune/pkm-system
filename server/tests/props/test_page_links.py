"""`PageLinks.judge` on histories where a stale edit's link could open a
page that took the title since. Unmarked: these run in the default suite.
`typed_back` draws two of the three too rarely to rely on."""
import pytest

from pkm.contracts.titles import CanonicalTitle
from pkm.server.page_events import Fate, PageEvents, Window
from pkm.test_data.ids import uid_of
from props.harness import fresh_app, template_db_path
from props.model import CLIENT
from props.page_links import Draft, PageLinks, link_pairs
from props.test_teeth import expect_caught
from test_ops_endpoint import (_chained_push, _latest_seq, _ml_texts, _rename,
                               _type)

BASE = "see [[Aa]]"
LENT = [("rename", "Aa", "Dd"), ("rename", "Bb", "Aa"), ("delete", "Aa")]


follow = PageEvents.follow


def first_event_only(self: PageEvents, title: CanonicalTitle,
                     window: Window) -> Fate:
    fate = follow(self, title, window)
    return (Fate("moved", fate.names[0], fate.names[:1], fate.seqs[:1])
            if fate.names else Fate("same", title, (), ()))


@pytest.mark.parametrize("steps", [
    [("type", "see [[Aa]] and [[Bb]]"), ("delete", "Aa"),
     ("rename", "Bb", "Aa")],
    [*LENT, ("type", "see [[Dd]] and [[Ff]]"), ("delete", "Dd"),
     ("rename", "Ff", "Dd")],
    [*LENT, ("type", "see [[Dd]] typed"), ("rename", "Dd", "Ee"),
     ("rename", "Ff", "Dd")],
], ids=["its own title", "a title renamed to", "a title renamed from"])
def test_a_stale_link_opens_no_page_that_took_its_title(
        monkeypatch: pytest.MonkeyPatch, steps: list[tuple[str, ...]]
        ) -> None:
    def judge() -> None:
        app = fresh_app(template_db_path())
        try:
            client = app.client
            _type(client, "[[Aa]] [[Bb]] [[Ff]]")
            _type(client, BASE)
            seen = _latest_seq(client)
            links = PageLinks(app, uid_of("uid_b1"))
            links.saw(sent=(BASE,))
            for step, *names in steps:
                if step == "type":
                    _type(client, names[0])
                    links.saw(sent=(names[0],))
                elif step == "rename":
                    _rename(client, *names)
                    links.saw(moved=(names[0], names[1]))
                else:
                    r = client.delete(f"/api/page/{names[0]}")
                    assert r.status_code == 200, r.text
                    links.saw(died=names[0])
            until = len(links.moments)
            _chained_push(client, BASE, BASE + " x", seen_seq=seen)
            links.saw(sent=(BASE + " x",))
            for name, now in link_pairs(BASE + " x", _ml_texts(client)[0]):
                links.judge(name, now, Draft(CLIENT, (BASE,), 0, 0, until,
                                             dated=True))
        finally:
            app.close()

    judge()
    # the first of a title's events alone, as a block's own rows give them
    monkeypatch.setattr(PageEvents, "follow", first_event_only)
    expect_caught(judge, "links_open_their_pages")
