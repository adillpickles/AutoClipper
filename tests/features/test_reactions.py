"""Tests for reaction features per window (docs/ml/features.md § Reaction features, #371)."""

from pathlib import Path

import numpy as np
import polars as pl
import pytest

from autoclipper.features.chat import Lexicon, load_lexicon
from autoclipper.features.reactions import (
    CATEGORIES,
    FEATURE_COLUMNS,
    compute_reaction_features,
    next_max,
    next_sum,
    reaction_feature_version,
    vod_percentile,
)
from autoclipper.labels.windows import make_windows

LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"


@pytest.fixture(scope="module")
def lexicon() -> Lexicon:
    return load_lexicon(LEXICON_PATH)


def messages(*rows: tuple[float, str, str], video_id: str = "v") -> pl.DataFrame:
    """Messages as (offset_s, user_hash, text); KEKW and Pog count as emotes."""
    return pl.DataFrame(
        {
            "video_id": [video_id] * len(rows),
            "offset_s": [r[0] for r in rows],
            "user_hash": [r[1] for r in rows],
            "text": [r[2] for r in rows],
            "n_emotes": [sum(t in {"KEKW", "Pog"} for t in r[2].split()) for r in rows],
        },
        schema={
            "video_id": pl.String,
            "offset_s": pl.Float64,
            "user_hash": pl.String,
            "text": pl.String,
            "n_emotes": pl.Int64,
        },
    )


def features(lexicon: Lexicon, duration_s: float, *rows: tuple[float, str, str]) -> pl.DataFrame:
    return compute_reaction_features(
        make_windows("v", duration_s), messages(*rows), lexicon=lexicon
    )


def test_output_has_one_float_row_per_window_and_a_feature_version(lexicon: Lexicon) -> None:
    frame = features(lexicon, 60.0, (1.0, "a", "hi"), (25.0, "b", "KEKW"))

    assert frame.columns == ["window_id", *FEATURE_COLUMNS, "feature_version"]
    assert frame["window_id"].to_list() == [f"v:{i}" for i in range(6)]
    assert all(frame.schema[c] == pl.Float64 for c in FEATURE_COLUMNS)
    assert frame.null_count().sum_horizontal().item() == 0
    assert all(frame[c].is_finite().all() for c in FEATURE_COLUMNS)
    assert frame["feature_version"].unique().to_list() == [reaction_feature_version(lexicon)]
    assert len(FEATURE_COLUMNS) == 16 + 3 * len(CATEGORIES)


def test_a_stream_without_chat_is_zero_or_mid_rank_never_null(lexicon: Lexicon) -> None:
    frame = features(lexicon, 40.0)

    assert frame.null_count().sum_horizontal().item() == 0
    assert frame["react_laugh_share"].to_list() == [0.0] * 4
    assert frame["react_chat_pct"].to_list() == [0.5] * 4  # every window ties


def test_counts_look_30_seconds_ahead(lexicon: Lexicon) -> None:
    # Five laughs land in window 5 (50-60 s): windows 3, 4 and 5 see them coming.
    laughs = [(50.0 + i, f"u{i}", "KEKW") for i in range(5)]
    frame = features(lexicon, 100.0, *laughs)

    share = frame["react_laugh_share"].to_list()
    assert share[3] == share[4] == share[5] == pytest.approx(5 / (5 + 5))
    assert share[2] == share[6] == 0.0
    top = frame.sort("react_laugh_pct", descending=True)["window_id"].head(3).to_list()
    assert sorted(top) == ["v:3", "v:4", "v:5"]


def test_message_kinds(lexicon: Lexicon) -> None:
    frame = features(
        lexicon,
        30.0,
        (1.0, "a", "KEKW"),  # laugh, emote-only, short, and four capitals
        (2.0, "b", "💀💀"),  # the wider laugh only
        (3.0, "c", "?"),  # question (and shock in the lexicon)
        (4.0, "d", "clip that"),
        (5.0, "e", "NO WAY"),  # caps and shock
        (6.0, "f", "W"),  # win/loss and hype
        (7.0, "g", "this is a longer plain sentence"),
    )
    row = frame.row(0, named=True)
    total = 7 + 5  # messages in the next 30 s plus the share prior

    assert row["react_laugh_share"] == pytest.approx(1 / total)
    assert row["react_laugh_wide_share"] == pytest.approx(2 / total)
    assert row["react_question_share"] == pytest.approx(1 / total)
    assert row["react_clip_share"] == pytest.approx(1 / total)
    assert row["react_caps_share"] == pytest.approx(2 / total)  # "KEKW" and "NO WAY"
    assert row["react_win_loss_share"] == pytest.approx(1 / total)
    assert row["react_emote_only_share"] == pytest.approx(1 / total)
    assert row["react_shock_share"] == pytest.approx(2 / total)
    assert row["react_emoji_share"] == pytest.approx(1 / total)


def test_caps_need_four_capital_letters(lexicon: Lexicon) -> None:
    frame = features(lexicon, 10.0, (1.0, "a", "LETS GOOO"), (2.0, "b", "W"), (3.0, "c", "Nice"))

    assert frame["react_caps_share"][0] == pytest.approx(1 / (3 + 5))


def test_clip_links_are_removed_before_counting(lexicon: Lexicon) -> None:
    with_link = features(
        lexicon, 20.0, (1.0, "a", "KEKW"), (2.0, "b", "https://clips.twitch.tv/Abc")
    )
    without = features(lexicon, 20.0, (1.0, "a", "KEKW"))

    assert with_link.equals(without)


def test_first_time_and_returning_chatters(lexicon: Lexicon) -> None:
    frame = features(
        lexicon,
        1300.0,
        (5.0, "a", "hello"),  # a's first message
        (8.0, "a", "again"),  # 3 s later: neither
        (700.0, "a", "back"),  # silent for more than 10 minutes: returning
        (705.0, "b", "new here"),  # b's first: first-time and returning
    )

    # Each of windows 0 and 70 has two messages in its next 30 s (plus the share prior of 5).
    assert frame["react_first_time_share"][0] == pytest.approx(1 / 7)
    assert frame["react_returning_share"][0] == pytest.approx(1 / 7)
    assert frame["react_first_time_share"][70] == pytest.approx(1 / 7)
    assert frame["react_returning_share"][70] == pytest.approx(2 / 7)


def test_most_repeated_message_needs_five_messages(lexicon: Lexicon) -> None:
    few = features(lexicon, 10.0, *[(1.0 + i, f"u{i}", "same") for i in range(4)])
    many = features(lexicon, 10.0, *[(1.0 + i, f"u{i}", "same") for i in range(6)])

    assert few["react_top_message_share"][0] == 0.0
    assert many["react_top_message_share"][0] == pytest.approx(1.0)
    assert many["react_top_token_share"][0] == pytest.approx(1.0)


def test_two_second_burst_peak(lexicon: Lexicon) -> None:
    spread = features(lexicon, 20.0, *[(0.5 + 2 * i, f"u{i}", "x") for i in range(5)])
    burst = features(lexicon, 20.0, *[(4.1 + 0.2 * i, f"u{i}", "x") for i in range(5)])

    assert burst["react_burst2s_ratio"][0] == pytest.approx(5.0)
    assert spread["react_burst2s_ratio"][0] == pytest.approx(1.0)


def test_percentiles_ignore_how_big_the_channel_is(lexicon: Lexicon) -> None:
    rows = [(float(t), f"u{t}", "KEKW" if t % 7 == 0 else "ok") for t in range(0, 300, 3)]
    small = features(lexicon, 300.0, *rows)
    # The same stream with ten times the chatters saying the same things.
    big = features(
        lexicon,
        300.0,
        *[(t + 0.01 * k, f"{u}-{k}", text) for t, u, text in rows for k in range(10)],
    )

    for name in ("react_chat_pct", "react_laugh_pct", "react_unique_pct"):
        assert small[name].to_list() == pytest.approx(big[name].to_list())


def test_each_vod_is_computed_on_its_own(lexicon: Lexicon) -> None:
    a = messages((1.0, "a", "KEKW"), (15.0, "b", "hi"), video_id="a")
    b = messages((2.0, "a", "Pog"), (3.0, "c", "?"), (25.0, "d", "lol"), video_id="b")
    windows = pl.concat([make_windows("a", 30.0), make_windows("b", 30.0)])

    together = compute_reaction_features(windows, pl.concat([a, b]), lexicon=lexicon)
    alone = compute_reaction_features(make_windows("a", 30.0), a, lexicon=lexicon)

    assert together.filter(pl.col("window_id").str.starts_with("a:")).equals(alone)


def test_subscriber_share_uses_the_column_when_present(lexicon: Lexicon) -> None:
    chat = messages((1.0, "a", "hi"), (2.0, "b", "yo")).with_columns(
        is_subscriber=pl.Series([True, False])
    )

    frame = compute_reaction_features(make_windows("v", 20.0), chat, lexicon=lexicon)

    assert frame["react_sub_share"].to_list() == [0.5, 0.0]
    assert features(lexicon, 20.0, (1.0, "a", "hi"))["react_sub_share"].to_list() == [0.0, 0.0]


def test_missing_columns_and_repeated_windows_are_errors(lexicon: Lexicon) -> None:
    windows = make_windows("v", 20.0)

    with pytest.raises(ValueError, match="messages is missing columns: user_hash"):
        compute_reaction_features(windows, messages().drop("user_hash"), lexicon=lexicon)
    with pytest.raises(ValueError, match="more than once"):
        compute_reaction_features(pl.concat([windows, windows]), messages(), lexicon=lexicon)


def test_window_helpers() -> None:
    x = np.array([1.0, 2.0, 3.0, 4.0])

    assert next_sum(x, 3).tolist() == [6.0, 9.0, 7.0, 4.0]
    assert next_max(x, 2).tolist() == [2.0, 3.0, 4.0, 4.0]
    assert vod_percentile(np.array([5.0, 1.0, 5.0, 9.0])).tolist() == [0.5, 0.125, 0.5, 0.875]
    assert vod_percentile(np.array([])).tolist() == []
