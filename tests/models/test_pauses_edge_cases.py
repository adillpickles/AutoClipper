"""Edge cases of `autoclipper.models.pauses`: validation and rare inputs."""

import wave
from pathlib import Path

import numpy as np
import pytest

from autoclipper.models.pauses import (
    PauseSnapParams,
    find_pauses_in_samples,
    find_pauses_in_wav,
    pauses_from_words,
    snap_interval_to_pauses,
    snap_interval_to_wav,
)

SR = 16_000


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"max_shift_s": -1.0}, "max_shift_s"),
        ({"max_shift_s": float("nan")}, "max_shift_s"),
        ({"min_pause_s": 0.0}, "min_pause_s"),
        ({"min_pause_s": float("inf")}, "min_pause_s"),
        ({"frame_s": 0.0}, "frame_s"),
        ({"frame_s": float("nan")}, "frame_s"),
        ({"hop_s": 0.0}, "hop_s"),
        ({"hop_s": float("nan")}, "hop_s"),
        ({"quiet_ratio": 0.0}, "quiet_ratio"),
        ({"quiet_ratio": 1.0}, "quiet_ratio"),
        ({"abs_floor_rms": -0.1}, "abs_floor_rms"),
        ({"abs_floor_rms": 1.0}, "abs_floor_rms"),
        ({"margin_s": -0.1}, "margin_s"),
        ({"margin_s": float("nan")}, "margin_s"),
    ],
)
def test_pause_params_reject_invalid_values(kwargs: dict[str, float], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        PauseSnapParams(**kwargs)


def test_find_pauses_in_samples_handles_bad_rates_and_short_slices() -> None:
    assert find_pauses_in_samples(np.zeros(10, dtype=np.float32), 0) == []
    assert find_pauses_in_samples(np.zeros(10, dtype=np.float32), -SR) == []

    short = np.zeros(100, dtype=np.float32)
    found = find_pauses_in_samples(
        short, SR, offset_s=2.0, params=PauseSnapParams(min_pause_s=0.001)
    )

    assert found == [(2.0, 2.0 + 100 / SR)]


def _write_wav(path: Path, frames: bytes, *, channels: int, width: int, rate: int = SR) -> Path:
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(width)
        wav.setframerate(rate)
        wav.writeframes(frames)
    return path


def test_find_pauses_in_wav_checks_width_and_mixes_stereo(tmp_path: Path) -> None:
    narrow = _write_wav(tmp_path / "8bit.wav", bytes([128] * 100), channels=1, width=1)
    with pytest.raises(ValueError, match="expected 16-bit PCM WAV, got 8-bit"):
        find_pauses_in_wav(narrow, 0.0, 1.0)

    stereo = _write_wav(
        tmp_path / "stereo.wav",
        b"\x00\x00\x00\x00" * 8000,  # 0.5 s of silence on both channels
        channels=2,
        width=2,
    )
    assert find_pauses_in_wav(stereo, 0.0, 0.5) == [(0.0, 0.5)]
    assert find_pauses_in_wav(stereo, 0.0, 0.0) == []
    assert find_pauses_in_wav(stereo, 2.0, 3.0) == []


def test_pauses_from_words_handles_empty_gaps_and_clipping() -> None:
    assert pauses_from_words([], span_start_s=0.0, span_end_s=2.0) == [(0.0, 2.0)]
    assert pauses_from_words([], span_start_s=0.0, span_end_s=0.1) == []

    # Short gap between words is not a pause, but the trailing gap is.
    assert pauses_from_words(
        [(0.0, 1.0), (1.1, 2.0)], span_start_s=0.0, span_end_s=2.5, min_pause_s=0.2
    ) == [(2.0, 2.5)]
    # Trailing gap shorter than min_pause_s is not a pause.
    assert pauses_from_words([(0.0, 1.0)], span_start_s=0.0, span_end_s=1.1, min_pause_s=0.2) == []
    # Words outside the span and zero-length words are skipped; crossing words are clipped.
    assert pauses_from_words(
        [(-1.0, 0.5), (1.0, 1.0), (1.5, 3.0), (5.0, 6.0)],
        span_start_s=0.0,
        span_end_s=2.0,
        min_pause_s=0.2,
    ) == [(0.5, 1.5)]


def test_zero_max_shift_returns_the_interval_without_reading_audio(tmp_path: Path) -> None:
    params = PauseSnapParams(max_shift_s=0.0)

    assert snap_interval_to_pauses(
        10.0,
        40.0,
        peak=(20.0, 30.0),
        duration_s=100.0,
        start_pauses=[],
        end_pauses=[],
        min_len_s=20.0,
        max_len_s=45.0,
        params=params,
    ) == (10.0, 40.0)
    assert snap_interval_to_wav(
        tmp_path / "missing.wav",
        10.0,
        40.0,
        peak=(20.0, 30.0),
        duration_s=100.0,
        min_len_s=20.0,
        max_len_s=45.0,
        params=params,
    ) == (10.0, 40.0)
