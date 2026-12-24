from datetime import date, timedelta, timezone

import re

import pytest

from pkm.render import (clip_depth, render_assets, render_backlinks,
                        render_block, render_changed, render_groups,
                        render_backlinks_bounded, render_block_bounded,
                        render_changed_bounded, render_clusters,
                        render_clusters_bounded, render_groups_bounded,
                        render_page,
                        render_page_bounded, render_rename, render_search,
                        render_todos, render_todos_bounded,
                        RenderError,
                        render_title_migration_apply,
                        render_title_migration_audit)
from pkm.contracts.responses import (AssetRef, AssetSearchItem,
                                     AssetSearchPayload, BacklinkGroup,
                                     BacklinkItem, Backlinks, BlockGroup,
                                     ChangedGroup, ChangedItem,
                                     GroupItem, QueryGroup, QueryItem,
                                     SearchBlockHit, SearchPageHit,
                                     TitleMigrationBlocker, TitleMigrationGroup,
                                     TitleMigrationPage,
                                     BlockNode, BlockPayload, BlockRefText,
                                     ChangedPayload, GroupsPayload, PageMeta,
                                     PagePayload, QueryPayload,
                                     RenamePageResponse,
                                     SearchPayload, TitleMigrationApplyResponse,
                                     TitleMigrationAuditPayload,
                                     TitleMigrationSidebarRetitle, TodoGroup,
                                     TodoItem, TodosPayload, CurrentWorkPage,
                                     WorkCluster, WorkClustersPayload,
                                     WorkLine)
from pkm.test_data.ids import (
    canonical_title_of, malformed_canonical_title, malformed_uid, order_idx_of,
    page_id_of, raw_title_of, sha_of, sidebar_entry_id_of, uid_of)
from pkm.changed import ChangeStatus
from pkm.todo import parse_when
from pkm.todo_list import filter_todos
from pkm.contracts.ops import BlockUid
from pkm.contracts.titles import CanonicalTitle

TZ = timezone(timedelta(hours=1))


def _node(uid: BlockUid, text, children=(), heading=None) -> BlockNode:
    return BlockNode(uid=uid, text=text, heading=heading, view_type=None,
                     collapsed=False, order_idx=order_idx_of(0), created_at=None,
                     updated_at=None, children=list(children))


NO_BACKLINKS = Backlinks(groups=[], total_pages=0, offset=0, limit=100)


def _meta(title: CanonicalTitle) -> PageMeta:
    return PageMeta(id=page_id_of(1), title=title,
                    created_at=None, updated_at=None)


PAGE = PagePayload(
    page=_meta(canonical_title_of("Machine Learning")),
    blocks=[
        _node(uid_of("tuid-u1"), "Tags:: #AI"),
        _node(uid_of("tuid-u2"), "Papers", heading=2,
              children=[_node(uid_of("tuid-u3"), "[[Attention Is All You Need]]")]),
    ],
    backlinks=NO_BACKLINKS,
    block_ref_texts={},
    block_ref_counts={},
)


def test_render_page_markdown():
    assert render_page(PAGE) == (
        "# Machine Learning\n"
        "\n"
        "- Tags:: #AI\n"
        "- ## Papers\n"
        "  - [[Attention Is All You Need]]\n")


def test_render_page_with_uids():
    out = render_page(PAGE, include_uids=True)
    assert "- Tags:: #AI  ^tuid-u1\n" in out
    assert "  - [[Attention Is All You Need]]  ^tuid-u3\n" in out


def test_render_block_with_breadcrumbs():
    payload = BlockPayload(page=PAGE.page, block=_node(uid_of("tuid-u3"), "leaf"),
                           breadcrumbs=["Papers"], block_ref_texts={})
    assert render_block(payload) == (
        "(in: Machine Learning > Papers)\n"
        "\n"
        "- leaf\n")


def _search() -> SearchPayload:
    return SearchPayload(
        pages=[SearchPageHit(id=page_id_of(1), title=canonical_title_of("AI"))],
        blocks=[SearchBlockHit(uid=uid_of("tuid-u1"),
                               page_title=canonical_title_of("ML"),
                               snippet="…<mark>hit</mark>…")])


def test_render_search():
    assert render_search(_search()) == (
        "## Pages\n"
        "- AI\n"
        "\n"
        "## Blocks\n"
        "- [ML] …<mark>hit</mark>…\n")


def test_render_search_empty():
    assert render_search(SearchPayload(pages=[], blocks=[])) == "no results\n"


def test_render_search_compact():
    assert render_search(_search(), compact=True) == (
        "## Pages\n"
        "- AI\n"
        "\n"
        "## Blocks\n"
        "- [ML] ^tuid-u1\n")


def _group(uid_text: str, text: str) -> BlockGroup:
    return BlockGroup(page_id=page_id_of(1), page_title=canonical_title_of("AI"),
                      items=[GroupItem(uid=uid_of(uid_text), text=text)])


def test_render_groups_with_uids_and_total():
    payload = GroupsPayload(
        groups=[_group("tuid-t1", "{{TODO}} x")], total=1)
    assert render_groups(payload) == (
        "## AI\n"
        "- {{TODO}} x  ^tuid-t1\n"
        "\n"
        "(1 total)\n")


def test_render_groups_empty_with_ref_counts_hint():
    payload = QueryPayload(groups=[], total=0,
                           ref_counts={canonical_title_of("Meeting"): 312,
                                       canonical_title_of("Databases"): 51})
    out = render_groups(payload)
    assert out == ("(0 total)\n"
                   "per-ref block counts: [[Meeting]] 312, [[Databases]] 51\n")


def test_render_groups_no_hint_when_results_exist():
    group = QueryGroup(
        page_id=page_id_of(1), page_title=canonical_title_of("AI"),
        items=[QueryItem(uid=uid_of("tuid-t1"), text="x")])
    payload = QueryPayload(groups=[group], total=1,
                           ref_counts={canonical_title_of("AI"): 1})
    assert "per-ref" not in render_groups(payload)


def test_render_groups_without_ref_counts_prints_no_hint():
    # /api/unlinked returns a plain GroupsPayload -- no ref_counts field at
    # all, so an empty result must not try to read one.
    assert render_groups(GroupsPayload(groups=[], total=0)) == "(0 total)\n"


WRITTEN = 1_793_575_800_000


def _day_of(ms: int) -> date:
    assert ms == WRITTEN
    return date(2026, 11, 2)


def _todos(*texts: str, created_at: int | None = WRITTEN
           ) -> TodosPayload:
    """One todo per page, `tuid-t0` onwards."""
    return TodosPayload(
        groups=[TodoGroup(
            page_id=page_id_of(n + 1), page_title=canonical_title_of(f"P{n}"),
            items=[TodoItem(uid=uid_of(f"tuid-t{n}"), text=text,
                            created_at=created_at, updated_at=None)])
            for n, text in enumerate(texts)], total=len(texts))


def test_render_todos_says_when_an_undated_one_was_written():
    payload = _todos("{{TODO | due: 2026-12-25}} x", "{{TODO}} y",
                     "{{DOING | due: soon}} z")
    assert render_todos(payload, {}, _day_of) == (
        "## P0\n- {{TODO | due: 2026-12-25}} x  ^tuid-t0\n\n"
        "## P1\n- {{TODO}} y  ^tuid-t1  (written 2026-11-02)\n\n"
        "## P2\n- {{DOING | due: soon}} z  ^tuid-t2  (written 2026-11-02)\n"
        "\n(3 total)\n")


def test_render_todos_leaves_out_an_unrecorded_day():
    assert render_todos(_todos("{{TODO}} x", created_at=None), {},
                        _day_of) == (
        "## P0\n- {{TODO}} x  ^tuid-t0\n\n(1 total)\n")


def test_render_todos_names_each_topic_after_the_uid():
    payload = _todos("{{TODO | due: 2026-12-25}} x", "{{TODO}} y", "{{TODO}} z")
    topics = {uid_of("tuid-t0"): "Work", uid_of("tuid-t1"): "R&D core",
              uid_of("tuid-t2"): None}
    assert render_todos(payload, topics, _day_of) == (
        "## P0\n- {{TODO | due: 2026-12-25}} x  ^tuid-t0  (topic Work)\n\n"
        "## P1\n- {{TODO}} y  ^tuid-t1  (topic R&D core)"
        "  (written 2026-11-02)\n\n"
        "## P2\n- {{TODO}} z  ^tuid-t2  (written 2026-11-02)\n"
        "\n(3 total)\n")


def test_bounded_todos_that_fit_are_unchanged():
    p = _todos("{{TODO}} x")
    topics = {uid_of("tuid-t0"): "Work"}
    full = render_todos(p, topics, _day_of)
    assert render_todos_bounded(p, topics, _day_of, len(full), HINT) == full


def test_bounded_todos_clip_a_long_topic_as_they_clip_a_line():
    # one long section line would otherwise be repeated on every todo
    p = _todos(*["{{TODO}} x"] * 6)
    topics = {uid_of(f"tuid-t{n}"): "w" * 2000 for n in range(6)}
    out = render_todos_bounded(p, topics, _day_of, 1200, HINT)
    assert len(out) <= 1200
    assert "^tuid-t0  (topic www" in out
    assert "w \u2026[clipped])  (written 2026-11-02)" in out


def test_bounded_todos_keep_the_written_day_of_a_clipped_line():
    p = _todos(*["{{TODO}} " + "x" * 300] * 6)
    out = render_todos_bounded(p, {}, _day_of, 1200, HINT)
    assert len(out) <= 1200
    assert re.search(r"showing \d of 6 blocks", out)
    assert "\u2026[clipped]  ^tuid-t0  (written 2026-11-02)" in out


def test_filter_todos_drops_empty_groups_and_recounts():
    today = date(2026, 12, 25)
    payload = _todos("{{TODO | due: 2026-12-24}} x", "{{TODO}} y",
                     "{{TODO | due: 2026-12-25}} z")
    two = TodoGroup(page_id=page_id_of(9), page_title=canonical_title_of("Q"),
                    items=[i for g in payload.groups for i in g.items])
    payload = TodosPayload(groups=[*payload.groups, two], total=6)
    kept = filter_todos(payload, parse_when("overdue", today))
    assert [(g.page_title, [i.uid for i in g.items])
            for g in kept.groups] == [("P0", ["tuid-t0"]), ("Q", ["tuid-t0"])]
    assert kept.total == 2
    assert payload.total == 6
    none = filter_todos(payload, parse_when("2027-01-01", today))
    assert (none.groups, none.total) == ([], 0)


def test_render_backlinks():
    backlinks = Backlinks(
        groups=[BacklinkGroup(
            page_id=page_id_of(3),
            page_title=canonical_title_of("July 7th, 2026"),
            items=[BacklinkItem(uid=uid_of("tuid-b4"), text="Studying",
                                breadcrumbs=[])])],
        total_pages=1, offset=0, limit=100)
    assert render_backlinks(raw_title_of("Machine Learning"), backlinks) == (
        "# Backlinks: Machine Learning (1 pages)\n"
        "\n"
        "## July 7th, 2026\n"
        "- Studying\n")


def test_render_empty_text_block():
    payload = PagePayload(
        page=_meta(canonical_title_of("Test")),
        blocks=[_node(uid_of("tuid-u1"), "")],  # empty text
        backlinks=NO_BACKLINKS,
        block_ref_texts={},
        block_ref_counts={},
    )
    assert render_page(payload) == "# Test\n\n-\n"
    assert render_page(payload, include_uids=True) == "# Test\n\n-  ^tuid-u1\n"


def test_resolve_ref_texts_inlines_and_keeps_uid():
    from pkm.render import resolve_ref_texts
    from pkm.contracts.responses import BlockRefText
    ref_map = {uid_of("uid_u9"):
               BlockRefText(text="the target", page_title=canonical_title_of("P"))}
    assert resolve_ref_texts("see ((uid_u9)) here", ref_map) == \
        'see "the target" ((uid_u9)) here'


def test_resolve_ref_texts_unknown_uid_untouched():
    from pkm.render import resolve_ref_texts
    assert resolve_ref_texts("see ((uid_zz)) here", {}) == "see ((uid_zz)) here"


def test_resolve_ref_texts_nested_and_cyclic():
    from pkm.render import resolve_ref_texts
    from pkm.contracts.responses import BlockRefText
    ref_map = {uid_of("uid_a1"):
               BlockRefText(text="A says ((uid_b1))", page_title=canonical_title_of("P")),
               uid_of("uid_b1"):
               BlockRefText(text="B says ((uid_a1))", page_title=canonical_title_of("P"))}
    out = resolve_ref_texts("root ((uid_a1))", ref_map)
    # a inlined; b inlined inside it; the cyclic ((a)) inside b stays bare
    assert out == 'root "A says "B says ((uid_a1))" ((uid_b1))" ((uid_a1))'


def test_resolve_ref_texts_non_ascii_token_stays_bare():
    # render.py's old pattern was Unicode `\w`, so a non-ASCII token used to
    # resolve here even though refs.py's extractor never recognized it as a
    # block ref. Sharing refs.py's ASCII-only BLOCK_REF_TOKEN closes that
    # gap: a non-ASCII token is left bare, matching every other surface.
    from pkm.render import resolve_ref_texts
    from pkm.contracts.responses import BlockRefText
    ref_map = {malformed_uid("uidé12"):
               BlockRefText(text="unreachable", page_title=canonical_title_of("P"))}
    assert resolve_ref_texts("see ((uidé12)) here", ref_map) == \
        "see ((uidé12)) here"


def test_resolve_ref_texts_32_char_token_resolves():
    # The accepted side of the {6,32} boundary: a 32-char token is still a
    # recognized ref, same as any other length within bounds.
    from pkm.render import resolve_ref_texts
    from pkm.contracts.responses import BlockRefText
    uid32 = uid_of("a" * 32)
    ref_map = {uid32: BlockRefText(text="the target", page_title=canonical_title_of("P"))}
    assert resolve_ref_texts(f"see (({uid32})) here", ref_map) == \
        f'see "the target" (({uid32})) here'


def test_resolve_ref_texts_token_over_32_chars_stays_bare():
    # Bounded at 32 to match UID_RE: a token that long can never have been
    # minted, so it is left as plain text even when the map happens to hold
    # a matching key.
    from pkm.render import resolve_ref_texts
    from pkm.contracts.responses import BlockRefText
    overlong = malformed_uid("a" * 33)
    ref_map = {overlong: BlockRefText(text="unreachable", page_title=canonical_title_of("P"))}
    assert resolve_ref_texts(f"see (({overlong})) here", ref_map) == \
        f"see (({overlong})) here"


def test_render_page_resolve_refs():
    payload = PagePayload(
        page=PAGE.page, blocks=[_node(uid_of("tuid-u1"), "see ((uid_u9))")],
        backlinks=NO_BACKLINKS,
        block_ref_texts={uid_of("uid_u9"): BlockRefText(
            text="target", page_title=canonical_title_of("X"))},
        block_ref_counts={})
    out = render_page(payload, resolve_refs=True)
    assert '- see "target" ((uid_u9))\n' in out
    assert "see ((uid_u9))" in render_page(payload)  # default unchanged


def test_render_assets():
    ab, cd = sha_of("ab" * 32), sha_of("cd" * 32)
    payload = AssetSearchPayload(total=2, assets=[
        AssetSearchItem(
            sha256=ab, filename="graph.png", mime="image/png", size=1234,
            created_at=1753500000000, url=f"/assets/{ab}/graph.png",
            description="a bar chart of revenue", status="described",
            describe_error=None,
            refs=[AssetRef(uid=uid_of("tuid-u1"),
                           page_title=canonical_title_of("Holiday 2026")),
                  AssetRef(uid=uid_of("tuid-u2"),
                           page_title=canonical_title_of("July 26th, 2026"))]),
        AssetSearchItem(
            sha256=cd, filename="raw.png", mime="image/png", size=99,
            created_at=None, url=f"/assets/{cd}/raw.png", description=None,
            status="pending", describe_error=None, refs=[]),
    ])
    out = render_assets(payload)
    assert "graph.png" in out
    assert "a bar chart of revenue" in out
    assert "/assets/" + "ab" * 32 + "/graph.png" in out
    assert "pending" in out
    assert "  in [[Holiday 2026]] ((tuid-u1))" in out
    assert "  in [[July 26th, 2026]] ((tuid-u2))" in out
    # unreferenced asset gets no "in [[" line (its ref lines would come
    # after its URL line, i.e. after the LAST "raw.png" occurrence)
    assert "in [[" not in out.split("raw.png")[-1]


def test_render_assets_empty():
    assert render_assets(AssetSearchPayload(total=0, assets=[])) == \
        "no assets found"


def test_render_title_migration_audit_includes_state_group_details_and_merge_order():
    def page(number: int, title_text: str) -> TitleMigrationPage:
        return TitleMigrationPage(page_id=page_id_of(number),
                                  title=malformed_canonical_title(title_text))

    payload = TitleMigrationAuditPayload(
        active=False,
        digest=sha_of("7" * 64),
        groups=[
            TitleMigrationGroup(
                canonical_title=canonical_title_of("Acme"),
                survivor=page(10, "Acme"),
                sources=[page(11, " Acme"), page(12, "Acme ")],
                has_clean_twin=True,
                block_count=4,
                inbound_ref_count=4,
                sidebar_count=2,
            ),
            TitleMigrationGroup(
                canonical_title=canonical_title_of("Beta"),
                survivor=page(13, " Beta "),
                sources=[page(14, "Beta ")],
                has_clean_twin=False,
                block_count=2,
                inbound_ref_count=2,
                sidebar_count=1,
            ),
        ],
        blockers=[TitleMigrationBlocker(
            page_id=page_id_of(19), title=malformed_canonical_title("Bad #Title"),
            reason="forbidden_syntax")],
        sidebar_retitles=[],
    )
    assert render_title_migration_audit(payload) == (
        "# Title migration audit\n"
        "\n"
        "state: blocked\n"
        "digest: " + "7" * 64 + "\n"
        "groups: 2\n"
        "blockers: 1\n"
        "sidebar retitles: 0\n"
        "\n"
        "## Acme\n"
        "survivor: [10] \"Acme\"\n"
        "sources:\n"
        "- [11] \" Acme\"\n"
        "- [12] \"Acme \"\n"
        "has clean twin: yes\n"
        "counts: 4 blocks, 4 inbound refs, 2 sidebar entries\n"
        "merge order:\n"
        "- [11] \" Acme\" -> [10] \"Acme\"\n"
        "- [12] \"Acme \" -> [10] \"Acme\"\n"
        "\n"
        "## Beta\n"
        "survivor: [13] \" Beta \"\n"
        "sources:\n"
        "- [14] \"Beta \"\n"
        "has clean twin: no\n"
        "counts: 2 blocks, 2 inbound refs, 1 sidebar entry\n"
        "merge order:\n"
        "- [14] \"Beta \" -> [13] \" Beta \"\n"
        "\n"
        "## Blockers\n"
        "- [19] \"Bad #Title\" (forbidden_syntax)\n"
    )


def test_render_title_migration_audit_empty_explains_that_only_a_reviewed_audit_can_be_applied():
    payload = TitleMigrationAuditPayload(
        active=False,
        digest=sha_of("1" * 64),
        groups=[],
        blockers=[],
        sidebar_retitles=[],
    )
    assert render_title_migration_audit(payload) == (
        "# Title migration audit\n"
        "\n"
        "state: clean\n"
        "digest: " + "1" * 64 + "\n"
        "groups: 0\n"
        "blockers: 0\n"
        "sidebar retitles: 0\n"
        "\n"
        "Nothing to merge or retitle.\n"
        "Apply mode is disabled until you provide an audit digest explicitly.\n"
    )


def test_render_title_migration_audit_active_empty_says_apply_is_unavailable_because_it_is_already_active():
    payload = TitleMigrationAuditPayload(
        active=True,
        digest=sha_of("2" * 64),
        groups=[],
        blockers=[],
        sidebar_retitles=[],
    )
    assert render_title_migration_audit(payload) == (
        "# Title migration audit\n"
        "\n"
        "state: active\n"
        "digest: " + "2" * 64 + "\n"
        "groups: 0\n"
        "blockers: 0\n"
        "sidebar retitles: 0\n"
        "\n"
        "Nothing to merge or retitle.\n"
        "Migration is already active; apply mode is unavailable.\n"
    )


def _sidebar_pin() -> TitleMigrationSidebarRetitle:
    return TitleMigrationSidebarRetitle(
        sidebar_id=sidebar_entry_id_of(5),
        title=malformed_canonical_title("X  Y"),
        canonical_title=canonical_title_of("X Y"),
    )


@pytest.mark.parametrize(
    ("active", "has_group", "has_sidebar", "has_blocker", "state"),
    [
        (False, True, False, False, "ready"),
        (False, False, True, False, "ready"),
        (False, True, False, True, "blocked"),
        (True, True, False, False, "active, ready"),
        (True, False, True, False, "active, ready"),
        (True, False, False, True, "active, blocked"),
        (True, True, True, True, "active, blocked"),
    ],
)
def test_render_title_migration_audit_state_says_when_an_active_database_has_work(
        active, has_group, has_sidebar, has_blocker, state):
    """A fold rule changed after activation leaves an active database with
    groups to apply; the state must not read as plain "active" then."""
    pair = TitleMigrationGroup(
        canonical_title=canonical_title_of("A B"),
        survivor=TitleMigrationPage(page_id=page_id_of(1),
                                    title=canonical_title_of("A B")),
        sources=[TitleMigrationPage(
            page_id=page_id_of(2),
            title=malformed_canonical_title("A  B"))],
        has_clean_twin=True,
        block_count=0,
        inbound_ref_count=0,
        sidebar_count=0,
    )
    blocker = TitleMigrationBlocker(
        page_id=page_id_of(3), title=malformed_canonical_title("\u3000"),
        reason="all_space")
    pin = _sidebar_pin()
    payload = TitleMigrationAuditPayload(
        active=active,
        digest=sha_of("3" * 64),
        groups=[pair] if has_group else [],
        blockers=[blocker] if has_blocker else [],
        sidebar_retitles=[pin] if has_sidebar else [],
    )

    assert f"\nstate: {state}\n" in render_title_migration_audit(payload)


def test_render_title_migration_audit_lists_sidebar_retitles():
    payload = TitleMigrationAuditPayload(
        active=True,
        digest=sha_of("4" * 64),
        groups=[],
        blockers=[],
        sidebar_retitles=[_sidebar_pin()],
    )

    assert render_title_migration_audit(payload) == (
        "# Title migration audit\n"
        "\n"
        "state: active, ready\n"
        "digest: " + "4" * 64 + "\n"
        "groups: 0\n"
        "blockers: 0\n"
        "sidebar retitles: 1\n"
        "\n"
        "## Sidebar entries\n"
        "- [5] \"X  Y\" -> \"X Y\"\n"
    )


def test_render_title_migration_apply_includes_applied_counts_and_generation():
    payload = TitleMigrationApplyResponse(
        digest=sha_of("8" * 64),
        groups_applied=2,
        pages_retitled=1,
        pages_merged=3,
        blocks_moved=4,
        blocks_rewritten=3,
        sidebars_retitled=1,
        generation="0123456789abcdef0123456789abcdef",
    )
    assert render_title_migration_apply(payload) == (
        "# Title migration applied\n"
        "\n"
        "digest: " + "8" * 64 + "\n"
        "groups applied: 2\n"
        "pages retitled: 1\n"
        "pages merged: 3\n"
        "blocks moved: 4\n"
        "blocks rewritten: 3\n"
        "sidebar entries retitled: 1\n"
        "generation: 0123456789abcdef0123456789abcdef\n"
    )


def test_clip_depth_preserves_original_and_copies_requested_depth():
    blocks = PAGE.blocks
    clipped = clip_depth(blocks, 1)
    assert clipped[1].children == []
    assert PAGE.blocks[1].children  # original not mutated


def test_clip_depth_carries_every_field_but_the_clipped_children():
    child = _node(uid_of("tuid-kid"), "kid")
    full = BlockNode(uid=uid_of("tuid-full"), text="t", heading=2,
                     view_type="numbered", collapsed=True,
                     order_idx=order_idx_of(3), created_at=11, updated_at=22,
                     children=[child])
    # a new BlockNode field fails here until this fixture sets it
    assert full.model_fields_set == set(BlockNode.model_fields)
    [shallow] = clip_depth([full], 1)
    assert shallow.children == []
    assert shallow.model_dump(exclude={"children"}) == \
        full.model_dump(exclude={"children"})
    [deep] = clip_depth([full], 2)
    assert deep.children == [child]
    assert deep.model_dump() == full.model_dump()


def _section_blocks() -> list[BlockNode]:
    """Document-order collisions on the text "Notes": a plain block, an
    H3, then two duplicate H2s -- exercises level-aware matching plus
    document-order tie-breaking for both bare and marked specs."""
    return [
        _node(uid_of("tuid-plain"), "Notes"),
        _node(uid_of("tuid-h3"), "Notes", heading=3),
        _node(uid_of("tuid-h2a"), "Notes", heading=2, children=[_node(uid_of("h2a-child"), "first")]),
        _node(uid_of("tuid-h2b"), "Notes", heading=2, children=[_node(uid_of("h2b-child"), "second")]),
        _node(uid_of("papers"), "Papers", heading=2),
    ]


def test_select_section_marked_spec_matches_heading_level_and_text():
    from pkm.render import select_section
    [sec] = select_section(_section_blocks(), "## Notes")
    assert sec.uid == "tuid-h2a"


def test_select_section_marked_spec_selects_different_level_same_text():
    from pkm.render import select_section
    [sec] = select_section(_section_blocks(), "### Notes")
    assert sec.uid == "tuid-h3"


def test_select_section_bare_spec_is_heading_agnostic_and_picks_first_in_document_order():
    from pkm.render import select_section
    [sec] = select_section(_section_blocks(), "Notes")
    assert sec.uid == "tuid-plain"


def test_select_section_miss_lists_available_marked_headings_in_document_order():
    import pytest

    from pkm.render import RenderError, select_section
    with pytest.raises(RenderError) as exc_info:
        select_section(_section_blocks(), "# Notes")
    message = str(exc_info.value)
    headings = message[message.index("headings: ") + len("headings: "):
                       -1].split(", ")
    assert headings == ["### Notes", "## Notes", "## Notes", "## Papers"]
    assert "## Papers" in message


def _changed(since: int, until: int, *, total: int, created_at: int | None,
             updated_at: int | None, status: ChangeStatus) -> ChangedPayload:
    item = ChangedItem(uid=uid_of("tuid-b1"), text="hello", created_at=created_at,
                       updated_at=updated_at, status=status)
    return ChangedPayload(
        groups=[ChangedGroup(page_id=page_id_of(1),
                             page_title=canonical_title_of("AI"), items=[item])],
        total=total, since=since, until=until)


def _ms(dt) -> int:
    return int(dt.timestamp() * 1000)


def test_render_changed_single_day_uses_hhmm():
    from datetime import datetime
    since = _ms(datetime(2026, 9, 24, 0, 0, tzinfo=TZ))
    until = _ms(datetime(2026, 9, 25, 0, 0, tzinfo=TZ))
    when = _ms(datetime(2026, 9, 24, 9, 5, tzinfo=TZ))
    payload = _changed(since, until, total=1, created_at=when,
                       updated_at=when, status="new")
    out = render_changed(payload, TZ)
    assert out == (
        "## AI\n"
        "- [09:05] new: hello  ^tuid-b1\n"
        "\n"
        "(1 total)\n")


def test_render_changed_multi_day_window_includes_date():
    from datetime import datetime
    since = _ms(datetime(2026, 9, 20, 0, 0, tzinfo=TZ))
    until = _ms(datetime(2026, 9, 25, 0, 0, tzinfo=TZ))
    when = _ms(datetime(2026, 9, 24, 9, 5, tzinfo=TZ))
    payload = _changed(since, until, total=1, created_at=None,
                       updated_at=when, status="edited")
    out = render_changed(payload, TZ)
    assert "[2026-09-24 09:05] edited: hello  ^tuid-b1" in out


def test_render_changed_truncation_shows_showing_n_of_m():
    from datetime import datetime
    since = _ms(datetime(2026, 9, 24, 0, 0, tzinfo=TZ))
    until = _ms(datetime(2026, 9, 25, 0, 0, tzinfo=TZ))
    when = _ms(datetime(2026, 9, 24, 9, 5, tzinfo=TZ))
    payload = _changed(since, until, total=5, created_at=when,
                       updated_at=when, status="new")
    out = render_changed(payload, TZ)
    assert "(showing 1 of 5 total)" in out


def test_render_ops_ack_clean_and_skipped():
    from pkm.contracts.responses import OpsAck, SkippedOp
    from pkm.render import render_ops_ack
    assert render_ops_ack(OpsAck(ok=True, ts=1, applied=3)) == "applied 3 ops"
    gone = SkippedOp(index=0, op="move", uid=uid_of("uid_x1"), reason="parent_not_found",
                     note_page=canonical_title_of("September 28th, 2026"))
    assert render_ops_ack(OpsAck(ok=True, ts=1, applied=1, skipped=[gone])) == (
        "warning: skipped 1 of 1 ops; nothing else was applied\n"
        "  move ^uid_x1: parent block not found; noted on"
        " [[September 28th, 2026]]\n"
        "the batch is committed: fix the skipped ops on their own, do not re-run it")
    assert render_ops_ack(OpsAck(ok=True, ts=1, applied=4, skipped=[gone])
                          ).startswith(
        "warning: skipped 1 of 4 ops; the other 3 were applied\n")


def test_render_ops_ack_names_a_cycle_skip():
    # A move nesting a block under its own descendant is skipped
    from pkm.contracts.responses import OpsAck, SkippedOp
    from pkm.render import render_ops_ack
    loop = SkippedOp(index=1, op="move", uid=uid_of("uid_b2"), reason="cycle",
                     note_page=canonical_title_of("September 28th, 2026"))
    assert render_ops_ack(OpsAck(ok=True, ts=1, applied=2, skipped=[loop])
                          ).splitlines()[1] == (
        "  move ^uid_b2: target is the block itself or one of its"
        " descendants; noted on [[September 28th, 2026]]")


def _page(blocks, refs=None) -> PagePayload:
    return PagePayload(page=_meta(canonical_title_of("T")), blocks=blocks,
                       backlinks=NO_BACKLINKS, block_ref_texts=refs or {},
                       block_ref_counts={})


def _three_levels():
    leaf = _node(uid_of("tuid-leaf"), "L" * 5000)
    mid = _node(uid_of("tuid-mid"), "middle", [leaf])
    top = _node(uid_of("tuid-top"), "top", [mid])
    return _page([top]), top, mid


def test_bounded_page_that_fits_is_the_full_render():
    full = render_page(PAGE, include_uids=True)
    assert render_page_bounded(PAGE, len(full)) == full


def test_bounded_page_over_budget_outlines_to_the_deepest_fitting_level():
    page, _top, _mid = _three_levels()
    full = render_page(page, include_uids=True)
    depth3 = render_page_bounded(page, len(full) - 1)
    assert "Shown 3 levels deep" in depth3
    out = render_page_bounded(page, len(depth3) - 100)
    assert out.startswith("# T\n\n(Outline only: the full page is ")
    assert "Shown 2 levels deep" in out
    assert "^tuid-top" in out and "^tuid-mid" in out
    shallow = render_page_bounded(page, len(out) - 1)
    assert "Shown 1 level deep;" in shallow
    assert "^tuid-leaf" not in out
    size = len(full[full.index("  - middle"):])
    assert f"({size:,} chars)" in out


def test_outline_clips_long_and_multiline_text_and_keeps_heading():
    uid = uid_of("tuid-big")
    big = _node(uid, "A" * 300 + "\nsecond", heading=2)
    page = _page([big, _node(uid_of("tuid-o"), "x" * 2000)])
    out = render_page_bounded(page, 800)
    line = next(ln for ln in out.splitlines() if "^tuid-big" in ln)
    assert line.startswith("- ## " + "A" * 200 + " \u2026[clipped]  ^tuid-big"
                           "  (")
    assert line.endswith(" chars)")
    assert "second" not in out


def test_outline_measures_after_resolve_refs():
    target = uid_of("tuid-tgt")
    refs = {target: BlockRefText(text="R" * 3000, page_title=canonical_title_of("P"))}
    kids = [_node(uid_of("tuid-k"), f"(({target}))")]
    page = _page([_node(uid_of("tuid-p"), "parent " * 200, kids)], refs)
    plain = len(render_page(page, include_uids=True))
    assert render_page_bounded(page, plain) == render_page(
        page, include_uids=True)
    out = render_page_bounded(page, plain, True)
    assert "Outline only" in out
    assert len(out) <= plain
    assert f'- "{"R" * 100}' in out


def test_outline_refuses_when_top_level_alone_is_over_budget():
    page = _page([_node(uid_of(f"tuid-n{i}"), "short") for i in range(50)])
    with pytest.raises(RenderError, match="use search"):
        render_page_bounded(page, 500)


def test_bounded_block_refuses_a_leaf_too_big_by_itself():
    payload = BlockPayload(page=PAGE.page,
                           block=_node(uid_of("tuid-u3"), "x" * 1000),
                           breadcrumbs=[], block_ref_texts={})
    with pytest.raises(RenderError, match="alone is .* cannot be split"):
        render_block_bounded(payload, 300)


def test_bounded_block_refuses_own_text_over_budget_even_with_children():
    kid = _node(uid_of("tuid-k1"), "small")
    payload = BlockPayload(page=PAGE.page,
                           block=_node(uid_of("tuid-u3"), "x" * 1000, [kid]),
                           breadcrumbs=[], block_ref_texts={})
    with pytest.raises(RenderError, match="alone is .* cannot be split"):
        render_block_bounded(payload, 600)


def test_bounded_block_shows_its_own_long_text_in_full():
    own = "R" * 3000 + "\nsecond line"
    kids = [_node(uid_of(f"tuid-c{i}"), "c" * 3000) for i in range(5)]
    payload = BlockPayload(page=PAGE.page,
                           block=_node(uid_of("tuid-u3"), own, kids),
                           breadcrumbs=[], block_ref_texts={})
    out = render_block_bounded(payload, 6000)
    assert "(Outline only:" in out
    assert f"\n- {own}  ^tuid-u3\n" in out
    assert all(f"^tuid-c{i}" in out for i in range(5))
    assert len(out) <= 6000


def test_bounded_block_outlines_with_breadcrumbs():
    kids = [_node(uid_of(f"tuid-c{i}"), "c" * 300) for i in range(10)]
    payload = BlockPayload(page=PAGE.page,
                           block=_node(uid_of("tuid-u3"), "root", kids),
                           breadcrumbs=["Papers"], block_ref_texts={})
    out = render_block_bounded(payload, 3000)
    assert out.startswith("(in: Machine Learning > Papers)\n\n"
                          "(Outline only: the full block is ")


HINT = "Narrow it with page=."


def _big_groups(pages: int, per_page: int, size: int = 300) -> GroupsPayload:
    groups = []
    n = 0
    for p in range(pages):
        items = []
        for _ in range(per_page):
            n += 1
            items.append(GroupItem(uid=uid_of(f"tuid-g{n:02d}"),
                                   text=f"{n:02d}" + "a" * (size - 2)))
        groups.append(BlockGroup(page_id=page_id_of(p + 1),
                                 page_title=canonical_title_of(f"P{p + 1}"),
                                 items=items))
    return GroupsPayload(groups=groups, total=pages * per_page)


def test_bounded_groups_that_fit_are_unchanged():
    p = GroupsPayload(groups=[_group("tuid-t1", "{{TODO}} x")], total=1)
    full = render_groups(p)
    assert render_groups_bounded(p, len(full), HINT) == full
    empty = GroupsPayload(groups=[], total=0)
    assert render_groups_bounded(empty, 100, HINT) == render_groups(empty)


def test_bounded_groups_cut_whole_items_in_order_with_note():
    p = _big_groups(3, 4)
    budget = 1450
    out = render_groups_bounded(p, budget, HINT)
    assert "showing 5 of 12 blocks from 2 of 3 pages" in out
    assert HINT in out
    assert len(out) <= budget
    assert out.count("## P1") == 1
    positions = [out.index(f"^tuid-g{i:02d}") for i in range(1, 6)]
    assert positions == sorted(positions)
    assert "^tuid-g06" not in out


def test_partial_list_clips_multiline_text():
    p = GroupsPayload(groups=[BlockGroup(
        page_id=page_id_of(1), page_title=canonical_title_of("AI"),
        items=[GroupItem(uid=uid_of("tuid-m1"),
                         text="x" * 500 + "\nsecond")])], total=2)
    out = render_groups_bounded(p, 500, HINT)
    assert f"- {'x' * 200} \u2026[clipped]  ^tuid-m1" in out
    assert "second" not in out


def test_bounded_changed_uses_payload_total():
    from datetime import datetime
    when = _ms(datetime(2026, 9, 24, 9, 5, tzinfo=TZ))
    items = [ChangedItem(uid=uid_of(f"tuid-c{i:02d}"), text="c" * 300,
                         created_at=when, updated_at=when, status="new")
             for i in range(20)]
    p = ChangedPayload(
        groups=[ChangedGroup(page_id=page_id_of(1),
                             page_title=canonical_title_of("AI"),
                             items=items)],
        total=900, since=_ms(datetime(2026, 9, 24, 0, 0, tzinfo=TZ)),
        until=_ms(datetime(2026, 9, 25, 0, 0, tzinfo=TZ)))
    out = render_changed_bounded(p, TZ, 1500, HINT)
    assert len(out) <= 1500
    assert "of 900 blocks" in out
    assert "- [09:05] new: " + "c" * 200 + " \u2026[clipped]  ^tuid-c00" in out


def test_bounded_backlinks_note_and_uids():
    title = raw_title_of('Say "hi" (now)')
    items = [BacklinkItem(uid=uid_of(f"tuid-k{i:02d}"), text="b" * 300,
                          breadcrumbs=[]) for i in range(10)]
    bl = Backlinks(groups=[BacklinkGroup(
        page_id=page_id_of(3), page_title=canonical_title_of("Src"),
        items=items)], total_pages=1, offset=0, limit=100)
    out = render_backlinks_bounded(title, bl, 1500)
    lines = out.splitlines()
    assert lines[0] == '# Backlinks: Say "hi" (now) (1 pages)'
    assert "(Partial list:" in "\n".join(lines[1:3])
    assert 'Narrow it with query, e.g. {and: [[Say "hi" (now)]]' \
        " [[Other]]}." in out
    assert len(out) <= 1500
    item_lines = [ln for ln in lines if ln.startswith("- ")]
    assert item_lines and all("  ^tuid-k" in ln for ln in item_lines)


def test_bounded_list_refuses_when_first_item_cannot_fit():
    p = _big_groups(1, 2)
    with pytest.raises(RenderError, match=r"Narrow it with page=\.$"):
        render_groups_bounded(p, 50, HINT)
    bl = Backlinks(groups=[BacklinkGroup(
        page_id=page_id_of(3), page_title=canonical_title_of("Src"),
        items=[BacklinkItem(uid=uid_of("tuid-k1"), text="b" * 300,
                            breadcrumbs=[])])], total_pages=1, offset=0,
        limit=100)
    with pytest.raises(RenderError, match=r"Narrow it with query"):
        render_backlinks_bounded(raw_title_of("T"), bl, 60)


def test_bounded_list_with_no_items_over_budget_raises():
    empty = GroupsPayload(groups=[BlockGroup(
        page_id=page_id_of(1), page_title=canonical_title_of("T" * 300),
        items=[])], total=0)
    with pytest.raises(RenderError, match=r"Narrow it with page=\.$"):
        render_groups_bounded(empty, 50, HINT)


def test_partial_list_note_says_how_to_read_a_clipped_line():
    out = render_groups_bounded(_big_groups(3, 4), 1450, HINT)
    assert (f"{HINT} A \u2026[clipped] line's full text is get_block(uid).)"
            in out)


def test_bounded_changed_page_total_is_a_floor_when_route_limit_hit():
    from datetime import datetime
    when = _ms(datetime(2026, 9, 24, 9, 5, tzinfo=TZ))
    groups = [ChangedGroup(
        page_id=page_id_of(n), page_title=canonical_title_of(f"P{n}"),
        items=[ChangedItem(uid=uid_of(f"tuid-d{n}{i}"), text="c" * 300,
                           created_at=when, updated_at=when, status="new")
               for i in range(3)]) for n in range(1, 4)]
    p = ChangedPayload(
        groups=groups, total=900,
        since=_ms(datetime(2026, 9, 24, 0, 0, tzinfo=TZ)),
        until=_ms(datetime(2026, 9, 25, 0, 0, tzinfo=TZ)))
    out = render_changed_bounded(p, TZ, 1500, HINT)
    assert re.search(r"of 900 blocks from \d+ of 3\+ pages", out)


def _sized_groups(sizes: list[int]) -> GroupsPayload:
    items = [GroupItem(uid=uid_of(f"tuid-s{i:02d}"), text="s" * n)
             for i, n in enumerate(sizes)]
    return GroupsPayload(groups=[BlockGroup(
        page_id=page_id_of(1), page_title=canonical_title_of("AI"),
        items=items)], total=len(sizes))


def test_bounded_list_stops_at_first_item_that_does_not_fit():
    p = _sized_groups([50, 300, 10])
    full = len(render_groups(p))
    gap = 0
    for budget in range(full - 1, 0, -1):
        try:
            out = render_groups_bounded(p, budget, HINT)
        except RenderError:
            break
        if "^tuid-s00" in out and "^tuid-s01" not in out:
            gap += 1
            assert "^tuid-s02" not in out
    assert gap > 20


def test_bounded_list_budget_is_tight_across_digit_growth():
    p = _sized_groups([40] * 30)
    full = len(render_groups(p))
    prev_len = None
    prev_shown = 0
    grew = 0
    for budget in range(full - 1, 0, -1):
        try:
            out = render_groups_bounded(p, budget, HINT)
        except RenderError:
            break
        assert len(out) <= budget
        shown = out.count("  ^tuid-s")
        if prev_len is not None and shown < prev_shown:
            # the larger budget just added an item, so it was exactly full
            assert prev_len == budget + 1
            grew += 1
        prev_len, prev_shown = len(out), shown
    assert grew >= 10


def test_bounded_changed_multi_day_window_keeps_date():
    from datetime import datetime
    when = _ms(datetime(2026, 9, 24, 9, 5, tzinfo=TZ))
    items = [ChangedItem(uid=uid_of(f"tuid-c{i:02d}"), text="c" * 300,
                         created_at=when, updated_at=when, status="edited")
             for i in range(5)]
    p = ChangedPayload(
        groups=[ChangedGroup(page_id=page_id_of(1),
                             page_title=canonical_title_of("AI"),
                             items=items)],
        total=5, since=_ms(datetime(2026, 9, 20, 0, 0, tzinfo=TZ)),
        until=_ms(datetime(2026, 9, 25, 0, 0, tzinfo=TZ)))
    out = render_changed_bounded(p, TZ, 900, HINT)
    assert "- [2026-09-24 09:05] edited: " in out


def test_bounded_changed_that_fits_is_unchanged():
    from datetime import datetime
    when = _ms(datetime(2026, 9, 24, 9, 5, tzinfo=TZ))
    p = _changed(_ms(datetime(2026, 9, 24, 0, 0, tzinfo=TZ)),
                 _ms(datetime(2026, 9, 25, 0, 0, tzinfo=TZ)), total=1,
                 created_at=when, updated_at=when, status="new")
    full = render_changed(p, TZ)
    assert render_changed_bounded(p, TZ, len(full), HINT) == full


def test_bounded_backlinks_that_fit_are_unchanged():
    bl = Backlinks(groups=[BacklinkGroup(
        page_id=page_id_of(3), page_title=canonical_title_of("Src"),
        items=[BacklinkItem(uid=uid_of("tuid-k1"), text="hi",
                            breadcrumbs=[])])], total_pages=1, offset=0,
        limit=100)
    title = raw_title_of("T")
    full = render_backlinks(title, bl)
    assert render_backlinks_bounded(title, bl, len(full)) == full


def test_bounded_query_empty_result_keeps_ref_counts():
    p = QueryPayload(groups=[], total=0,
                     ref_counts={canonical_title_of("A"): 3})
    full = render_groups(p)
    assert "per-ref block counts" in full
    assert render_groups_bounded(p, len(full), HINT) == full


def test_render_rename_names_both_branches():
    renamed = RenamePageResponse(result="renamed",
                                 title=canonical_title_of("New"))
    merged = RenamePageResponse(result="merged",
                                title=canonical_title_of("Into"))
    assert render_rename(raw_title_of("Old"), renamed) == 'renamed "Old" -> "New"'
    assert render_rename(raw_title_of("Old"), merged) == 'merged "Old" into "Into"'


def test_raw_page_is_defined_once():
    from pathlib import Path
    src = Path(__file__).resolve().parents[1] / "src"
    pattern = re.compile(r"def _raw_page\b|def raw_page\b")
    hits = [line for p in src.rglob("*.py")
            for line in p.read_text(encoding="utf-8").splitlines()
            if pattern.search(line)]
    assert len(hits) == 1, hits


def test_count_label_picks_singular_only_at_one():
    from pkm.render import count_label

    assert count_label(1, "block") == "1 block"
    assert count_label(0, "block") == "0 blocks"
    assert count_label(2, "sidebar entry", "sidebar entries") == (
        "2 sidebar entries")
    assert count_label(1, "stored title is", "stored titles are") == (
        "1 stored title is")


def _clusters(lines: int = 1, bulk: int = 0) -> WorkClustersPayload:
    def page(n: int, name: str) -> CurrentWorkPage:
        return CurrentWorkPage(id=page_id_of(n), title=canonical_title_of(name),
                               updated_at=n)
    return WorkClustersPayload(
        days=14, bulk_pages=bulk, rest=[page(3, "Tent")],
        clusters=[WorkCluster(
            title=canonical_title_of("Kiln"),
            pages=[page(1, "Glue"), page(2, "Kiln")],
            lines=[WorkLine(uid=uid_of(f"cluline{n}"), text="lit it\nat last",
                            page_title=canonical_title_of("July 8th, 2025"))
                   for n in range(lines)])])


def test_render_clusters():
    assert render_clusters(_clusters(bulk=21)) == (
        "## Kiln\n- [[Glue]]\n- [[Kiln]]\n"
        "- [[July 8th, 2025]]: lit it\nat last  ^cluline0\n\n"
        "## Not in a cluster\n- [[Tent]]\n\n"
        "(last 14 days: 1 cluster, 2 pages; 1 page in no cluster; left out:"
        " 21 pages changed only in a bulk edit)\n")


def test_render_clusters_bounded_keeps_whole_rows_and_the_counts():
    payload = _clusters(lines=40, bulk=21)
    full = render_clusters(payload)
    assert render_clusters_bounded(payload, len(full), "Hint.") == full
    for limit in range(450, len(full), 37):
        out = render_clusters_bounded(payload, limit, "Hint.")
        assert len(out) <= limit
        note, _, rows = out.partition("\n\n")
        shown = [r for r in rows.splitlines() if r.startswith("- ")]
        assert f"showing {len(shown)} of 43 rows" in note
        assert "Hint." in note and "21 pages changed only" in note
        assert all(r in full or "[clipped]" in r for r in shown)
    empty = WorkClustersPayload(days=14, clusters=[], rest=[], bulk_pages=0)
    for unfit in (payload, empty):
        with pytest.raises(RenderError, match="not even its first row"):
            render_clusters_bounded(unfit, 40, "Hint.")
