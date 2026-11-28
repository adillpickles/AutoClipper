"""The analyze speed-ups (#245) change nothing: features and ranked candidates stay identical.

Each optimized function is checked against the code it replaced, kept here as a reference:
the out-of-place, single-threaded audio block math, the WAV pause read and the frame-by-frame
pause scan. The synthetic dataset then runs through the whole `analyze_vod` with the reference
code patched in and with the optimized code, and the two results must be equal, field for field.
"""

import json
import math
import wave
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import numpy.typing as npt
import polars as pl
import pytest

from autoclipper.analysis import AnalysisResult
from autoclipper.analyze import analyze_vod
from autoclipper.features import audio
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.vod import IngestTools, read_vod
from autoclipper.labels.windows import make_windows
from autoclipper.models import explain, pauses
from autoclipper.models.pauses import PauseSnapParams
from autoclipper.synthetic import generate_dataset

LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
NOW = datetime(2026, 10, 10, 12, 0, 0, tzinfo=UTC)


# --- The replaced code, verbatim apart from names ----------------------------------------------


def reference_process_block(
    pcm: npt.NDArray[np.int16],
    count: int,
    window: npt.NDArray[np.float32],
    freqs: npt.NDArray[np.float32],
) -> tuple[npt.NDArray[np.generic], ...]:
    """`audio._process_block` before #245: every step allocates its own array."""
    samples = pcm.astype(np.float32)
    samples *= audio._INV_32768
    halves = samples.reshape(count + 1, audio.HOP_LENGTH)
    half_sq = np.einsum("ij,ij->i", halves, halves, dtype=np.float64)
    rms_b = np.sqrt((half_sq[:-1] + half_sq[1:]) * (1.0 / audio.FRAME_LENGTH))
    signs = np.signbit(samples)
    cross = np.empty(samples.size, dtype=np.bool_)
    np.not_equal(signs[:-1], signs[1:], out=cross[:-1])
    cross[-1] = False
    cross_2d = cross.reshape(count + 1, audio.HOP_LENGTH)
    half_c = cross_2d.sum(axis=1)
    zcr_b = (half_c[:-1] + half_c[1:] - cross_2d[1:, -1]).astype(np.float64) * (
        1.0 / (audio.FRAME_LENGTH - 1)
    )
    frames = np.lib.stride_tricks.sliding_window_view(samples, audio.FRAME_LENGTH)[
        :: audio.HOP_LENGTH
    ]
    spec = np.fft.rfft(frames * window, axis=1)
    magnitude = np.abs(spec)
    power = magnitude.sum(axis=1)
    centroid_b = np.divide(
        magnitude @ freqs, power, out=np.zeros(count, dtype=np.float32), where=power > 0
    )
    log_mag = np.maximum(np.log10(np.maximum(magnitude, 1e-30)), audio._LOG_FLOOR)
    flux_b = np.zeros(count, dtype=np.float64)
    if count > 1:
        flux_b[1:] = np.maximum(log_mag[1:] - log_mag[:-1], 0.0).sum(axis=1)
    return rms_b, zcr_b, centroid_b, flux_b, np.array(log_mag[0]), np.array(log_mag[-1])


def reference_find_pauses_in_samples(
    samples: np.ndarray,
    sample_rate_hz: int,
    *,
    offset_s: float = 0.0,
    params: PauseSnapParams | None = None,
) -> list[tuple[float, float]]:
    """`pauses.find_pauses_in_samples` before #245: a Python loop over every frame."""
    params = params or PauseSnapParams()
    if sample_rate_hz <= 0 or samples.size == 0:
        return []
    frame_len = max(1, round(params.frame_s * sample_rate_hz))
    hop_len = max(1, round(params.hop_s * sample_rate_hz))
    if samples.size < frame_len:
        rms = np.array([float(np.sqrt(np.mean(np.square(samples, dtype=np.float64))))])
    else:
        n_frames = 1 + (samples.size - frame_len) // hop_len
        sq = np.square(samples.astype(np.float64, copy=False))
        cumsum = np.concatenate(([0.0], np.cumsum(sq)))
        starts = np.arange(n_frames) * hop_len
        rms = np.sqrt(np.maximum(0.0, (cumsum[starts + frame_len] - cumsum[starts]) / frame_len))
    loud_rms = float(np.percentile(rms, 80))
    threshold = max(params.abs_floor_rms, params.quiet_ratio * loud_rms)
    quiet = rms <= threshold
    found: list[tuple[float, float]] = []
    run_start: int | None = None
    for idx, is_quiet in enumerate(quiet):
        if is_quiet and run_start is None:
            run_start = idx
        elif not is_quiet and run_start is not None:
            start_sample = run_start * hop_len
            end_sample = (idx - 1) * hop_len + frame_len
            if (end_sample - start_sample) / sample_rate_hz >= params.min_pause_s:
                found.append(
                    (
                        offset_s + start_sample / sample_rate_hz,
                        offset_s + end_sample / sample_rate_hz,
                    )
                )
            run_start = None
    if run_start is not None:
        start_sample = run_start * hop_len
        end_sample = samples.size
        if (end_sample - start_sample) / sample_rate_hz >= params.min_pause_s:
            found.append(
                (
                    offset_s + start_sample / sample_rate_hz,
                    offset_s + end_sample / sample_rate_hz,
                )
            )
    return found


def reference_find_pauses_in_wav(
    wav_path: Path,
    start_s: float,
    end_s: float,
    *,
    params: PauseSnapParams | None = None,
) -> list[tuple[float, float]]:
    """`pauses.find_pauses_in_wav` before #245: the samples are scaled into a new array."""
    params = params or PauseSnapParams()
    if end_s <= start_s:
        return []
    with wave.open(str(wav_path), "rb") as wav:
        if wav.getsampwidth() != 2:
            raise ValueError(f"expected 16-bit PCM WAV, got {wav.getsampwidth() * 8}-bit")
        sr = wav.getframerate()
        n_channels = wav.getnchannels()
        total_frames = wav.getnframes()
        first = max(0, min(total_frames, math.floor(start_s * sr)))
        last = max(first, min(total_frames, math.ceil(end_s * sr)))
        if last <= first:
            return []
        wav.setpos(first)
        raw = wav.readframes(last - first)
    data = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if n_channels > 1:
        data = data.reshape(-1, n_channels).mean(axis=1)
    return reference_find_pauses_in_samples(data, sr, offset_s=first / sr, params=params)


def use_reference_code(monkeypatch: pytest.MonkeyPatch) -> None:
    """Patch the replaced code back in: one audio worker, the old block math, WAV pause reads
    (where candidate snapping and the explanations look them up) and pause scan."""
    monkeypatch.setattr(audio, "_MAX_WORKERS", 1)
    monkeypatch.setattr(audio, "_process_block", reference_process_block)
    monkeypatch.setattr(pauses, "find_pauses_in_samples", reference_find_pauses_in_samples)
    monkeypatch.setattr(pauses, "find_pauses_in_wav", reference_find_pauses_in_wav)
    monkeypatch.setattr(explain, "find_pauses_in_wav", reference_find_pauses_in_wav)


# --- The synthetic VOD ----------------------------------------------------------------------------


@pytest.fixture(scope="module")
def dataset(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, str]:
    """The synthetic dataset as an ingested data dir, and its VOD with the most viewer clips
    (so moments merge into candidates and pause snapping runs on both kinds)."""
    root = tmp_path_factory.mktemp("equivalence") / "synthetic"
    generate_dataset(root, seed=1)
    synth = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    clips = pl.read_parquet(
        root / "processed" / "clips" / f"{synth['clips_snapshot']['snapshot_id']}.parquet"
    )
    per_vod = clips.drop_nulls("video_id").group_by("video_id").len().sort("len", "video_id")
    video_id = str(per_vod["video_id"][-1])
    _write_clip_snapshot(root, video_id)
    return root, video_id


def _write_clip_snapshot(root: Path, video_id: str) -> None:
    """This VOD's clip snapshot as ingest writes it, so the clips step counts as done."""
    synth = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    clips = pl.read_parquet(
        root / "processed" / "clips" / f"{synth['clips_snapshot']['snapshot_id']}.parquet"
    ).filter(pl.col("video_id") == video_id)
    snapshot_id = f"{video_id}-20261010T120000Z"
    parquet = root / "processed" / "clips" / f"{snapshot_id}.parquet"
    clips.write_parquet(parquet)
    captured = "2026-10-10T12:00:00Z"
    manifest = {
        "snapshot_id": snapshot_id,
        "video_id": video_id,
        "broadcaster_id": str(clips["broadcaster_id"][0]),
        "file": parquet.name,
        "capture_started_at": captured,
        "capture_ended_at": captured,
        "search_started_at": captured,
        "search_ended_at": captured,
        "n_ranges_queried": 1,
        "saturated_ranges": [],
        "complete": True,
        "n_clips": clips.height,
        "n_without_vod_offset": int(clips.filter(pl.col("vod_offset_s").is_null()).height),
        "vod_created_at": captured,
        "vod_age_days": 9.0,
        "mature": True,
        "stage_version": "1",
    }
    parquet.with_suffix(".json").write_text(json.dumps(manifest) + "\n", encoding="utf-8")


def _wav(root: Path, video_id: str) -> Path:
    return root / "interim" / "audio" / f"{video_id}.wav"


# --- The checks -----------------------------------------------------------------------------------


def test_the_synthetic_wav_spans_several_audio_blocks(dataset: tuple[Path, str]) -> None:
    """Several blocks, so the threaded path and the block edges are what's compared."""
    root, video_id = dataset
    with wave.open(str(_wav(root, video_id)), "rb") as reader:
        n_frames = 1 + (reader.getnframes() - audio.FRAME_LENGTH) // audio.HOP_LENGTH
    assert n_frames > 2 * audio.BLOCK_FRAMES


def test_audio_frames_and_features_are_identical(
    dataset: tuple[Path, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    root, video_id = dataset
    vod = read_vod(root, video_id)
    assert vod is not None
    windows = make_windows(
        video_id, vod.duration_s, tuple((s.offset_s, s.duration_s) for s in vod.muted_segments)
    )
    wav = _wav(root, video_id)
    fast_frames = audio.frame_features(wav)
    fast_features = audio.compute_audio_features(windows, wav)
    with monkeypatch.context() as patch:
        use_reference_code(patch)
        slow_frames = audio.frame_features(wav)
        slow_features = audio.compute_audio_features(windows, wav)

    for name in ("rms", "zcr", "centroid_hz", "flux"):
        assert np.array_equal(getattr(fast_frames, name), getattr(slow_frames, name)), name
    assert fast_features.equals(slow_features)


@pytest.mark.parametrize("seed", range(4))
def test_pause_runs_are_identical_to_the_frame_by_frame_scan(seed: int) -> None:
    """Random speech/silence patterns, including quiet runs at either end and tiny inputs."""
    rng = np.random.default_rng(seed)
    for _ in range(300):
        n = int(rng.integers(0, 8_000))
        gate = np.repeat(rng.random(n // 250 + 1) < 0.5, 250)[:n]
        samples = (rng.standard_normal(n) * 0.1 * gate).astype(np.float32)
        params = PauseSnapParams(min_pause_s=float(rng.choice([0.02, 0.05, 0.2])))
        offset_s = float(rng.random() * 10_000)
        assert pauses.find_pauses_in_samples(
            samples, 16_000, offset_s=offset_s, params=params
        ) == reference_find_pauses_in_samples(samples, 16_000, offset_s=offset_s, params=params)


def test_pause_runs_on_the_synthetic_wav_are_identical(dataset: tuple[Path, str]) -> None:
    root, video_id = dataset
    wav = _wav(root, video_id)
    with wave.open(str(wav), "rb") as reader:
        duration_s = reader.getnframes() / reader.getframerate()
    for start_s in np.arange(0.0, math.floor(duration_s) - 7.0, 3.7).tolist():
        with wave.open(str(wav), "rb") as reader:
            first = math.floor(start_s * reader.getframerate())
            reader.setpos(first)
            raw = reader.readframes(round(6.4 * reader.getframerate()))
        samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
        offset_s = first / 16_000
        assert pauses.find_pauses_in_samples(
            samples, 16_000, offset_s=offset_s
        ) == reference_find_pauses_in_samples(samples, 16_000, offset_s=offset_s)


@pytest.mark.parametrize(
    "params",
    [
        PauseSnapParams(),
        # A floor near the synthetic audio's quiet level: which frames count as quiet then
        # hinges on the exact sample scale, not only on the ratio to the loud level.
        PauseSnapParams(abs_floor_rms=0.02, quiet_ratio=0.01),
        PauseSnapParams(abs_floor_rms=0.05, quiet_ratio=0.01, min_pause_s=0.05),
    ],
    ids=["default", "floor-0.02", "floor-0.05"],
)
def test_wav_pause_reads_are_identical(dataset: tuple[Path, str], params: PauseSnapParams) -> None:
    """The WAV read as candidate snapping and the explanations call it, including both ends."""
    root, video_id = dataset
    wav = _wav(root, video_id)
    with wave.open(str(wav), "rb") as reader:
        duration_s = reader.getnframes() / reader.getframerate()
    spans = [(start_s, start_s + 6.4) for start_s in np.arange(0.0, duration_s, 1.3).tolist()]
    spans += [(-1.0, 2.0), (duration_s - 2.0, duration_s + 1.0), (5.0, 5.0)]
    for start_s, end_s in spans:
        assert pauses.find_pauses_in_wav(
            wav, start_s, end_s, params=params
        ) == reference_find_pauses_in_wav(wav, start_s, end_s, params=params), (start_s, end_s)


def test_wav_pause_reads_keep_the_exact_sample_scale(tmp_path: Path) -> None:
    """Quiet stretches whose RMS is exactly the floor: a sample scale even 1 part in 32768 off
    (1/32767) moves them above it, so only the exact 16-bit scale finds these pauses."""
    quiet_amplitude, loud_amplitude = 256, 4096  # RMS exactly 2**-7 and 2**-3 of full scale
    second = np.ones(16_000, dtype="<i2")
    second[1::2] = -1
    pcm = np.concatenate(
        [second * (quiet_amplitude if i % 2 else loud_amplitude) for i in range(8)]
    )
    wav = tmp_path / "floor.wav"
    with wave.open(str(wav), "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(16_000)
        writer.writeframes(pcm.tobytes())
    params = PauseSnapParams(abs_floor_rms=quiet_amplitude / 32768, quiet_ratio=0.01)

    found = pauses.find_pauses_in_wav(wav, 0.0, 8.0, params=params)

    assert len(found) == 4
    assert found == reference_find_pauses_in_wav(wav, 0.0, 8.0, params=params)


def test_analyze_returns_the_same_result_as_the_replaced_code(
    dataset: tuple[Path, str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Ranked candidates (times, scores, order, sources, explanations), activity and warnings."""
    root, video_id = dataset
    lexicon = load_lexicon(LEXICON_PATH)

    def run(artifacts: Path) -> AnalysisResult:
        return analyze_vod(
            video_id,
            data_dir=root,
            artifacts_dir=artifacts,
            tools=IngestTools(),
            lexicon=lexicon,
            clock=lambda: NOW,
        )

    fast = run(tmp_path / "fast")
    with monkeypatch.context() as patch:
        use_reference_code(patch)
        slow = run(tmp_path / "slow")

    assert fast.candidates, "the planted highlights should rank"
    assert fast == slow
    assert fast.model_dump_json() == slow.model_dump_json()
