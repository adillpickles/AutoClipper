"""Build the reaction and sound-event feature tables for a built dataset (#371).

A frozen dataset holds ``features_chat`` and ``features_audio``. The ``reactions`` and
``sound_events`` families (`autoclipper.features.reactions`,
`autoclipper.features.sound_events`) came later, so they are built next to it, from the same
chat replays and normalized audio the dataset was built from:

    <data-dir>/processed/features_extra/<dataset-version>/features_reactions.parquet
    <data-dir>/processed/features_extra/<dataset-version>/features_sound_events.parquet

Only the VODs of the saved fold's training and validation streamers are built. The test
streamer's windows, chat and audio are never opened: the VODs are chosen first
(`autoclipper.labels.allowed`), and only their chat and audio files are read. Sound events need
the optional ``audio-events`` extra (``uv sync --extra captions --extra audio-events``) and
download the 16 MB YAMNet model once. Each VOD's raw event probabilities are cached under
``audio_events/`` in the output folder, so a rerun doesn't run the detector again.

The detector's last decimals depend on its thread count (about 1e-6 in a probability), and the
percentile columns turn that into small rank changes a model can react to. So the thread count
is pinned (`DETECTOR_THREADS`) rather than left to the machine: the same audio, package versions
and CPU then give the same table.
"""

import argparse
import json
import logging
from collections.abc import Sequence
from pathlib import Path
from typing import Final

import polars as pl

from autoclipper.features.audio_events import (
    AUDIO_EVENTS_FEATURE_VERSION,
    AudioEventDetector,
    YamnetEventDetector,
    compute_audio_event_features,
    default_cache_dir,
)
from autoclipper.features.chat import load_lexicon
from autoclipper.features.reactions import compute_reaction_features
from autoclipper.features.sound_events import compute_sound_event_features
from autoclipper.labels.allowed import allowed_video_ids, read_allowed
from autoclipper.labels.splits import validate_version
from autoclipper.models.train import EXTRA_TABLES, extra_features_dir

log = logging.getLogger(__name__)

DETECTOR_THREADS: Final = 6
"""CPU threads the sound-event detector runs on: the value exp-008's tables were built with."""


def build(
    data_dir: Path,
    dataset_version: str,
    *,
    fold: int,
    chat_dir: Path,
    audio_dir: Path | None,
    lexicon_path: Path,
    model_cache: Path | None = None,
    threads: int = DETECTOR_THREADS,
    detector: AudioEventDetector | None = None,
) -> Path:
    """Write the extra feature tables and return their folder.

    Args:
        data_dir: The data root holding ``splits/`` and ``processed/datasets/``.
        dataset_version: The built dataset.
        fold: The saved fold whose test streamer is left out.
        chat_dir: Folder of ``<video_id>.parquet`` chat replays (``chat_messages`` rows).
        audio_dir: Folder of ``<video_id>.wav`` normalized audio; None skips the sound events.
        lexicon_path: The lexicon the dataset's chat features were built with.
        model_cache: Where the YAMNet model is cached.
        threads: CPU threads for the detector. Another value changes the table's last
            decimals; 0 lets the detector choose, which depends on the machine.
        detector: A ready detector, for tests.

    Raises:
        ValueError: The dataset, a VOD's chat or a VOD's audio is missing.
    """
    validate_version(dataset_version)
    data_dir = data_dir.resolve()
    manifest = json.loads(
        (data_dir / "splits" / f"{dataset_version}.json").read_text(encoding="utf-8")
    )
    saved = manifest["folds"][fold]
    directory = data_dir / "processed" / "datasets" / dataset_version
    video_ids = allowed_video_ids(directory, saved["train"] + saved["val"])
    windows = read_allowed(directory / "windows.parquet", video_ids)
    out = extra_features_dir(data_dir, dataset_version)
    out.mkdir(parents=True, exist_ok=True)
    lexicon = load_lexicon(lexicon_path)

    reactions: list[pl.DataFrame] = []
    sounds: list[pl.DataFrame] = []
    for done, video_id in enumerate(video_ids, start=1):
        vod_windows = windows.filter(pl.col("video_id") == video_id)
        chat_path = chat_dir / f"{video_id}.parquet"
        if not chat_path.is_file():
            raise ValueError(f"no chat replay for a chosen VOD in {chat_dir}")
        reactions.append(
            compute_reaction_features(vod_windows, pl.read_parquet(chat_path), lexicon=lexicon)
        )
        if audio_dir is not None:
            sounds.append(
                compute_sound_event_features(
                    vod_windows,
                    _events(vod_windows, video_id, audio_dir, out, model_cache, threads, detector),
                )
            )
        log.info("built vod %d of %d windows=%d", done, len(video_ids), vod_windows.height)

    _write(pl.concat(reactions), out / f"{EXTRA_TABLES['reactions']}.parquet")
    if audio_dir is not None:
        _write(pl.concat(sounds), out / f"{EXTRA_TABLES['sound_events']}.parquet")
    return out


def _events(
    windows: pl.DataFrame,
    video_id: str,
    audio_dir: Path,
    out: Path,
    model_cache: Path | None,
    threads: int,
    detector: AudioEventDetector | None,
) -> pl.DataFrame:
    """A VOD's raw event probabilities per window, from the cache or the detector."""
    cache = out / "audio_events" / f"{video_id}.parquet"
    if cache.is_file():
        cached = pl.read_parquet(cache)
        same = cached["window_id"].to_list() == windows["window_id"].to_list()
        if same and set(cached["feature_version"]) <= {AUDIO_EVENTS_FEATURE_VERSION}:
            return cached
    wav = audio_dir / f"{video_id}.wav"
    if not wav.is_file():
        raise ValueError(f"no normalized audio for a chosen VOD in {audio_dir}")
    events = compute_audio_event_features(
        windows,
        wav,
        detector=detector
        or YamnetEventDetector(
            cache_dir=model_cache or default_cache_dir(), intra_op_num_threads=threads
        ),
    )
    _write(events, cache)
    return events


def _write(frame: pl.DataFrame, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_suffix(".partial")
    frame.write_parquet(partial)
    partial.replace(path)


def main(argv: Sequence[str] | None = None) -> None:
    """Build the extra feature tables of one dataset version."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--dataset-version", required=True)
    parser.add_argument("--fold", type=int, default=0)
    parser.add_argument("--chat-dir", required=True, type=Path)
    parser.add_argument("--audio-dir", type=Path, help="Omit to build the reactions only.")
    parser.add_argument("--lexicon", type=Path, default=Path("configs/lexicon.yaml"))
    parser.add_argument("--model-cache", type=Path)
    parser.add_argument(
        "--threads",
        type=int,
        default=DETECTOR_THREADS,
        help="Detector CPU threads. Keep the default to reproduce a recorded table.",
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        out = build(
            args.data_dir,
            args.dataset_version,
            fold=args.fold,
            chat_dir=args.chat_dir,
            audio_dir=args.audio_dir,
            lexicon_path=args.lexicon,
            model_cache=args.model_cache,
            threads=args.threads,
        )
    except (OSError, ValueError, KeyError, IndexError, pl.exceptions.PolarsError) as exc:
        parser.exit(1, f"{exc}\n")
    print(out)


if __name__ == "__main__":
    main()
