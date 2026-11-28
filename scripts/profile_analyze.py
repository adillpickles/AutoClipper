"""Time `autoclipper analyze` per stage on an ingested data dir or a long synthetic VOD (#245).

Runs the real `analyze_vod` offline (every ingest step must already be done, so no client is
called) and prints the wall time of each stage it logs (ingest, windows, chat_features,
audio_features, scoring, candidates, explain, activity). With ``--profile`` it also prints the
top cProfile hot spots.

Without ``--data-dir`` it builds a long synthetic VOD in a temporary directory first: the
``autoclipper synth --seed 1`` dataset with its first VOD stretched to ``--hours`` of audio and
chat at ``--chat-rate`` messages per second, with planted bursts and viewer clips around them.

A data dir is read and written (the broadcaster cache): point ``--data-dir`` at a scratch copy,
never at the only copy of real data. The result JSON goes to a temporary directory.

Usage:
    uv run python scripts/profile_analyze.py                       # 5 h synthetic, ~100k msgs
    uv run python scripts/profile_analyze.py --hours 6 --chat-rate 8 --profile
    uv run python scripts/profile_analyze.py --data-dir /tmp/data-copy --video-id 2941757172
"""

import argparse
import cProfile
import json
import pstats
import tempfile
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
from profile_pipeline import _generate_chat_df, _generate_clips_df, _write_long_wav

import autoclipper.analyze as analyze_module
from autoclipper import tables
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.vod import IngestTools
from autoclipper.synthetic import generate_dataset

REPO = Path(__file__).resolve().parents[1]
LEXICON_PATH = REPO / "configs" / "lexicon.yaml"
SNAPSHOT_AT = "2026-10-10T12:00:00Z"


def build_long_vod(root: Path, *, hours: float, chat_rate: float, seed: int) -> str:
    """Write the synthetic dataset to `root` with its first VOD made `hours` long; its ID."""
    generate_dataset(root, seed=1)
    duration_s = hours * 3600.0
    vods_path = root / "processed" / "vods.parquet"
    vods = pq.read_table(vods_path, schema=tables.VODS).to_pylist()
    vod = vods[0]
    video_id, broadcaster_id = str(vod["video_id"]), str(vod["broadcaster_id"])
    vod["duration_s"] = duration_s
    vod["muted_segments"] = [{"offset_s": min(3600.0, duration_s / 2), "duration_s": 120.0}]
    pq.write_table(pa.Table.from_pylist(vods, schema=tables.VODS), vods_path)

    n_bursts = max(1, int(hours * 6))
    bursts = [round((i + 0.5) * (duration_s / n_bursts), 1) for i in range(n_bursts)]
    _write_long_wav(root / "interim" / "audio" / f"{video_id}.wav", duration_s, seed, bursts)
    chat = _generate_chat_df(video_id, duration_s, chat_rate, bursts, seed)
    chat.write_parquet(root / "interim" / "chat" / f"{video_id}.parquet")

    clips = _generate_clips_df(video_id, broadcaster_id, bursts, seed)
    snapshot_id = f"{video_id}-20261010T120000Z"
    parquet = root / "processed" / "clips" / f"{snapshot_id}.parquet"
    clips.write_parquet(parquet)
    manifest = {
        "snapshot_id": snapshot_id,
        "video_id": video_id,
        "broadcaster_id": broadcaster_id,
        "file": parquet.name,
        "capture_started_at": SNAPSHOT_AT,
        "capture_ended_at": SNAPSHOT_AT,
        "search_started_at": SNAPSHOT_AT,
        "search_ended_at": SNAPSHOT_AT,
        "n_ranges_queried": 1,
        "saturated_ranges": [],
        "complete": True,
        "n_clips": clips.height,
        "n_without_vod_offset": 0,
        "vod_created_at": SNAPSHOT_AT,
        "vod_age_days": 9.0,
        "mature": True,
        "stage_version": "1",
    }
    parquet.with_suffix(".json").write_text(json.dumps(manifest) + "\n", encoding="utf-8")
    print(f"synthetic VOD {video_id}: {hours:g} h, {chat.height:,} chat msgs, {clips.height} clips")
    return video_id


def run_analyze(data_dir: Path, video_id: str, out_dir: Path, *, profile: bool) -> None:
    """Run `analyze_vod` once and print each stage's wall time (and cProfile hot spots)."""
    stages: list[tuple[str, float]] = []
    original = analyze_module._timed

    def timed[T](stage: str, work: Callable[[], T]) -> T:
        started = time.perf_counter()
        result = work()
        stages.append((stage, time.perf_counter() - started))
        return result

    lexicon = load_lexicon(LEXICON_PATH)

    def work() -> object:
        return analyze_module.analyze_vod(
            video_id,
            data_dir=data_dir,
            artifacts_dir=out_dir,
            tools=IngestTools(),
            lexicon=lexicon,
            clock=lambda: datetime(2026, 11, 28, tzinfo=UTC),
        )

    profiler = cProfile.Profile() if profile else None
    analyze_module._timed = timed
    try:
        started = time.perf_counter()
        if profiler is not None:
            profiler.runcall(work)
        else:
            work()
        total = time.perf_counter() - started
    finally:
        analyze_module._timed = original

    print("=== Stage wall time ===")
    for stage, elapsed in stages:
        print(f"  {stage:<16} {elapsed:8.3f} s")
    print(f"  {'total':<16} {total:8.3f} s")
    if profiler is not None:
        print("\n=== Top cProfile hot spots (cumulative) ===")
        pstats.Stats(profiler).sort_stats("cumtime").print_stats(30)


def main() -> None:
    """Parse the arguments, build the synthetic VOD if needed, and time the analysis."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=None, help="An ingested data dir copy.")
    parser.add_argument("--video-id", default=None, help="The VOD to analyze in --data-dir.")
    parser.add_argument("--hours", type=float, default=5.0)
    parser.add_argument("--chat-rate", type=float, default=5.5, help="Background msgs/sec.")
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--profile", action="store_true")
    args = parser.parse_args()

    with tempfile.TemporaryDirectory(prefix="autoclipper-profile-analyze-") as tmp_name:
        tmp = Path(tmp_name)
        if args.data_dir is None:
            data_dir = tmp / "data"
            video_id = build_long_vod(
                data_dir, hours=args.hours, chat_rate=args.chat_rate, seed=args.seed
            )
        else:
            if args.video_id is None:
                raise SystemExit("--video-id is required with --data-dir")
            data_dir, video_id = args.data_dir, args.video_id
        run_analyze(data_dir, video_id, tmp / "artifacts", profile=args.profile)


if __name__ == "__main__":
    main()
