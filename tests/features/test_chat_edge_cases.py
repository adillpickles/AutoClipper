"""Edge cases of chat feature edge cases (docs/ml/features.md § Chat features)."""

import json
import logging
import math
from pathlib import Path

import polars as pl
import pytest

from autoclipper.features.chat import (
    FEATURE_COLUMNS,
    Lexicon,
    LexiconError,
    compute_chat_features,
    load_lexicon,
)
from autoclipper.labels.windows import make_windows

LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"


@pytest.fixture(scope="module")
def lexicon() -> Lexicon:
    return load_lexicon(LEXICON_PATH)


def messages(
    *rows: tuple[float, str, str],
    video_id: str = "v",
    bits: int = 0,
    n_emotes: list[int] | None = None,
) -> pl.DataFrame:
    """Messages as (offset_s, user_hash, text); emotes counted as KEKW/Pog tokens."""
    emotes = (
        n_emotes
        if n_emotes is not None
        else [sum(t in {"KEKW", "Pog"} for t in r[2].split()) for r in rows]
    )
    return pl.DataFrame(
        {
            "video_id": [video_id] * len(rows),
            "offset_s": [r[0] for r in rows],
            "user_hash": [r[1] for r in rows],
            "text": [r[2] for r in rows],
            "n_emotes": emotes,
            "bits": [bits] * len(rows),
        },
        schema={
            "video_id": pl.String,
            "offset_s": pl.Float64,
            "user_hash": pl.String,
            "text": pl.String,
            "n_emotes": pl.Int64,
            "bits": pl.Int64,
        },
    )


def column(frame: pl.DataFrame, name: str) -> list[float]:
    return frame[name].to_list()


def write_lexicon(tmp_path: Path, data: object) -> Path:
    path = tmp_path / "lexicon.yaml"
    path.write_text(json.dumps(data), encoding="utf-8")  # JSON is valid YAML
    return path


def minimal_categories() -> dict[str, object]:
    return {key: {"words": ["x"]} for key in ("laugh", "hype", "shock", "keyword")}


def minimal_lexicon() -> dict[str, object]:
    entry = {"words": ["x"]}
    return {
        "version": 2,
        "categories": minimal_categories(),
        "events": entry,
        "clip_filter": entry,
    }


def test_empty_chat_gives_zero_features_with_no_nulls(lexicon: Lexicon) -> None:
    frame = compute_chat_features(make_windows("v", 20.0), messages(), lexicon=lexicon)

    assert frame.height == 2
    for name in FEATURE_COLUMNS:
        assert frame[name].null_count() == 0
        assert column(frame, name) == [0.0, 0.0], name


def test_a_single_message_has_hand_computed_feature_values(lexicon: Lexicon) -> None:
    frame = compute_chat_features(
        make_windows("v", 10.0), messages((0.0, "a", "brazil")), lexicon=lexicon
    )

    expected = dict.fromkeys(FEATURE_COLUMNS, 0.0)
    expected.update(
        chat_msg_rate=0.1,
        chat_unique_rate=0.1,
        chat_mean_len=6.0,
        chat_distinct_frac=1.0,
        chat_answer_frac=1.0,
    )
    row = frame.row(0, named=True)
    assert {name: row[name] for name in FEATURE_COLUMNS} == pytest.approx(expected)


def test_burst_window_z_scores_and_lead_lag_edges(lexicon: Lexicon) -> None:
    rows = ((10.0, "a", "m1"), (11.0, "b", "m2"), (12.0, "c", "m3"))
    frame = compute_chat_features(
        make_windows("v", 20.0), messages(*rows, (20.0, "d", "outside")), lexicon=lexicon
    )

    # Rates 0.0 and 0.3: mean 0.15, population std 0.15, so the z-scores are -1 and +1.
    assert column(frame, "chat_msg_rate") == pytest.approx([0.0, 0.3])
    assert column(frame, "chat_unique_rate") == pytest.approx([0.0, 0.3])
    assert column(frame, "chat_msg_rate_z") == pytest.approx([-1.0, 1.0])
    assert column(frame, "chat_unique_rate_z") == pytest.approx([-1.0, 1.0])
    assert column(frame, "chat_msg_rate_rz") == [0.0, 0.0]
    assert column(frame, "chat_msg_rate_lead1") == [1.0, 0.0]
    assert column(frame, "chat_msg_rate_lead2") == [0.0, 0.0]
    assert column(frame, "chat_msg_rate_lead3") == [0.0, 0.0]
    assert column(frame, "chat_msg_rate_lag1") == [0.0, -1.0]
    assert column(frame, "chat_msg_rate_lag2") == [0.0, 0.0]
    assert column(frame, "chat_msg_rate_lag3") == [0.0, 0.0]


def test_messages_count_by_window_half_open_edges(lexicon: Lexicon) -> None:
    rows = (
        (-0.5, "z", "before"),
        (0.0, "a", "start"),
        (9.999, "b", "first"),
        (10.0, "c", "second"),
        (19.999, "d", "late"),
        (20.0, "e", "after"),
    )
    frame = compute_chat_features(make_windows("v", 20.0), messages(*rows), lexicon=lexicon)

    assert column(frame, "chat_msg_rate") == pytest.approx([0.2, 0.2])


def test_events_reactions_greetings_and_answers_are_separated(lexicon: Lexicon) -> None:
    chat = pl.concat(
        [
            messages((1.0, "a", "lol")),
            messages((2.0, "b", "hi")),
            messages((3.0, "c", "brazil")),
            messages((4.0, "d", "user subscribed at Tier 1. They've subscribed for 3 months!")),
            messages((5.0, "e", "Cheer100 nice"), bits=100),
        ]
    )
    frame = compute_chat_features(make_windows("v", 10.0), chat, lexicon=lexicon)

    assert column(frame, "chat_event_count") == [2.0]
    assert column(frame, "chat_answer_frac") == pytest.approx([1 / 5])
    assert column(frame, "chat_distinct_frac") == [1.0]


def test_repeats_do_not_cross_vods(lexicon: Lexicon) -> None:
    windows = pl.concat([make_windows("a", 10.0), make_windows("b", 10.0)])
    chat = pl.concat(
        [
            messages((1.0, "u", "GG"), video_id="a"),
            messages((1.5, "v", "gg "), video_id="b"),
        ]
    )
    frame = compute_chat_features(windows, chat, lexicon=lexicon)

    assert column(frame, "chat_msg_rate") == pytest.approx([0.1, 0.1])
    assert column(frame, "chat_repeat_frac") == [0.0, 0.0]


def test_emote_fraction_is_capped_and_unicode_letters_count_for_caps(
    lexicon: Lexicon,
) -> None:
    emotes = compute_chat_features(
        make_windows("v", 10.0),
        messages((1.0, "a", "KEKW 123"), n_emotes=[5]),
        lexicon=lexicon,
    )
    assert column(emotes, "chat_emote_rate") == pytest.approx([0.5])
    assert column(emotes, "chat_emote_frac") == [1.0]

    # Ä, D, E and F are uppercase among six Unicode letters.
    caps = compute_chat_features(
        make_windows("v", 10.0), messages((1.0, "a", "Äbc DEF 1")), lexicon=lexicon
    )
    assert column(caps, "chat_caps_frac") == pytest.approx([4 / 6])


def test_clip_filter_covers_every_documented_url_and_announcement(lexicon: Lexicon) -> None:
    rows = (
        (1.0, "a", "look https://clips.twitch.tv/SyntheticClip01-abc"),
        (2.0, "b", "twitch.tv/user_001/clip/AbcDef-123"),
        (2.5, "c", "https://twitch.tv/clip/AbcDef"),
        (3.0, "d", "user_001 created a clip"),
        (3.5, "e", "bot notice: clip created"),
        (4.0, "f", "clip it lol"),
    )
    frame = compute_chat_features(make_windows("v", 10.0), messages(*rows), lexicon=lexicon)

    assert column(frame, "chat_msg_rate") == pytest.approx([0.1])
    assert column(frame, "chat_keyword_rate") == pytest.approx([0.1])


def test_no_chat_in_any_window_warns_and_logs_filtered_counts(
    lexicon: Lexicon, caplog: pytest.LogCaptureFixture
) -> None:
    windows = pl.concat([make_windows("v", 20.0), make_windows("w", 10.0)])
    chat = pl.concat(
        [
            messages(
                (1.0, "a", "clips.twitch.tv/SyntheticClip01-abc"),
                (2.0, "b", "clip created https://clips.twitch.tv/xyz"),
                (3.0, "c", "twitch.tv/user_001/clip/AbcDef-123"),
                (4.0, "d", "user_001 created a clip"),
                (25.0, "e", "after the last window"),
                video_id="v",
            ),
            messages((1.0, "a", "other vod"), video_id="other"),
        ]
    )

    with caplog.at_level(logging.INFO, logger="autoclipper.features.chat"):
        frame = compute_chat_features(windows, chat, lexicon=lexicon)

    for name in FEATURE_COLUMNS:
        assert column(frame, name) == [0.0] * 3, name
    assert "no chat messages in any window video_ids=v,w" in caplog.text
    assert "windows=3 messages=0 clip_links_removed=4 outside_windows=1" in caplog.text


def test_participation_whole_message_regex_with_words_or_patterns_only(tmp_path: Path) -> None:
    data = {
        "version": 3,
        "categories": {
            **minimal_categories(),
            "greeting": {"words": ["hi"]},
            "farewell": {"patterns": ["bye+"]},
        },
        "events": {"words": ["x"]},
        "clip_filter": {"words": ["x"]},
    }
    lexicon = load_lexicon(write_lexicon(tmp_path, data))
    chat = messages(
        (1.0, "a", "hi"),
        (2.0, "b", "bye"),
        (3.0, "c", "hey what was that"),
        (4.0, "d", "he said bye"),
        (5.0, "e", "hi, hi!"),
    )
    frame = compute_chat_features(make_windows("v", 10.0), chat, lexicon=lexicon)

    assert column(frame, "chat_greeting_rate") == pytest.approx([0.2])
    assert column(frame, "chat_farewell_rate") == pytest.approx([0.1])


def test_empty_whole_message_category_is_rejected(tmp_path: Path) -> None:
    data = {
        **minimal_lexicon(),
        "categories": {**minimal_categories(), "greeting": {}},
    }
    with pytest.raises(LexiconError, match="no entries"):
        load_lexicon(write_lexicon(tmp_path, data))


def test_lexicon_rejects_unreadable_or_malformed_files(tmp_path: Path) -> None:
    broken = tmp_path / "broken.yaml"
    broken.write_text("version: [1\n", encoding="utf-8")
    with pytest.raises(LexiconError, match="can't read"):
        load_lexicon(broken)

    not_mapping = tmp_path / "list.yaml"
    not_mapping.write_text("[]", encoding="utf-8")
    with pytest.raises(LexiconError, match="not a mapping"):
        load_lexicon(not_mapping)

    for version in (True, 0):
        with pytest.raises(LexiconError, match="version"):
            load_lexicon(write_lexicon(tmp_path, {**minimal_lexicon(), "version": version}))
    with pytest.raises(LexiconError, match="mapping of max_tokens"):
        load_lexicon(write_lexicon(tmp_path, {**minimal_lexicon(), "answers": []}))
    with pytest.raises(LexiconError, match="positive integer"):
        load_lexicon(
            write_lexicon(tmp_path, {**minimal_lexicon(), "answers": {"max_tokens": True}})
        )

    categories: dict[str, object] = minimal_categories()
    categories["laugh"] = "not a section"
    with pytest.raises(LexiconError, match=r"categories\.laugh must be a mapping"):
        load_lexicon(write_lexicon(tmp_path, {**minimal_lexicon(), "categories": categories}))


def test_window_validation_rejects_zero_length_missing_and_null(lexicon: Lexicon) -> None:
    windows = make_windows("v", 20.0)
    zero_length = windows.with_columns(
        end_s=pl.when(pl.col("index") == 0).then(pl.col("start_s")).otherwise(pl.col("end_s"))
    )
    with pytest.raises(ValueError, match="no length"):
        compute_chat_features(zero_length, messages(), lexicon=lexicon)
    with pytest.raises(ValueError, match="windows is missing columns: end_s"):
        compute_chat_features(windows.drop("end_s"), messages(), lexicon=lexicon)
    nulled = windows.with_columns(start_s=pl.lit(None, pl.Float64))
    with pytest.raises(ValueError, match="windows has nulls in: start_s"):
        compute_chat_features(nulled, messages(), lexicon=lexicon)
    with pytest.raises(ValueError, match="not finite"):
        compute_chat_features(windows, messages((math.inf, "a", "x")), lexicon=lexicon)
