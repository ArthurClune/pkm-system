import json
import time
from pathlib import Path

import pytest

from pkm import refs
from pkm.refs import (
    AttributeSpan,
    Ref,
    TagSpan,
    attribute_title_span,
    bracket_spans,
    canonicalize_title,
    extract,
    is_bare_tag_title,
    iter_bracket_spans,
    normalize_title,
    strip_code,
    tag_spans,
    title_syntax_reason,
)
from pkm.test_data.ids import normalized_title_of, raw_title_of

FIXTURE = Path(__file__).parents[2] / "shared" / "fixtures" / "ref_grammar.json"
CASES = json.loads(FIXTURE.read_text())["cases"]
TITLE_SYNTAX_FIXTURE = (
    Path(__file__).parents[2] / "shared" / "fixtures" / "title_syntax.json"
)
TITLE_SYNTAX_CASES = json.loads(TITLE_SYNTAX_FIXTURE.read_text())["cases"]


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_grammar_fixture(case):
    parsed = extract(case["text"])
    assert [{"title": r.title, "kind": r.kind} for r in parsed.refs] == case["refs"]
    assert list(parsed.block_refs) == case["block_refs"]
    assert parsed.embeds == case["embeds"]


def test_the_hashtag_pattern_is_built_from_the_bare_tag_name_class():
    # rename._tag_form() asks is_bare_tag_title() whether a new title would
    # read back as "#title". That answer is only trustworthy while the two
    # patterns share one name class -- they used to be hand-copies of each
    # other, one in each module.
    assert refs._HASHTAG.pattern == rf"(?:^|(?<=[\s(]))#({refs._BARE_TAG.pattern})"


@pytest.mark.parametrize(
    "title_text, bare",
    [("Tag", True), ("a/b.c-d", True), ("Two Words", False), ("", False)],
)
def test_is_bare_tag_title_answers_for_the_whole_title(title_text, bare):
    assert is_bare_tag_title(title_text) is bare


def test_bracket_spans_locate_runs_and_nest_them():
    text = "x #[[A [[B]]]] y"
    spans = bracket_spans(text, text)
    assert len(spans) == 1
    outer = spans[0]
    assert (outer.start, outer.end) == (3, 14)
    assert text[outer.inner_start:outer.inner_end] == "A [[B]]"
    assert outer.is_tag is True
    inner = outer.children[0]
    assert text[inner.start:inner.end] == "[[B]]"
    # Only a top-level run carries the tag spelling; "#" inside a title is
    # title text, which is why extract() reads "#A" in "[[#A]]" as part of
    # the title rather than as a tag.
    assert inner.is_tag is False
    assert inner.children == ()
    assert [text[s.inner_start:s.inner_end]
            for s in iter_bracket_spans(spans)] == ["A [[B]]", "B"]


@pytest.mark.parametrize(
    "text, titles",
    [
        ("[[A and [[B]]", ["B"]),          # unbalanced open, scan resumes
        ("[[[C]]", ["[C"]),                # the stray bracket is title text
        ("[[D]]]]", ["D"]),
        ("]]E[[", []),
        ("[[[[F]]]]", ["[[F]]", "F"]),
    ],
)
def test_bracket_spans_pin_the_unbalanced_cases(text, titles):
    assert [text[s.inner_start:s.inner_end]
            for s in iter_bracket_spans(bracket_spans(text, text))] == titles


def test_an_unclosed_opener_overlapping_another_pairs_the_aligned_run():
    assert [(r.title, r.kind) for r in extract("[[[[Link]]]").refs] == [
        ("Link", "link")
    ]


def test_extract_survives_long_unclosed_and_deeply_nested_runs():
    start = time.perf_counter()
    assert extract("[[" * 20000).refs == ()
    deep = "[[" * 10000 + "x" + "]]" * 10000
    spans = bracket_spans(deep, deep)
    assert len(list(iter_bracket_spans(spans))) == 10000
    assert time.perf_counter() - start < 1.0
    # Reporting 10000 nested titles is quadratic in output size by nature
    # (each outer title contains all the inner ones), so only the pairing is
    # timed; extract just has to get through without a RecursionError.
    refs_ = extract(deep).refs
    assert len(refs_) == 10000
    assert refs_[-1].title == "x"


def test_tag_spans_window_keeps_the_lookbehind_outside_it():
    # rename scans the inside of an unreplaced bracket run this way: the
    # window starts past "[[", and "#Old" is still a tag because the space
    # before it is read even though it sits outside the window.
    text = "[[A #Old]]"
    assert tag_spans(text, 2, len(text) - 2) == (TagSpan(4, 8, raw_title_of("Old")),)
    # The same window one character later cannot see a boundary at all.
    assert tag_spans(text, 5, len(text) - 2) == ()


def test_tag_spans_over_the_whole_text_by_default():
    assert tag_spans("a #one and (#two)") == (
        TagSpan(2, 6, raw_title_of("one")),
        # The "(" is a lookbehind, so the span starts at the "#".
        TagSpan(12, 16, raw_title_of("two")),
    )


def test_ref_ordering_and_types():
    parsed = extract("Tags:: [[B]] #c")
    assert parsed.refs == (
        Ref(normalized_title_of("Tags"), "attribute"),
        Ref(normalized_title_of("B"), "link"),
        Ref(normalized_title_of("c"), "tag"),
    )


# A block whose entire text is one large fenced code block gets blanked
# by strip_code() into one long run of whitespace (fences keep their
# length so asset/ref offsets elsewhere stay stable). The attribute regex
# must stay linear here: a form like `^\s*([^\[\]{}:\n]+?)::` is a trap,
# since `\s` is a near-subset of the negated class, so a long whitespace
# run with no "::" anywhere forces the engine to retry the lazy inner
# group at every one of the `\s*` prefix's O(n) possible split points --
# an O(n^2) blowup that turns a large pasted-code block into a
# multi-minute regex match, which stalls any route that calls extract()
# per block (e.g. GET /api/export.zip via collect_block_ref_uids).
def test_extract_is_linear_on_a_large_all_whitespace_run():
    huge_code_block = "```\n" + ("x" * 200_000) + "\n```"
    t0 = time.monotonic()
    parsed = extract(huge_code_block)
    elapsed = time.monotonic() - t0
    assert elapsed < 2.0, f"extract() took {elapsed:.2f}s -- expected sub-second, linear time"
    assert parsed.refs == ()
    assert parsed.block_refs == ()


def test_strip_code_blanks_code_without_moving_what_follows():
    # Length preservation is what lets a caller locate spans on the stripped
    # copy and slice the original at those offsets.
    text = "`[[A]]` and ```\n[[B]]\n``` and [[C]]"
    stripped = strip_code(text)
    assert len(stripped) == len(text)
    assert stripped.index("[[C]]") == text.index("[[C]]")
    assert "[[A]]" not in stripped
    assert "[[B]]" not in stripped


def test_attribute_title_span_starts_at_the_title_not_at_the_indent():
    text = "  Tags:: [[B]]"
    assert attribute_title_span(text, text) == AttributeSpan(
        start=2, end=8, raw_title=raw_title_of("Tags"), title=normalized_title_of("Tags")
    )


def test_attribute_title_span_pairs_the_written_title_with_the_normalized_one():
    span = attribute_title_span(text := "Bad\tTitle:: v", text)
    assert span is not None
    assert (span.raw_title, span.title) == ("Bad\tTitle", "Bad Title")
    # The name group ends at the colons, so padding inside it is trimmed but
    # still inside the span -- a rewrite replaces "Bad\tTitle ::" entire.
    padded = attribute_title_span(text := "Name :: v", text)
    assert padded is not None
    assert (padded.raw_title, padded.start, padded.end) == ("Name", 0, 7)


@pytest.mark.parametrize(
    "text",
    ["", "   ", "no attribute here", "[[A]]:: v", "  ::", "x\nName:: v",
     "> Name:: v", "  > Name:: v", ">Name:: v"],
)
def test_attribute_title_span_absent(text):
    assert attribute_title_span(text, text) is None


@pytest.mark.parametrize(
    "text", ["\xa0Name:: v", "  \tName:: v", "\x0bName:: v", "A:: v"]
)
def test_attribute_title_span_never_reports_a_blank_title(text):
    # Callers rely on this: the scan starts past every leading whitespace
    # char, so the name it captures cannot normalize away to nothing.
    span = attribute_title_span(text, text)
    assert span is not None
    assert span.title


def test_attribute_title_span_pins_a_zero_width_space_title():
    # U+200B is not whitespace to str.lstrip(), unlike the whitespace cases
    # above -- so the leading-whitespace scan does not skip past it, and the
    # captured (and normalized) title is the zero-width space itself, not
    # blank.
    span = attribute_title_span(text := "​:: v", text)
    assert span is not None
    assert span.title == "​"


def test_extract_attribute_still_recognised_after_leading_whitespace():
    # The fix strips leading whitespace itself before matching the
    # attribute body, rather than folding it into the backtracking regex --
    # must still recognise an indented attribute line.
    parsed = extract("   Tags:: [[B]]")
    assert parsed.refs[0] == Ref(normalized_title_of("Tags"), "attribute")


# A [[link]] spanning a newline must not mint a page whose title holds
# that newline: it would be a second page beside the one-line title, and no
# page route or ref could tell them apart. Titles are normalized where they
# are born instead.
def test_normalize_title_collapses_control_whitespace():
    assert normalize_title("Levels of AGI:\nthe Path") == "Levels of AGI: the Path"
    assert normalize_title("a\tb") == "a b"
    assert normalize_title("a\r\nb") == "a b"
    assert normalize_title("and   \n\t  Opportunities") == "and Opportunities"
    assert normalize_title("\n Spaced \n") == "Spaced"


def test_normalize_title_leaves_a_title_with_nothing_to_fold_byte_for_byte():
    # A title with no whitespace run to fold comes back unchanged, single-
    # space edge padding included: with the plain-space flag off, " Padded "
    # is still its own page. A run of plain spaces now folds like any other.
    for title in (" Padded ", "Machine Learning", "A/B", "", "\x1cA\x1c"):
        assert normalize_title(title) == title
    assert normalize_title("Two  Spaces") == "Two Spaces"
    assert normalize_title("  Padded  ") == "Padded"


def test_normalize_title_is_idempotent():
    once = normalize_title("Challenges and\nOpportunities")
    assert normalize_title(once) == once


def test_canonicalize_title_folds_listed_whitespace_and_strips_edge_space_only_when_active():
    assert canonicalize_title("A\t B", plain_space=False) == "A B"
    assert canonicalize_title(" A ", plain_space=False) == " A "
    assert canonicalize_title(" A ", plain_space=True) == "A"
    # NBSP is title whitespace: it folds, so its edges go under either flag.
    assert canonicalize_title("\u00a0A\u00a0", plain_space=False) == "A"
    assert canonicalize_title("\u00a0A\u00a0", plain_space=True) == "A"
    assert canonicalize_title("  ", plain_space=True) == ""


@pytest.mark.parametrize(
    "case", TITLE_SYNTAX_CASES, ids=[c["name"] for c in TITLE_SYNTAX_CASES]
)
def test_title_syntax_fixture(case):
    assert title_syntax_reason(case["title"]) == case["reason"]


def test_a_lone_backtick_pairs_with_a_later_fence_run_left_to_right():
    # The shrunk generated case: the first backtick of the ``` run closes the
    # inline span, so no closed fence hides the link and tag after it.
    text = "[[[[[[`[[ ]]```\n[[X]] #t\n```"
    assert [(r.title, r.kind) for r in extract(text).refs] == [
        ("X", "link"), ("t", "tag")]


def test_strip_code_keeps_offsets_for_left_to_right_code():
    text = "`a```\n[[X]]\n```"
    clean = refs.strip_code(text)
    assert len(clean) == len(text)
    assert clean[text.index("[[") :].startswith("[[X]]")
    assert clean[:3].strip() == ""


@pytest.mark.parametrize("unit", [
    "`", "``` ", "[[`", "`a```", "```a\n", "```\n", "``` ```a", "```a```a",
    "`a", "#[[", "((", " ", "\n", "Key:: ",
])
def test_extract_stays_fast_on_long_generated_inputs(unit):
    """Generous bound (a quadratic scan of this size takes minutes): catches
    a regex that backtracks, not a slow machine."""
    text = unit * (200_000 // len(unit))
    started = time.perf_counter()
    extract(text)
    assert time.perf_counter() - started < 5.0


def test_bare_tag_title_follows_the_shared_table():
    assert is_bare_tag_title("caf\u00e9")
    assert not is_bare_tag_title("a\ua7cb")
