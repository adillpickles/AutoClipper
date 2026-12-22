"""Edge cases of audio feature edge cases (docs/ml/features.md § Audio features)."""

import logging
import math
import wave
from pathlib import Path

import numpy as np
import polars as pl
import pytest

from autoclipper.features import audio
from autoclipper.features.audio import (
    FEATURE_COLUMNS,
    SAMPLE_RATE_HZ,
    STD_FLOOR_RMS,
    AudioFormatError,
    compute_audio_features,
)
from autoclipper.labels.windows import make_windows

RATE = SAMPLE_RATE_HZ


def write_wav(path: Path, samples: np.ndarray) -> Path:
    """Write float samples in [-1, 1] as 16 kHz mono 16-bit PCM, clipped at full scale."""
    pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(RATE)
        out.writeframes(pcm.tobytes())
    return path


def quiet_noise(seconds: float, level: float = 0.01, seed: int = 0) -> np.ndarray:
    return np.random.default_rng(seed).normal(0.0, level, int(seconds * RATE))


def tone(seconds: float, hz: float, level: float = 0.5) -> np.ndarray:
    t = np.arange(int(seconds * RATE)) / RATE
    return level * np.sin(2 * np.pi * hz * t)


def aligned_windows() -> pl.DataFrame:
    """Two 1.024 s windows aligned with the frame centres (32 * 32 ms)."""
    return pl.DataFrame(
        {
            "window_id": ["v:0", "v:1"],
            "video_id": ["v", "v"],
            "index": [0, 1],
            "start_s": [0.0, 1.024],
            "end_s": [1.024, 2.048],
            "is_muted": [False, False],
        }
    )


def test_rf64_and_empty_wavs_raise_audio_format_errors(tmp_path: Path) -> None:
    rf64 = tmp_path / "rf64.wav"
    rf64.write_bytes(b"RF64" + b"\x00" * 64)
    with pytest.raises(AudioFormatError, match="RF64 WAVs over 4 GiB aren't supported"):
        audio.frame_features(rf64)

    empty = tmp_path / "empty.wav"
    empty.write_bytes(b"")
    with pytest.raises(AudioFormatError, match="can't read"):
        audio.frame_features(empty)


def test_detect_onsets_handles_empty_flat_and_close_peaks() -> None:
    assert audio.detect_onsets(np.zeros(0)).tolist() == []
    flat = audio.detect_onsets(np.zeros(20))
    assert flat.dtype == np.bool_
    assert not flat.any()

    # Peaks at 10 and 11 are equal-height candidates; the wait rule keeps 10 only.
    flux = np.zeros(40)
    flux[10] = 1.0
    flux[11] = 1.0
    flux[20] = 0.8
    flux[25] = 0.05  # below the local mean + delta
    assert np.flatnonzero(audio.detect_onsets(flux)).tolist() == [10, 20]

    # The 99th percentile is zero for a single peak, so the max scales the envelope.
    single = np.zeros(50)
    single[25] = 5.0
    assert np.flatnonzero(audio.detect_onsets(single)).tolist() == [25]


def test_a_constant_window_has_hand_computed_values(tmp_path: Path) -> None:
    wav = write_wav(tmp_path / "constant.wav", np.full(10 * RATE, 0.25))

    frame = compute_audio_features(make_windows("v", 10.0), wav)

    assert frame["audio_rms_mean"][0] == pytest.approx(0.25, rel=1e-3)
    assert frame["audio_rms_max"][0] == pytest.approx(0.25, rel=1e-3)
    assert frame["audio_rms_std"][0] == pytest.approx(0.0, abs=1e-5)
    assert frame["audio_silence_frac"][0] == 0.0
    assert frame["audio_zcr_mean"][0] == 0.0
    assert frame["audio_onset_rate"][0] == 0.0
    assert frame["audio_is_muted"][0] == 0.0
    for name in (
        "audio_rms_max_z",
        "audio_rms_rz",
        "audio_rms_max_lead1",
        "audio_rms_max_lead2",
        "audio_rms_max_lag1",
        "audio_rms_max_lag2",
    ):
        assert frame[name][0] == pytest.approx(0.0, abs=1e-6), name


def test_burst_window_hand_values_and_edges(tmp_path: Path) -> None:
    # The boundary at sample 16384 (1.024 s) is aligned with frame centres: window 0 gets
    # only silent frames, and the straddling frame at centre 1.024 s belongs to window 1.
    samples = np.zeros(2 * 16384)
    samples[16384:] = 0.5
    wav = write_wav(tmp_path / "burst.wav", samples)

    frame = compute_audio_features(aligned_windows(), wav)

    # Window 1 has 32 frames: one half-silent straddling frame, 31 full-amplitude frames.
    pure = 0.5
    crossing = pure / math.sqrt(2)
    mean_rms = (crossing + 31 * pure) / 32
    mean_square = (crossing**2 + 31 * pure**2) / 32
    expected_std = math.sqrt(mean_square - mean_rms**2)

    assert frame["audio_rms_mean"].to_list() == pytest.approx([0.0, mean_rms], rel=1e-3)
    assert frame["audio_rms_max"].to_list() == pytest.approx([0.0, pure], rel=1e-3)
    assert frame["audio_rms_std"].to_list() == pytest.approx([0.0, expected_std], abs=1e-3)
    assert frame["audio_silence_frac"].to_list() == [1.0, 0.0]
    assert frame["audio_zcr_mean"].to_list() == [0.0, 0.0]
    assert frame["audio_onset_rate"][0] == 0.0
    assert frame["audio_onset_rate"][1] == pytest.approx(1 / 1.024)
    assert frame["audio_rms_max_z"].to_list() == pytest.approx([-1.0, 1.0], rel=1e-3)
    assert frame["audio_rms_rz"].to_list() == pytest.approx([0.0, 0.0], abs=1e-6)
    assert frame["audio_rms_max_lead1"].to_list() == pytest.approx([1.0, 0.0], abs=1e-3)
    assert frame["audio_rms_max_lead2"].to_list() == [0.0, 0.0]
    assert frame["audio_rms_max_lag1"].to_list() == pytest.approx([0.0, -1.0], abs=1e-3)
    assert frame["audio_rms_max_lag2"].to_list() == [0.0, 0.0]
    assert frame["audio_is_muted"].to_list() == [0.0, 0.0]


def test_digital_silence_and_clipping_stay_finite(tmp_path: Path) -> None:
    silence = write_wav(tmp_path / "silence.wav", np.zeros(10 * RATE))
    silent = compute_audio_features(make_windows("v", 10.0), silence)
    assert silent["audio_silence_frac"][0] == 1.0
    for name in FEATURE_COLUMNS:
        if name != "audio_silence_frac":
            assert silent[name][0] == 0.0, name

    clipped = write_wav(tmp_path / "clipped.wav", tone(10.0, 500.0, level=2.0))
    frame = compute_audio_features(make_windows("v", 10.0), clipped)
    assert 0.5 < frame["audio_rms_mean"][0] <= 1.0
    assert frame["audio_rms_max"][0] <= 1.0
    assert frame["audio_silence_frac"][0] == 0.0
    values = frame.select(FEATURE_COLUMNS).to_numpy()
    assert np.isfinite(values).all()


def test_frames_after_the_last_window_are_ignored(tmp_path: Path) -> None:
    samples = np.concatenate([np.zeros(20 * RATE), np.full(4 * RATE, 0.5)])
    wav = write_wav(tmp_path / "long.wav", samples)

    frame = compute_audio_features(make_windows("v", 24.0), wav)

    assert frame["window_id"].to_list() == ["v:0", "v:1"]
    assert frame["audio_rms_mean"].to_list() == [0.0, 0.0]
    assert frame["audio_silence_frac"].to_list() == [1.0, 1.0]


def test_audio_shorter_than_a_frame_scores_zero_and_warns(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    wav = write_wav(tmp_path / "tiny.wav", np.full(10, 0.5))

    with caplog.at_level(logging.WARNING, logger="autoclipper.features.audio"):
        frame = compute_audio_features(make_windows("v", 10.0), wav)

    for name in FEATURE_COLUMNS:
        assert frame[name].to_list() == [0.0], name
    assert "windows without audio" in caplog.text
    assert "n=1 of=1" in caplog.text


def test_muted_window_keeps_its_computed_values(tmp_path: Path) -> None:
    samples = quiet_noise(20.0, level=0.05, seed=3)
    wav = write_wav(tmp_path / "muted.wav", samples)

    plain = compute_audio_features(make_windows("v", 20.0), wav)
    muted = compute_audio_features(make_windows("v", 20.0, [(12.0, 3.0)]), wav)

    assert muted["audio_is_muted"].to_list() == [0.0, 1.0]
    for name in FEATURE_COLUMNS:
        if name != "audio_is_muted":
            assert muted[name].to_list() == pytest.approx(plain[name].to_list(), rel=1e-12), name


def test_window_validation_rejects_nulls_duplicates_and_no_length(tmp_path: Path) -> None:
    wav = write_wav(tmp_path / "a.wav", quiet_noise(20.0, level=0.01))
    windows = make_windows("v", 20.0)

    nulled = windows.with_columns(is_muted=pl.lit(None, pl.Float64))
    with pytest.raises(ValueError, match="nulls in: is_muted"):
        compute_audio_features(nulled, wav)
    with pytest.raises(ValueError, match="more than once"):
        compute_audio_features(pl.concat([windows, windows]), wav)
    zero_length = windows.with_columns(
        end_s=pl.when(pl.col("index") == 0).then(pl.col("start_s")).otherwise(pl.col("end_s"))
    )
    with pytest.raises(ValueError, match="no length"):
        compute_audio_features(zero_length, wav)
    with pytest.raises(ValueError, match="missing columns: is_muted"):
        compute_audio_features(windows.drop("is_muted"), wav)
    with pytest.raises(ValueError, match="one VOD"):
        compute_audio_features(pl.concat([make_windows("a", 20.0), make_windows("b", 20.0)]), wav)


def test_global_z_uses_the_std_floor_for_near_constant_audio(tmp_path: Path) -> None:
    # Two windows differing by less than the -60 dBFS floor: the z-scores stay small.
    samples = np.concatenate([np.zeros(16384), np.full(16384, 0.0005)])
    wav = write_wav(tmp_path / "near_constant.wav", samples)

    frame = compute_audio_features(aligned_windows(), wav)

    rms_max = frame["audio_rms_max"].to_numpy()
    z = frame["audio_rms_max_z"].to_numpy()
    assert rms_max.tolist() == pytest.approx([0.0, 0.0005], abs=1e-4)
    assert abs(z[0]) <= rms_max[1] / STD_FLOOR_RMS + 1e-6
    assert z.tolist() == pytest.approx([-z[1], z[1]], rel=1e-6)
