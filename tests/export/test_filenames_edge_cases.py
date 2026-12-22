"""Adversarial tests for filename building and sanitization."""

import math
from datetime import UTC, datetime, timedelta, timezone

import pytest

from autoclipper.export.filenames import (
    WINDOWS_RESERVED_NAMES,
    build_archive_filename,
    build_clip_filename,
    build_highlights_filename,
    deduplicate_filename,
    format_offset_hms,
    format_vod_date,
    sanitize_filename,
    sanitize_filename_component,
)

UTC_NOON = datetime(2026, 10, 12, 12, 0, tzinfo=UTC)


@pytest.mark.parametrize(
    "raw",
    [
        "CON",
        "con",
        "NUL",
        "nul.",
        "nul...",
        "NUL ",
        "  NUL  ",
        "PRN",
        "AUX",
        "COM1",
        "com9",
        "LPT1",
        "lpt9",
        "COM\u00b9",  # superscript one normalizes to COM1
        "COM\u00b2",
        "COM\u00b3",
        "\uff23\uff2f\uff2e",  # fullwidth CON
        "\uff2e\uff35\uff2c",  # fullwidth NUL
        "CON\x00",
    ],
)
def test_windows_device_names_survive_normalization_and_trailing_junk(raw: str) -> None:
    result = sanitize_filename_component(raw)

    base = result.split(".", 1)[0].casefold()
    assert base not in WINDOWS_RESERVED_NAMES
    assert result
    assert not result.startswith(".")


def test_reserved_channel_and_fallback_id_are_guarded_in_download_names() -> None:
    clip = build_clip_filename(
        channel="CON",
        created_at=UTC_NOON,
        title="NUL",
        rank=1,
        start_s=1.0,
        fallback_id="COM1",
    )
    highlights = build_highlights_filename(channel=None, created_at=None, fallback_id="NUL")
    archive = build_archive_filename(
        channel="LPT9", created_at=UTC_NOON, fallback_id="NUL", kind="clips"
    )

    assert clip == "_CON_2026-10-12__NUL_00-00-01.mp4"
    assert highlights == "_NUL_unknown-date_highlights.mp4"
    assert archive == "_LPT9_2026-10-12_clips.zip"


def test_path_separators_and_illegal_characters_in_titles_never_reach_the_name() -> None:
    title = '../../etc/passwd\\..\\..\\CON:<>|"?*'
    result = build_clip_filename(
        channel="../../evil\\channel",
        created_at=UTC_NOON,
        title=title,
        rank=1,
        start_s=0.0,
        fallback_id="../../9000000001",
    )

    assert "/" not in result
    assert "\\" not in result
    assert ":" not in result
    assert result.startswith("evil-channel_")
    assert result.endswith(".mp4")
    assert len(result.encode("utf-8")) <= 200


def test_emoji_and_symbol_only_titles_fall_back_and_mixed_titles_keep_words() -> None:
    assert sanitize_filename_component("\U0001f525\U0001f3ae\u2728", fallback="rank-4") == "rank-4"
    assert sanitize_filename_component("\U0001f3ae clutch \U0001f525 moment") == "clutch-moment"
    assert sanitize_filename_component("emoji\U0001f525in\U0001f525between") == "emoji-in-between"

    name = build_clip_filename(
        channel="streamer\U0001f525",
        created_at=UTC_NOON,
        title="\U0001f525\U0001f525\U0001f525",
        rank=7,
        start_s=3.0,
        fallback_id="vid-1",
    )
    assert name == "streamer_2026-10-12_rank-7_00-00-03.mp4"


def test_very_long_non_ascii_titles_and_channels_stay_within_utf8_budget() -> None:
    name = build_clip_filename(
        channel="\u65e5\u672c\u8a9e\u30c1\u30e3\u30f3\u30cd\u30eb" * 20,
        created_at=UTC_NOON,
        title="\u4fe1\u53f7\u6ee1\u589e\u7684\u6700\u7cbe\u5f69\u77ac\u95f4" * 30,
        rank=1,
        start_s=3661.0,
        fallback_id="9000000001",
    )

    raw = name.encode("utf-8")
    assert len(raw) <= 200
    assert raw.decode("utf-8") == name
    assert name.endswith("_01-01-01.mp4")
    assert "\ufffd" not in name


def test_combining_marks_after_separators_or_at_start_are_dropped() -> None:
    assert sanitize_filename_component("\u0301abc") == "abc"
    assert sanitize_filename_component("x-\u0301y") == "x-y"
    assert sanitize_filename_component("a \u0301b") == "a-b"
    assert sanitize_filename_component("e\u0301") == "\u00e9"
    assert sanitize_filename_component("xe\u200b\u0301y") == "x\u00e9y"


def test_format_dates_treats_naive_as_utc_and_converts_aware_values() -> None:
    naive = datetime(2026, 10, 13, 23, 59, 59)  # noqa: DTZ001 - deliberately naive
    assert format_vod_date(naive) == "2026-10-13"

    # 2026-10-13 01:00 at UTC+2 is still 2026-10-12 in UTC.
    plus_two = datetime(2026, 10, 13, 1, 0, tzinfo=timezone(timedelta(hours=2)))
    assert format_vod_date(plus_two) == "2026-10-12"


@pytest.mark.parametrize(
    ("seconds", "expected"),
    [
        (0.999999, "00-00-00"),
        (3599.99, "00-59-59"),
        (3600.0, "01-00-00"),
        (86399.9, "23-59-59"),
        (360000.0, "100-00-00"),
        (-0.001, "00-00-00"),
        (math.inf, "00-00-00"),
        (-math.inf, "00-00-00"),
        (math.nan, "00-00-00"),
    ],
)
def test_format_offset_rounds_down_and_handles_extremes(seconds: float, expected: str) -> None:
    assert format_offset_hms(seconds) == expected


def test_tight_clip_name_budget_truncates_the_whole_stem_safely() -> None:
    # The fixed pieces (channel, unknown date and time) leave less than four bytes for the title,
    # which takes the tight whole-stem truncation path.
    name = build_clip_filename(
        channel="C",
        created_at=None,
        title="A very long moment title",
        rank=1,
        start_s=0.0,
        fallback_id="123",
        max_bytes=27,
    )

    assert len(name.encode("utf-8")) <= 27
    assert name.endswith(".mp4")
    assert name.startswith("C_")


@pytest.mark.parametrize(
    ("channel", "max_bytes"),
    [
        ("\u3042\u3044\u3046", 5),  # a 3-byte first character cannot fit a 1-byte stem
        ("\u3042\u3044\u3046", 6),
        ("\u00e9\u00e9\u00e9", 5),
        ("\u20ac\u20ac\u20ac", 5),
    ],
)
def test_tight_clip_budget_stays_within_bytes_for_multi_byte_channels(
    channel: str, max_bytes: int
) -> None:
    name = build_clip_filename(
        channel=channel,
        created_at=None,
        title="A title",
        rank=1,
        start_s=0.0,
        fallback_id="123",
        max_bytes=max_bytes,
    )

    assert len(name.encode("utf-8")) <= max_bytes
    assert name.endswith(".mp4")


def test_component_fallbacks_and_tiny_but_valid_budgets_are_respected() -> None:
    # A multi-byte character cut to one byte empties the truncated text and uses the fallback.
    assert sanitize_filename_component("\u3042", max_bytes=1) == "c"
    # A reserved name whose guard prefix would exceed the budget is trimmed again.
    assert sanitize_filename_component("COM1", max_bytes=4) == "_COM"
    assert sanitize_filename_component("CON", max_bytes=3) == "_CO"
    assert sanitize_filename_component("", fallback="NUL", max_bytes=4) == "_NUL"
    assert sanitize_filename_component("", fallback="", max_bytes=4) == "clip"


def test_sanitize_filename_component_rejects_a_non_positive_byte_budget() -> None:
    with pytest.raises(ValueError, match="max_bytes"):
        sanitize_filename_component("abc", max_bytes=0)
    with pytest.raises(ValueError, match="max_bytes"):
        sanitize_filename_component("abc", max_bytes=-5)


@pytest.mark.parametrize("max_bytes", [0, 1, 2, 3, 4])
def test_sanitize_filename_rejects_a_budget_that_cannot_hold_the_extension(max_bytes: int) -> None:
    with pytest.raises(ValueError, match="cannot fit"):
        sanitize_filename("abc", max_bytes=max_bytes)


@pytest.mark.parametrize("max_bytes", [1, 2, 3, 4])
def test_build_clip_filename_rejects_a_budget_that_cannot_hold_the_extension(
    max_bytes: int,
) -> None:
    with pytest.raises(ValueError, match="no room"):
        build_clip_filename(
            channel="C",
            created_at=UTC_NOON,
            title="A title",
            rank=1,
            start_s=1.0,
            fallback_id="123",
            max_bytes=max_bytes,
        )


def test_an_extensionless_name_collides_and_gets_a_suffix() -> None:
    used: set[str] = set()
    assert deduplicate_filename("clip", used) == "clip"
    assert deduplicate_filename("CLIP", used) == "CLIP_2"
    assert deduplicate_filename("clip", used) == "clip_3"


def test_deduplicate_filename_bounds_an_overlong_first_name_and_its_suffix() -> None:
    used: set[str] = set()
    first = deduplicate_filename("a" * 300 + ".mp4", used, max_bytes=20)
    second = deduplicate_filename("a" * 300 + ".mp4", used, max_bytes=20)

    assert len(first.encode("utf-8")) <= 20
    assert len(second.encode("utf-8")) <= 20
    assert first.endswith(".mp4")
    assert second.endswith(".mp4")
    assert first != second


def test_deduplicate_filename_does_not_overflow_when_the_stem_truncates_to_nothing() -> None:
    used: set[str] = set()
    first = deduplicate_filename("---.mp4", used, max_bytes=8)
    second = deduplicate_filename("---.mp4", used, max_bytes=8)

    assert len(first.encode("utf-8")) <= 8
    assert len(second.encode("utf-8")) <= 8
    assert second != first
    assert second.endswith("_2.mp4")


def test_deduplicate_filename_rejects_a_non_positive_byte_budget() -> None:
    with pytest.raises(ValueError, match="max_bytes"):
        deduplicate_filename("a.mp4", set(), max_bytes=0)
    with pytest.raises(ValueError, match="max_bytes"):
        deduplicate_filename("a.mp4", set(), max_bytes=-1)


def test_deduplicate_filename_checks_the_budget_before_the_empty_name_fast_path() -> None:
    with pytest.raises(ValueError, match="max_bytes"):
        deduplicate_filename("", set(), max_bytes=0)
    with pytest.raises(ValueError, match="max_bytes"):
        deduplicate_filename("", set(), max_bytes=-1)


def test_deduplicate_filename_rejects_a_budget_with_no_room_for_a_suffix() -> None:
    used: set[str] = set()
    deduplicate_filename("a.mp4", used, max_bytes=7)
    with pytest.raises(ValueError, match="no room"):
        deduplicate_filename("a.mp4", used, max_bytes=6)
