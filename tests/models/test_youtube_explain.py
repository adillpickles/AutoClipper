"""A YouTube video's explanations say "video", never "stream" or "VOD" (#376, #377)."""

import re

import numpy as np
import polars as pl
import pytest

from autoclipper.analysis import Candidate
from autoclipper.models.explain import explain_candidates

_TWITCH_WORDS = re.compile(r"\b(?:stream|streams|VOD|VODs)\b", re.IGNORECASE)


def _windows(n: int) -> pl.DataFrame:
    return pl.DataFrame(
        {
            "window_id": [f"w{i:04d}" for i in range(n)],
            "start_s": [i * 10.0 for i in range(n)],
            "end_s": [(i + 1) * 10.0 for i in range(n)],
        }
    )


def _candidate(rank: int, start_s: float, end_s: float) -> Candidate:
    return Candidate(
        candidate_id=f"c{rank:03d}",
        rank=rank,
        score=3.0 - rank,
        start_s=start_s,
        end_s=end_s,
        source="discovered",
        n_viewer_clips=0,
        top_signals=(),
    )


def _said(candidate: Candidate) -> list[str]:
    """Everything a results card shows for `candidate`."""
    said = [candidate.title or "", candidate.reason or ""]
    said += [f"{d.label} {d.detail}" for d in candidate.signal_details]
    grades = candidate.grades
    assert grades is not None
    said += [grades.chat.note, grades.audio.note, grades.viewer_clips.note]
    if grades.most_replayed is not None:
        said.append(grades.most_replayed.note)
    return said


def _loud_features(n: int) -> pl.DataFrame:
    rms_max = np.full(n, 0.1)
    rms_max[5] = 0.8
    rms_z = (rms_max - rms_max.mean()) / rms_max.std()
    return pl.DataFrame(
        {
            "window_id": _windows(n)["window_id"],
            "audio_rms_max": rms_max,
            "audio_rms_max_z": rms_z,
            "audio_is_muted": np.zeros(n),
        }
    )


def test_the_loudest_moment_of_a_youtube_video_is_said_as_video() -> None:
    # No "Most replayed" curve: loudness ranks the video, and its loudest moment says so.
    n = 60
    out = explain_candidates(
        [_candidate(1, 40.0, 70.0), _candidate(2, 300.0, 330.0)],
        windows=_windows(n),
        features=_loud_features(n),
        n_viewer_clips_total=0,
        youtube=True,
    )

    loudest = out[0]
    assert loudest.title is not None
    assert "loudest" in loudest.title.lower()
    for candidate in out:
        leaked = [text for text in _said(candidate) if _TWITCH_WORDS.search(text)]
        assert leaked == [], leaked


@pytest.mark.parametrize("audio_download_failed", [False, True])
def test_a_youtube_video_without_audio_is_said_as_video(audio_download_failed: bool) -> None:
    out = explain_candidates(
        [_candidate(1, 40.0, 70.0)],
        windows=_windows(60),
        features=None,
        n_viewer_clips_total=0,
        audio_download_failed=audio_download_failed,
        youtube=True,
        replay_peaks={"c001": 0.9},
    )

    leaked = [text for text in _said(out[0]) if _TWITCH_WORDS.search(text)]
    assert leaked == [], leaked


def test_audio_that_ends_early_in_a_youtube_video_is_said_as_video() -> None:
    n = 60
    features = _loud_features(n).with_columns(
        audio_rms_max=pl.when(pl.col("window_id") >= "w0030")
        .then(None)
        .otherwise(pl.col("audio_rms_max")),
        audio_rms_max_z=pl.when(pl.col("window_id") >= "w0030")
        .then(None)
        .otherwise(pl.col("audio_rms_max_z")),
    )
    out = explain_candidates(
        [_candidate(1, 400.0, 430.0)],
        windows=_windows(n),
        features=features,
        n_viewer_clips_total=0,
        youtube=True,
        replay_peaks={"c001": 0.9},
    )

    leaked = [text for text in _said(out[0]) if _TWITCH_WORDS.search(text)]
    assert leaked == [], leaked
