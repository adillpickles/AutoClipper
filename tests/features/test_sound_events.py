"""Tests for sound-event features per window (docs/ml/features.md § Sound-event features)."""

import polars as pl
import pytest

from autoclipper.features.audio_events import FEATURE_COLUMNS as EVENT_COLUMNS
from autoclipper.features.sound_events import (
    FEATURE_COLUMNS,
    SOUND_FEATURE_VERSION,
    compute_sound_event_features,
)
from autoclipper.labels.windows import make_windows


def events(video_id: str, screams: list[float | None]) -> pl.DataFrame:
    """Raw event probabilities with only the scream column set."""
    return pl.DataFrame(
        {
            "window_id": [f"{video_id}:{i}" for i in range(len(screams))],
            **{
                column: pl.Series(
                    screams if column == "audio_evt_scream" else [0.0] * len(screams),
                    dtype=pl.Float64,
                )
                for column in EVENT_COLUMNS
            },
        }
    )


def test_each_event_gets_its_value_the_next_30_seconds_and_a_percentile() -> None:
    frame = compute_sound_event_features(
        make_windows("v", 50.0), events("v", [0.1, 0.0, 0.9, 0.2, 0.0])
    )

    assert frame.columns == ["window_id", *FEATURE_COLUMNS, "feature_version"]
    assert len(FEATURE_COLUMNS) == 3 * len(EVENT_COLUMNS)
    assert frame["sound_scream"].to_list() == [0.1, 0.0, 0.9, 0.2, 0.0]
    assert frame["sound_scream_next30"].to_list() == [0.9, 0.9, 0.9, 0.2, 0.0]
    assert frame["sound_scream_pct"].to_list() == pytest.approx([0.7, 0.7, 0.7, 0.3, 0.1])
    assert frame["sound_music_pct"].to_list() == [0.5] * 5  # all tied
    assert frame["feature_version"].unique().to_list() == [SOUND_FEATURE_VERSION]


def test_an_unscored_window_counts_as_zero() -> None:
    frame = compute_sound_event_features(make_windows("v", 20.0), events("v", [None, 0.4]))

    assert frame["sound_scream"].to_list() == [0.0, 0.4]
    assert frame.null_count().sum_horizontal().item() == 0


def test_vods_do_not_look_into_each_other() -> None:
    windows = pl.concat([make_windows("a", 20.0), make_windows("b", 20.0)])
    table = pl.concat([events("a", [0.0, 0.1]), events("b", [0.8, 0.0])])

    frame = compute_sound_event_features(windows, table)

    assert frame["window_id"].to_list() == ["a:0", "a:1", "b:0", "b:1"]
    assert frame["sound_scream_next30"].to_list() == [0.1, 0.1, 0.8, 0.0]


def test_missing_columns_and_windows_are_errors() -> None:
    windows = make_windows("v", 20.0)

    with pytest.raises(ValueError, match="events is missing columns: audio_evt_scream"):
        compute_sound_event_features(windows, events("v", [0.0, 0.0]).drop("audio_evt_scream"))
    with pytest.raises(ValueError, match="no row for window 'v:1'"):
        compute_sound_event_features(windows, events("v", [0.0]))
