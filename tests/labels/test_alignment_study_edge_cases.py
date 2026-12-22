import dataclasses
import json
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl
import pytest
import yaml

from autoclipper.eval.metrics import TOP_CLIPS
from autoclipper.features.chat import load_lexicon
from autoclipper.labels import alignment as al
from autoclipper.labels import alignment_study as study
from autoclipper.labels.alignment_study import StudyConfig, StudyError
from autoclipper.synthetic import generate_dataset

REPO = Path(__file__).resolve().parents[2]
LEXICON = REPO / "configs" / "lexicon.yaml"
CONFIG = REPO / "experiments" / "exp-001-chat-lag-alignment" / "config.yaml"


def small_config(**changes: Any) -> StudyConfig:  # noqa: ANN401 - StudyConfig field values.
    values: dict[str, Any] = {
        "bootstrap_resamples": 20,
        "null_draws": 3,
        "detrend_s": 61,
        "loud_event_quantile": 0.98,
    }
    values.update(changes)
    config = dataclasses.replace(StudyConfig.from_yaml(CONFIG), **values)
    config.check()
    return config


def config_data() -> dict[str, Any]:
    data = yaml.safe_load(CONFIG.read_text(encoding="utf-8"))
    assert isinstance(data, dict)
    return data


def write_config(tmp_path: Path, data: dict[str, Any]) -> Path:
    path = tmp_path / "config.yaml"
    path.write_text(yaml.safe_dump(data, sort_keys=False), encoding="utf-8")
    return path


@pytest.fixture(scope="module")
def pilot(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("study_cov") / "pilot"
    generate_dataset(root, seed=1, pilot=True)
    return root


@pytest.fixture(scope="module")
def vods(pilot: Path, tmp_path_factory: pytest.TempPathFactory) -> list[study.VodData]:
    ids = pl.read_parquet(pilot / "processed" / "vods.parquet")["video_id"].to_list()
    return study.load_collection(
        pilot, ids, lexicon=load_lexicon(LEXICON), cache_dir=tmp_path_factory.mktemp("cache")
    )


def test_config_rejects_non_mapping_sections_and_bad_ranges(tmp_path: Path) -> None:
    for section in ("spike", "loud_event", "sensitivity"):
        data = config_data()
        data[section] = 1
        with pytest.raises(StudyError, match="must be mappings"):
            StudyConfig.from_yaml(write_config(tmp_path, data))
    for pair in ([-30], "abc"):
        data = config_data()
        data["lag_range_s"] = pair
        with pytest.raises(StudyError, match="pair"):
            StudyConfig.from_yaml(write_config(tmp_path, data))
    nested = config_data()
    nested["spike"]["surprise"] = 1
    with pytest.raises(StudyError, match="unknown keys surprise"):
        StudyConfig.from_yaml(write_config(tmp_path, nested))


@pytest.mark.parametrize(
    ("section", "key", "value", "message"),
    [
        (None, "baseline_range_s", [-100, -30], "nest"),
        ("loud_event", "quantile", 0.0, "quantile"),
        ("loud_event", "suppress_s", -1, "must be >= 0"),
        ("spike", "window_s", 0.5, "whole multiples"),
        ("spike", "suppress_s", -1, "must be >= 0"),
        ("spike", "match_tolerance_s", -1, "must be >= 0"),
        (None, "padding_search_s", [-1, 60], "must be >= 0"),
    ],
    ids=[
        "baseline-outside-profile",
        "quantile-zero",
        "loud-suppress-negative",
        "window-too-small",
        "spike-suppress-negative",
        "tolerance-negative",
        "padding-negative",
    ],
)
def test_config_rejects_invalid_values(
    tmp_path: Path,
    section: str | None,
    key: str,
    value: object,
    message: str,
) -> None:
    data = config_data()
    if section is None:
        data[key] = value
    else:
        data[section][key] = value
    with pytest.raises(StudyError, match=message):
        StudyConfig.from_yaml(write_config(tmp_path, data))


@pytest.mark.parametrize("key", ["bootstrap_resamples", "null_draws", "detrend_s", "top_clips"])
def test_config_requires_positive_counts(tmp_path: Path, key: str) -> None:
    data = config_data()
    data[key] = 0
    with pytest.raises(StudyError, match="must be >= 1"):
        StudyConfig.from_yaml(write_config(tmp_path, data))


def test_config_defaults_for_optional_keys(tmp_path: Path) -> None:
    data = config_data()
    for key in ("exclude_video_ids", "top_clips", "padding_search_s"):
        data.pop(key)
    config = StudyConfig.from_yaml(write_config(tmp_path, data))
    assert config.exclude_video_ids == ()
    assert config.top_clips == TOP_CLIPS
    assert config.padding_search_s == (30.0, 60.0)


def test_snapshot_tables_skips_other_manifests_and_handles_generators(tmp_path: Path) -> None:
    clips_dir = tmp_path / "processed" / "clips"
    clips_dir.mkdir(parents=True)
    (clips_dir / "a.json").write_text("[]", encoding="utf-8")
    (clips_dir / "b.json").write_text(json.dumps({"snapshot_id": "b"}), encoding="utf-8")
    (clips_dir / "c.json").write_text(
        json.dumps({"video_id": "123", "snapshot_id": "c"}), encoding="utf-8"
    )
    (tmp_path / "manifest.json").write_text(json.dumps({"generator": "other"}), encoding="utf-8")
    per_vod, combined = study.snapshot_tables(tmp_path)
    assert per_vod == {"123": [clips_dir / "c.parquet"]}
    assert combined is None
    (tmp_path / "manifest.json").write_text(
        json.dumps({"generator": "autoclipper.synthetic", "clips_snapshot": {"snapshot_id": "s"}}),
        encoding="utf-8",
    )
    per_vod, combined = study.snapshot_tables(tmp_path)
    assert combined == clips_dir / "s.parquet"


def test_snapshot_for_reports_a_missing_table_file(tmp_path: Path) -> None:
    with pytest.raises(StudyError, match="no clip snapshot"):
        study._snapshot_for({"v": [tmp_path / "missing.parquet"]}, None, "v")  # pyright: ignore[reportPrivateUsage]


def test_load_collection_rejects_unknown_broadcaster_and_missing_chat(
    pilot: Path, tmp_path: Path
) -> None:
    root = tmp_path / "copy"
    for path in pilot.rglob("*"):
        if path.is_file():
            target = root / path.relative_to(pilot)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(path.read_bytes())
    vods_path = root / "processed" / "vods.parquet"
    original = vods_path.read_bytes()
    frame = pl.read_parquet(vods_path)
    frame.with_columns(
        pl.when(pl.col("video_id") == "9100000001")
        .then(pl.lit("9999999999"))
        .otherwise(pl.col("broadcaster_id"))
        .alias("broadcaster_id")
    ).write_parquet(vods_path)
    with pytest.raises(StudyError, match="isn't in the table"):
        study.load_collection(
            root, ["9100000001"], lexicon=load_lexicon(LEXICON), cache_dir=tmp_path / "c1"
        )
    vods_path.write_bytes(original)
    (root / "interim" / "chat" / "9100000001.parquet").unlink()
    with pytest.raises(StudyError, match=r"9100000001\.parquet is missing"):
        study.load_collection(
            root, ["9100000001"], lexicon=load_lexicon(LEXICON), cache_dir=tmp_path / "c2"
        )


def test_cached_series_rebuilds_on_corrupt_or_stale_metadata(
    pilot: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = tmp_path / "cache"
    lexicon = load_lexicon(LEXICON)
    first = study.load_collection(pilot, ["9100000001"], lexicon=lexicon, cache_dir=cache)[0]
    meta = cache / "9100000001.json"
    original = study.al.series_frame
    calls: list[int] = []

    def spy(*args: Any, **kwargs: Any) -> pl.DataFrame:  # noqa: ANN401 - forwarding args.
        calls.append(1)
        return original(*args, **kwargs)

    monkeypatch.setattr(study.al, "series_frame", spy)
    meta.write_text("not json", encoding="utf-8")
    second = study.load_collection(pilot, ["9100000001"], lexicon=lexicon, cache_dir=cache)[0]
    assert calls == [1]
    assert second.series.equals(first.series)
    meta.write_text(json.dumps({"wrong": True}), encoding="utf-8")
    third = study.load_collection(pilot, ["9100000001"], lexicon=lexicon, cache_dir=cache)[0]
    assert calls == [1, 1]
    assert third.series.equals(first.series)


def test_top_clips_break_view_ties_by_clip_id(vods: list[study.VodData]) -> None:
    ties = pl.DataFrame({"clip_id": ["b", "a"], "view_count": [5, 5]})
    vod = dataclasses.replace(vods[0], clips=ties)
    assert study.top_clips(vod, 2)["clip_id"].to_list() == ["a", "b"]


def test_run_study_with_constant_signals_has_no_loud_events(
    vods: list[study.VodData],
) -> None:
    vod = vods[0]
    n = max(1, int(vod.duration_s))
    starts = np.arange(n, dtype=np.float64)
    series = pl.DataFrame(
        {
            "video_id": [vod.video_id] * n,
            "start_s": starts,
            "end_s": starts + 1.0,
            "chat_count": np.zeros(n),
            "rms_max": np.zeros(n),
        },
        schema=al.SERIES_SCHEMA,
    )
    result = study.run_study([dataclasses.replace(vod, series=series)], small_config())
    delay = result.summary["chat_delay"]
    assert delay["shift_lag_s"] == 0
    assert delay["loud_event"]["all"] is None
    assert result.summary["profiles"]["chat"]["loud_event"]["all"]["all"] is None


def test_padding_rows_skips_clips_outside_the_searched_series(
    vods: list[study.VodData],
) -> None:
    vod = vods[0]
    n = 5
    starts = np.arange(n, dtype=np.float64)
    series = pl.DataFrame(
        {
            "video_id": [vod.video_id] * n,
            "start_s": starts,
            "end_s": starts + 1.0,
            "chat_count": np.zeros(n),
            "rms_max": np.zeros(n),
        },
        schema=al.SERIES_SCHEMA,
    )
    clips = pl.DataFrame(
        {
            "clip_id": ["c"],
            "view_count": [10],
            "vod_offset_s": [50.0],
            "duration_s": [10.0],
            "created_at": [vod.clips["created_at"][0]],
            "ended_at": [vod.clips["ended_at"][0]],
        }
    )
    replaced = dataclasses.replace(vod, series=series, clips=clips)
    measure = study._VodMeasure(  # pyright: ignore[reportPrivateUsage]
        video_id=replaced.video_id,
        login=replaced.login,
        lags=[],
        xcorr=np.zeros(0),
        profiles={},
        counts={},
        nulls={},
        chat=np.zeros(n),
    )
    assert (
        study._padding_rows(  # pyright: ignore[reportPrivateUsage]
            replaced, measure, lag_s=0, config=small_config()
        )
        == []
    )


def test_pooled_profiles_without_a_peak_or_baseline() -> None:
    config = small_config(
        profile_range_s=(-2, 2),
        lag_range_s=(0, 1),
        baseline_range_s=(-2, -1),
        smooth_s=1,
        bootstrap_resamples=5,
    )
    no_peak = study._pooled(  # pyright: ignore[reportPrivateUsage]
        np.array([[np.nan, np.nan, np.nan, np.nan, 5.0]]), None, config
    )
    assert no_peak.summary is None
    assert np.isnan(no_peak.mean[:4]).all()
    assert no_peak.mean[4] == 5.0
    assert np.isnan(no_peak.low[:4]).all()
    assert no_peak.low[4] == 5.0

    no_baseline_config = small_config(
        profile_range_s=(-2, 2),
        lag_range_s=(0, 1),
        baseline_range_s=(-2, -2),
        smooth_s=1,
        bootstrap_resamples=5,
    )
    no_baseline = study._pooled(  # pyright: ignore[reportPrivateUsage]
        np.array([[np.nan, np.nan, 5.0, 0.0, np.nan]]), None, no_baseline_config
    )
    assert no_baseline.summary is not None
    assert no_baseline.summary["peak_offset_s"] == 0
    assert no_baseline.summary["baseline_z"] is None
    assert no_baseline.summary["half_height_from_s"] is None
    assert no_baseline.summary["half_height_to_s"] is None

    below_baseline = study._pooled(  # pyright: ignore[reportPrivateUsage]
        np.array([[10.0, 10.0, 1.0, 0.0, np.nan]]), None, config
    )
    assert below_baseline.summary is not None
    assert below_baseline.summary["baseline_z"] == 10.0
    assert below_baseline.summary["peak_offset_s"] == 0
    assert below_baseline.summary["half_height_from_s"] is None

    no_height = study._pooled(  # pyright: ignore[reportPrivateUsage]
        np.array([[np.nan, np.nan, 5.0, 0.0, np.nan]]),
        np.full((1, 2, 5), np.nan),
        no_baseline_config,
    )
    assert no_height.summary is not None
    assert "chance_peak_height_p95_z" not in no_height.summary

    empty = study._pooled(  # pyright: ignore[reportPrivateUsage]
        np.zeros((0, len(config.offsets))), None, config
    )
    assert empty.summary is None
    assert np.isnan(empty.mean).all()


def test_padding_summary_shares_and_position_medians() -> None:
    def frame(rows: list[dict[str, float]]) -> pl.DataFrame:
        return pl.DataFrame(rows)

    base = {
        "clip_duration_s": 10.0,
        "loud_from_start_s": 2.0,
        "loud_from_end_s": -8.0,
        "chat_from_start_s": 2.0,
        "chat_from_end_s": -8.0,
        "loud_chance_before": 0.2,
        "loud_chance_inside": 0.6,
        "loud_chance_after": 0.2,
        "chat_chance_before": 0.2,
        "chat_chance_inside": 0.6,
        "chat_chance_after": 0.2,
    }
    inside = study._padding_summary(  # pyright: ignore[reportPrivateUsage]
        frame(
            [
                base,
                {
                    **base,
                    "clip_duration_s": 20.0,
                    "loud_from_start_s": 4.0,
                    "chat_from_start_s": 4.0,
                },
            ]
        )
    )
    assert inside is not None
    assert inside["n_clips"] == 2
    assert inside["loud"]["share_inside"] == 1.0
    assert inside["loud"]["share_before_start"] == 0.0
    assert inside["loud"]["share_after_end"] == 0.0
    assert inside["loud"]["inside_position_p50"] == pytest.approx(0.2)
    assert inside["loud"]["before_start_s_p50"] is None
    assert inside["loud"]["after_end_s_p50"] is None
    assert inside["chat"]["chance_share_inside"] == 0.6
    assert inside["chat"]["inside_position_p50"] == pytest.approx(0.2)

    outside = study._padding_summary(  # pyright: ignore[reportPrivateUsage]
        frame(
            [
                {
                    **base,
                    "loud_from_start_s": -5.0,
                    "loud_from_end_s": -15.0,
                    "chat_from_start_s": -5.0,
                    "chat_from_end_s": -15.0,
                },
                {
                    **base,
                    "loud_from_start_s": 25.0,
                    "loud_from_end_s": 5.0,
                    "chat_from_start_s": 25.0,
                    "chat_from_end_s": 5.0,
                },
            ]
        )
    )
    assert outside is not None
    assert outside["loud"]["share_inside"] == 0.0
    assert outside["loud"]["inside_position_p50"] is None
    assert outside["loud"]["before_start_s_p50"] == 5.0
    assert outside["loud"]["after_end_s_p50"] == 5.0
    assert outside["chat"]["after_end_s_p50"] == 5.0
    assert study._padding_summary(pl.DataFrame()) is None  # pyright: ignore[reportPrivateUsage]


def test_interval_helpers_handle_empty_inputs(vods: list[study.VodData]) -> None:
    config = small_config()
    assert study._quantiles(np.zeros(0)) is None  # pyright: ignore[reportPrivateUsage]
    assert study._median_interval([], config) is None  # pyright: ignore[reportPrivateUsage]
    assert study._interval([None, float("nan")], config) is None  # pyright: ignore[reportPrivateUsage]
    interval = study._interval([1.0, 3.0], config)  # pyright: ignore[reportPrivateUsage]
    assert interval is not None
    assert interval["n_vods"] == 2

    assert study.clip_timing([]) == {"n_live_clips": 0}
    vod = vods[0]
    empty = dataclasses.replace(vod, clips=vod.clips.head(0))
    assert study.clip_timing([empty]) == {"n_live_clips": 0}
    post = dataclasses.replace(
        vod,
        clips=vod.clips.with_columns(created_at=pl.col("ended_at") + pl.duration(days=1)),
    )
    timing = study.clip_timing([post])
    assert timing["n_live_clips"] == 0
    assert timing["n_post_stream_clips"] == post.clips.height
    assert timing["created_after_reported_start_s"] is None
    assert timing["created_after_reported_end_s"] is None
    assert timing["share_created_before_reported_end"] is None
    assert timing["share_created_before_reported_start"] is None
    assert timing["share_created_0_to_10s_after_reported_start"] is None
    assert timing["by_clip_length"]["30s"]["created_after_start_s_p50"] is None
    assert timing["by_clip_length"]["60s"]["n"] == 0
