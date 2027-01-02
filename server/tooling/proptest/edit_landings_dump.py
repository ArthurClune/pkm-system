# pattern: Imperative Shell
"""Dump what the server makes of edits that renames and deletes overtook:
uv run python -m tooling.proptest.edit_landings_dump \\
    > ../shared/fixtures/edit_landings.json
web/src/props/sync's model of a block must give each edit the same text and
the same copy. There is a case for each row of contracts/write-path.md that
the model follows: § The walk, § A link typed back, § A link typed in place of
another, § The step an op leaves, § How old a text is, § Where a title went.
Guarded by
tests/test_edit_landings_fixture.py."""
from __future__ import annotations

import json
import tempfile
from pathlib import Path
from typing import NamedTuple

from fastapi.testclient import TestClient

from pkm.contracts.ops import text_hash

from .sync_server import (FIXTURE_UIDS, PASSWORD, START_MS, Clock,
                          build_app)


class Edit(NamedTuple):
    """An edit of the one block every case follows. `synced` counts the
    renames and deletes its device had pulled, None where its batch has no
    seen_seq; `base` is the text it was made on, None for no hash."""
    synced: int | None
    base: str | None
    text: str
    load: str = "a"


class Create(NamedTuple):
    """A top-level block created on `page`."""
    synced: int | None
    page: str
    text: str


class Rename(NamedTuple):
    """`old` is created first if no page has it."""
    old: str
    new: str


class Delete(NamedTuple):
    page: str


class Day(NamedTuple):
    """Moves the clock to this many days after the start."""
    day: int


Turn = Edit | Create | Rename | Delete | Day

SEED = "fixture 1"
ONE = "[[Second]] one"
MORE = "[[Second]] one x"
TYPED = Edit(0, SEED, ONE)
AWAY = (Rename("Second", "Third"), Rename("Third", "Second"))
# ONE was the block's text until the first rename and again after the second,
# and then a device that has pulled neither sends it once more.
SENT_AGAIN = (TYPED, *AWAY, Rename("Second", "Fourth"),
              Edit(0, ONE, MORE), Edit(0, MORE, ONE))

# TWO was the block's text while another page had the title, and then a device
# that had the first page sends it. Both pages are deleted by then.
TWO = "[[Second]] [[Gamma]]"
TWO_PAGES = (Edit(0, SEED, TWO), Delete("Second"), Rename("Beta", "Second"),
             Edit(2, None, TWO), Delete("Second"),
             Edit(0, "Second [[Gamma]]", "z"), Edit(0, "z", TWO))

WALK: dict[str, tuple[Turn, ...]] = {
    "a renamed page: one step": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, MORE)),
    "renamed there, back and there again: forward in time": (
        TYPED, *AWAY, Rename("Second", "Third"), Edit(0, ONE, MORE)),
    "renamed there and back: ends where it starts": (
        TYPED, *AWAY, Edit(0, ONE, MORE)),
    "no step that starts before the one before ended": (
        Edit(0, None, "[[Third]] one"), Rename("Third", "Fourth"),
        Edit(1, None, ONE), Rename("Second", "Third"),
        Edit(2, None, "[[Fourth]] one"), Edit(1, ONE, MORE)),
    "a hash with no step": (TYPED, Edit(0, "elsewhere", "two")),
    "a hash with no step, the block's own text sent": (
        TYPED, Edit(0, "elsewhere", ONE)),
    "no hash": (TYPED, Rename("Second", "Fourth"), Edit(0, None, MORE)),
    "a rename 30 days before another": (
        TYPED, Rename("Second", "Fourth"), Day(30), Rename("Beta", "Gamma"),
        Edit(0, ONE, MORE)),
    "a rename 31 days before another": (
        TYPED, Rename("Second", "Fourth"), Day(31), Rename("Beta", "Gamma"),
        Edit(0, ONE, MORE)),
}

AGE: dict[str, tuple[Turn, ...]] = {
    "no step: as the sync": (TYPED, *AWAY, Edit(1, ONE, MORE)),
    "a route's step": (
        TYPED, Rename("Second", "Fourth"), Rename("Beta", "Second"),
        Edit(2, ONE, MORE)),
    "an op's step, the same client": (
        TYPED, Rename("Second", "Fourth"), Edit(0, "[[Fourth]] one", MORE),
        Rename("Beta", "Second"), Edit(2, MORE, "[[Second]] two")),
    "an op's step, the same client, with the age the block gave it": (
        *SENT_AGAIN, Edit(1, ONE, MORE)),
    "an op's step, another client, the block had the text before": (
        *SENT_AGAIN, Edit(3, ONE, MORE, "b")),
    "an op's step, another client, only ever sent": (
        TYPED, Rename("Second", "Fourth"), Edit(0, "[[Fourth]] one", MORE),
        Rename("Beta", "Second"), Edit(2, MORE, "[[Second]] two", "b")),
    "the same, sent from after the block had it: as of the sync": (
        TYPED, Rename("Second", "Fourth"), Rename("Second", "Third"),
        Edit(1, "[[Fourth]] one", ONE), Edit(2, ONE, MORE, "b")),
    "no seen_seq, a step": (
        TYPED, Rename("Second", "Fourth"), Rename("Fourth", "Fifth"),
        Edit(2, "[[Fifth]] one", "z"), Delete("Fifth"), Edit(None, ONE, MORE)),
    "no seen_seq, no step": (
        TYPED, Rename("Second", "Fourth"), Edit(None, "[[Fourth]] one", MORE)),
    "a title taken since the text: as of the sync": (
        TYPED, Rename("Second", "Fourth"), Rename("Beta", "Fifth"),
        Rename("Fifth", "Gamma"), Edit(2, ONE, "[[Second]] [[Fifth]]")),
    "a text sent again is as old as its batch began": (
        TYPED, Rename("Second", "Third"), Edit(0, ONE, "[[Second]] y"),
        Edit(0, "[[Second]] y", ONE), Rename("Third", "Fourth"),
        Rename("Second", "Third"), Edit(1, ONE, "two"), Edit(1, "two", ONE),
        Edit(1, ONE, "[[Second]] w"), Edit(1, "[[Second]] w", "[[Fourth]]", "b")),
    "the same, the link kept": (
        TYPED, Rename("Second", "Third"), Edit(0, ONE, "[[Second]] y"),
        Edit(0, "[[Second]] y", ONE), Rename("Third", "Fourth"),
        Rename("Second", "Third"), Edit(1, ONE, "two"), Edit(1, "two", ONE),
        Edit(1, ONE, "[[Second]] w"), Edit(1, "[[Second]] w", "[[Second]]", "b")),
}

TYPED_BACK: dict[str, tuple[Turn, ...]] = {
    "a link to the title an edit's link leaves, typed since": (
        TYPED, Rename("Second", "Fourth"), Edit(1, "[[Fourth]] one", "one"),
        Rename("Fourth", "Fifth"), Edit(2, "one", "[[Fourth]] one", "b"),
        Edit(0, ONE, MORE)),
    "a route's step: the link goes with no copy": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, "one")),
    "the first step the client's own: no copy": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, MORE),
        Edit(0, MORE, "one")),
    "the first step another client's": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, MORE),
        Edit(0, MORE, "one", "b")),
    "the first step the client's own, a later one an op's": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, MORE),
        Edit(1, "[[Fourth]] one x", "z", "b"), Rename("Fourth", "Fifth"),
        Edit(1, "z", "[[Fourth]] one x", "b"), Edit(0, MORE, "one")),
    "another client's, every link kept": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, MORE),
        Edit(0, MORE, ONE, "b")),
    "one of two links to a title goes": (
        TYPED, Rename("Second", "Fourth"),
        Edit(0, ONE, "[[Second]] [[Second]]"),
        Edit(0, "[[Second]] [[Second]]", ONE, "b")),
    "the client's own, a title looked up again from the sync": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, MORE),
        Rename("Beta", "Fifth"), Rename("Fifth", "Gamma"),
        Edit(2, MORE, "[[Fifth]] x")),
    "a title no page had, taken since: past a route's step too": (
        TYPED, Rename("Second", "Fourth"), Rename("Beta", "Fifth"),
        Edit(0, ONE, "[[Fifth]] x")),
    "the same, taken before the sync": (
        TYPED, Rename("Second", "Fourth"), Rename("Beta", "Fifth"),
        Edit(2, ONE, "[[Fifth]] x")),
    "the same, no page has taken it": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, "[[Fifth]] x")),
    "the same, taken since, and no step": (
        TYPED, Rename("Beta", "Fifth"), Edit(0, ONE, "[[Fifth]] x")),
    "the client's own step with two ages, both to one page, no seen_seq": (
        *SENT_AGAIN, Edit(None, ONE, "one")),
    "the same step, with a seen_seq": (*SENT_AGAIN, Edit(0, ONE, "one")),
    "two ages, a title gone by another delete": (
        *TWO_PAGES, Edit(0, TWO, "[[Second]] x")),
    "the same, no seen_seq": (*TWO_PAGES, Edit(None, TWO, "[[Second]] x")),
    "two ages, a title gone by the same delete": (
        Edit(0, SEED, TWO), Rename("Beta", "Fifth"), Delete("Second"),
        Edit(0, "Second [[Gamma]]", "z"), Edit(0, "z", TWO),
        Edit(0, TWO, "[[Second]] x")),
    "two ages, a title gone by one, and a page's by the other": (
        Edit(0, SEED, "[[Gamma]]"), Delete("Second"),
        Rename("Beta", "Second"), Rename("Gamma", "Fifth"),
        Edit(0, "[[Fifth]]", "z"), Edit(0, "z", "[[Gamma]]"),
        Edit(3, "[[Gamma]]", "[[Second]] x")),
    "two ages, a title that a page took between them": (
        *SENT_AGAIN, Edit(3, ONE, "[[Third]] x")),
    "two ages, a title that no page took": (
        *SENT_AGAIN, Edit(3, ONE, "[[Fifth]] x")),
    "no seen_seq, the client's own step with its own age": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, MORE),
        Edit(None, MORE, "one")),
}

# Someone online types the first page's old title again, and then a device that
# has pulled neither takes its own link out.
IN_PLACE: dict[str, tuple[Turn, ...]] = {
    "its page renamed": (
        TYPED, Rename("Second", "Fourth"),
        Edit(1, "[[Fourth]] one", ONE, "b"), Edit(0, ONE, "one")),
    "its page deleted": (
        TYPED, Delete("Second"), Edit(1, "Second one", ONE, "b"),
        Edit(0, ONE, "one")),
    "the new page renamed too": (
        TYPED, Rename("Second", "Fourth"),
        Edit(1, "[[Fourth]] one", ONE, "b"), Rename("Second", "Fifth"),
        Edit(0, ONE, "one")),
    "the words a rename left": (
        TYPED, Rename("Second", "Fourth"), Rename("Fourth", "Fifth"),
        Edit(2, "[[Fifth]] one", "[[Fourth]] one", "b"), Edit(0, ONE, "one")),
    "the link kept": (
        TYPED, Rename("Second", "Fourth"), Rename("Fourth", "Second"),
        Edit(0, ONE, MORE)),
    "nobody typed, renamed": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, "one")),
    "nobody typed, renamed and back": (TYPED, *AWAY, Edit(0, ONE, "one")),
    "nobody typed, a title another page had": (
        TYPED, Rename("Fourth", "Fifth"), Rename("Second", "Fourth"),
        Edit(0, ONE, "one")),
    "nobody typed, a title a deleted page had": (
        Edit(0, SEED, ONE), Rename("Beta", "Fourth"), Delete("Fourth"),
        Rename("Second", "Fourth"), Edit(1, ONE, "one")),
    "nobody typed, sent and stored with a title a page has left since": (
        Rename("Second", "Fourth"), Rename("Fourth", "Third"),
        Edit(0, SEED, "[[Fourth]] one"), Edit(1, "[[Fourth]] one", "one")),
    "a draft kept through a sync: as of the sync, no copy": (
        TYPED, Rename("Second", "Fourth"),
        Edit(1, "[[Fourth]] one", ONE, "b"), Edit(1, ONE, "one")),
    "no seen_seq, no step: no copy": (
        TYPED, Rename("Second", "Fourth"),
        Edit(1, "[[Fourth]] one", ONE, "b"), Edit(None, ONE, "one")),
    "no seen_seq, a step": (
        TYPED, Rename("Second", "Fourth"),
        Edit(1, "[[Fourth]] one", ONE, "b"), Rename("Second", "Fifth"),
        Edit(None, ONE, "one")),
}

STEP: dict[str, tuple[Turn, ...]] = {
    "the block holds the text sent: none": (
        TYPED, Rename("Second", "Fourth"),
        Edit(1, "[[Fourth]] one", "[[Fourth]] two"),
        Edit(1, "[[Fourth]] two", "one", "b")),
    "in place of an op's step: its own age": (
        TYPED, Rename("Second", "Fourth"), Edit(0, ONE, MORE),
        Edit(0, MORE, ONE), Edit(0, ONE, MORE), Edit(0, MORE, "one")),
    "in place of an op's, a title deleted between the two": (
        TYPED, Delete("Proptest"), Rename("Second", "Fourth"),
        Edit(0, ONE, MORE), Edit(2, "[[Fourth]] one x", "z"),
        Edit(1, "z", MORE), Edit(2, MORE, "[[Second]] [[Proptest]]")),
    "the text from a route's step's end or later: its own age": (
        TYPED, Rename("Second", "Fourth"), Rename("Fourth", "Gamma"),
        Rename("Second", "Fourth"), Edit(2, "[[Gamma]] one", ONE),
        Edit(3, ONE, MORE)),
    "it ends at the later of the two": (
        Edit(0, None, "[[Second]] b"), Rename("Second", "Fourth"),
        Edit(1, None, ONE), Rename("Fourth", "Fifth"),
        Rename("Second", "Fourth"), Edit(3, None, "[[Fourth]] b"),
        Edit(None, "[[Second]] b", ONE),
        Edit(None, ONE, MORE)),
}

TITLES: dict[str, tuple[Turn, ...]] = {
    "renamed, then deleted": (
        TYPED, Rename("Second", "Fourth"), Delete("Fourth"),
        Edit(0, ONE, MORE)),
    "deleted, and another page made since": (
        TYPED, Delete("Second"), Rename("Beta", "Second"),
        Edit(0, ONE, MORE)),
    "a page took the title, then left": (
        Delete("Second"), Rename("Beta", "Second"), Edit(1, SEED, ONE),
        Rename("Second", "Gamma"), Edit(1, ONE, MORE)),
    "a title only lent since the sync, in a text from before the delete": (
        TYPED, Delete("Second"), Rename("Third", "Second"), Delete("Second"),
        Edit(1, ONE, MORE)),
    "a create whose title is followed past a page deleted": (
        Rename("Beta", "Third"), Rename("Second", "Fourth"), Delete("Fourth"),
        Day(31), Create(1, "Second", "plain")),
    "the same, another page deleted since the record of it went": (
        Rename("Beta", "Third"), Rename("Second", "Fourth"), Delete("Fourth"),
        Day(31), Delete("Third"), Create(1, "Second", "plain")),
    "no seen_seq, the delete after the walk's last step": (
        TYPED, Rename("Second", "Fourth"), Edit(1, "[[Fourth]] one", "z"),
        Delete("Fourth"), Edit(None, ONE, MORE)),
}

SECTIONS = {
    "The walk": WALK, "How old a text is": AGE,
    "A link typed back": TYPED_BACK,
    "A link typed in place of another": IN_PLACE, "The step an op leaves": STEP,
    "Where a title went": TITLES}


class _Run:
    """One case, played on the app."""

    def __init__(self, client: TestClient) -> None:
        self.client = client
        self.committed: dict[str, dict] = {}
        self.edits: list[dict] = []
        client.post("/__proptest/reset")
        self.heads = [self._head()]

    def _get(self, path: str):
        return self.client.get(path).json()

    def _head(self) -> int:
        return self._get("/api/sync/changes?since=0")["latest_seq"]

    def _snapshot(self) -> dict:
        return self._get("/api/sync/snapshot")

    def _copies(self) -> int:
        """The blocks the server made itself. The headers would not do: a
        second copy about one block goes under the first one's."""
        return sum(not b["uid"].startswith("pt_")
                   for b in self._snapshot()["blocks"])

    def _post(self, load: str, synced: int | None, op: dict) -> str:
        batch = f"batch_case_{len(self.committed):02}"
        body: dict[str, object] = {
            "client_id": f"load-{load}", "batch_id": batch, "ops": [op]}
        if synced is not None:
            body["seen_seq"] = self.heads[synced]
        self.client.post("/api/ops", json=body).raise_for_status()
        self.committed[batch] = body
        return batch

    def play(self, turn: Turn) -> None:
        if isinstance(turn, Day):
            at = START_MS + turn.day * 24 * 60 * 60 * 1000
            self.client.post("/__proptest/clock", json={"ms": at})
        elif isinstance(turn, Edit):
            hashed = ({} if turn.base is None
                      else {"base_text_hash": text_hash(turn.base)})
            before = self._copies()
            batch = self._post(turn.load, turn.synced, {
                "op": "update_text", "uid": FIXTURE_UIDS[0],
                "text": turn.text, **hashed})
            text = next(b["text"] for b in self._snapshot()["blocks"]
                        if b["uid"] == FIXTURE_UIDS[0])
            self.edits.append({"batch": batch, "text": text,
                               "copy": self._copies() > before})
        elif isinstance(turn, Create):
            self._post("a", turn.synced, {
                "op": "create", "uid": f"pt_case_{len(self.committed)}",
                "page_title": turn.page, "parent_uid": None, "order_idx": 0,
                "text": turn.text})
        elif isinstance(turn, Rename):
            if all(p["title"] != turn.old for p in self._snapshot()["pages"]):
                self._post("other", None,
                           {"op": "create_page", "page_title": turn.old})
            self.client.post(f"/api/page/{turn.old}/rename", json={
                "new_title": turn.new, "allow_merge": False}).raise_for_status()
            self.heads.append(self._head())
        else:
            self.client.delete(f"/api/page/{turn.page}").raise_for_status()
            self.heads.append(self._head())

    def outcome(self) -> dict:
        snapshot = self._snapshot()
        return {
            "committed": self.committed,
            "applied": self._get("/__proptest/applied"),
            "renames": self._get("/__proptest/renames"),
            "deletes": self._get("/__proptest/deletes"),
            # not a copy's daily note, whose day is the local zone's
            "pages": [{"id": p["id"], "title": p["title"]}
                      for p in snapshot["pages"] if ", " not in p["title"]],
            # a copy's uid is drawn at random
            "blocks": [{"uid": b["uid"], "page_id": b["page_id"]}
                       for b in snapshot["blocks"]
                       if b["uid"].startswith("pt_")],
            "edits": self.edits}


def fixture() -> dict[str, list[dict]]:
    cases = []
    clock = Clock()
    try:
        with tempfile.TemporaryDirectory() as tmp, \
                TestClient(build_app(Path(tmp), clock)) as client:
            client.post("/api/login", json={"password": PASSWORD})
            for section, named in SECTIONS.items():
                for name, turns in named.items():
                    run = _Run(client)
                    for turn in turns:
                        run.play(turn)
                    cases.append({"section": section, "name": name,
                                  **run.outcome()})
    finally:
        clock.stop()
    return {"cases": cases}


def main() -> int:
    print(json.dumps(fixture(), indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
