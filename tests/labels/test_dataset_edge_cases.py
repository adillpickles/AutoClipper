import json
from pathlib import Path

import polars as pl
import pytest

from autoclipper.labels import dataset as dataset_module
from autoclipper.labels.annotations import LABELS_SCHEMA
from autoclipper.labels.dataset import build_dataset
from autoclipper.labels.moments import MOMENTS_SCHEMA
from autoclipper.labels.splits import Fold
from autoclipper.labels.windows import WINDOWS_SCHEMA
from autoclipper.synthetic import generate_dataset

LEXICON = Path(__file__).resolve().parents[2] / "configs" / "lexicon.yaml"


@pytest.fixture
def pilot(tmp_path: Path) -> Path:
    root = tmp_path / "pilot"
    generate_dataset(root, seed=1, pilot=True)
    return root


def build(
    root: Path,
    version: str = "v1",
    snapshots: list[str] | None = None,
    vod_list: Path | None = None,
) -> dict:
    path = build_dataset(
        root,
        version=version,
        seed=42,
        lexicon_path=LEXICON,
        snapshot_ids=snapshots,
        vod_list_path=vod_list,
    )
    return json.loads(path.read_text(encoding="utf-8"))


def output(root: Path, name: str, version: str = "v1") -> pl.DataFrame:
    return pl.read_parquet(root / "processed" / "datasets" / version / f"{name}.parquet")


def ingest_manifests(root: Path) -> list[str]:
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    combined = root / "processed" / "clips" / "synthetic-seed-1.parquet"
    clips = pl.read_parquet(combined)
    ids = []
    for video_id in pl.read_parquet(root / "processed" / "vods.parquet")["video_id"]:
        snapshot_id = f"{video_id}-capture"
        path = combined.with_name(f"{snapshot_id}.parquet")
        clips.filter(pl.col("video_id") == video_id).write_parquet(path)
        path.with_suffix(".json").write_text(
            json.dumps(
                {
                    **manifest["clips_snapshot"],
                    "snapshot_id": snapshot_id,
                    "video_id": video_id,
                    "complete": True,
                }
            ),
            encoding="utf-8",
        )
        ids.append(snapshot_id)
    (root / "manifest.json").unlink()
    combined.unlink()
    return ids


def write_vod_list(root: Path, ids: list[str]) -> Path:
    path = root / "active-vods.txt"
    path.write_text("\n".join(ids) + "\n", encoding="utf-8")
    return path


def test_synthetic_build_accepts_its_explicit_snapshot(pilot: Path) -> None:
    manifest = json.loads((pilot / "manifest.json").read_text(encoding="utf-8"))
    snapshot_id = manifest["clips_snapshot"]["snapshot_id"]
    built = build(pilot, "explicit", snapshots=[snapshot_id])
    assert built["dataset_version"] == "explicit"
    assert output(pilot, "moments", "explicit").height > 0


def test_explicit_snapshot_ids_are_validated(pilot: Path) -> None:
    ids = ingest_manifests(pilot)
    assert ids
    with pytest.raises(ValueError, match="portable"):
        build(pilot, snapshots=["../bad"])


def test_selected_vod_list_requires_manifest_vod_identity(pilot: Path) -> None:
    ids = ingest_manifests(pilot)
    vods = pl.read_parquet(pilot / "processed" / "vods.parquet")
    selection = write_vod_list(pilot, vods["video_id"].to_list())
    bad = pilot / "processed" / "clips" / "bad.json"
    assert ids
    for content in ("[]", json.dumps({"video_id": "bad"})):
        bad.write_text(content, encoding="utf-8")
        with pytest.raises(ValueError, match="manifest must identify its VOD"):
            build(pilot, "checked", vod_list=selection)
        assert not (pilot / "processed" / "datasets" / "checked").exists()


def test_missing_vods_column_is_an_invalid_table(pilot: Path) -> None:
    path = pilot / "processed" / "vods.parquet"
    pl.read_parquet(path).drop("title").write_parquet(path)
    with pytest.raises(ValueError, match="invalid table"):
        build(pilot)


def test_check_wav_duration_rejects_unreadable_and_zero_rate_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    corrupt = tmp_path / "corrupt.wav"
    corrupt.write_bytes(b"not a wav file")
    with pytest.raises(ValueError, match="cannot read WAV duration"):
        dataset_module._check_wav_duration(corrupt, 10.0)  # pyright: ignore[reportPrivateUsage]

    class FakeReader:
        def __enter__(self) -> "FakeReader":
            return self

        def __exit__(self, *args: object) -> bool:
            return False

        def getframerate(self) -> int:
            return 0

        def getnframes(self) -> int:
            return 100

    def fake_open(*_args: object, **_kwargs: object) -> FakeReader:
        return FakeReader()

    monkeypatch.setattr(dataset_module.wave, "open", fake_open)
    with pytest.raises(ValueError, match="invalid WAV sample rate"):
        dataset_module._check_wav_duration(corrupt, 10.0)  # pyright: ignore[reportPrivateUsage]


def test_quality_handles_zero_hours_empty_labels_and_chat() -> None:
    vods = pl.DataFrame({"video_id": ["v"], "broadcaster_id": ["b"], "duration_s": [0.0]})
    outputs = {
        "window_labels": LABELS_SCHEMA.to_frame(),
        "moments": MOMENTS_SCHEMA.to_frame(),
        "windows": WINDOWS_SCHEMA.to_frame(),
        "features_chat": pl.DataFrame({"chat_msg_rate": pl.Series([], dtype=pl.Float64)}),
    }
    folds: list[Fold] = [{"train": ["b"], "val": [], "test": []}]
    quality = dataset_module._quality(vods, outputs, [], folds, seed=1)  # pyright: ignore[reportPrivateUsage]
    assert quality["null_offset_fraction"] is None
    assert quality["null_offset_alert"] is False
    assert quality["moments_per_channel"] == [
        {"broadcaster_id": "b", "moments": 0, "vod_hours": 0.0, "moments_per_hour": None}
    ]
    assert quality["moment_lengths_s"] == {
        "count": 0,
        "min": None,
        "median": None,
        "max": None,
        "over_90_s": 0,
    }
    assert quality["chat_coverage_fraction"] is None
    assert quality["positive_rates_by_fold"][0]["train"]["positive_rate"] is None
    assert quality["manual_review"]["samples"] == {"positive": [], "confident_negative": []}


def test_publish_failure_before_rename_cleans_staging(tmp_path: Path) -> None:
    out = tmp_path / "processed" / "datasets" / "v-fail"
    split_path = tmp_path / "splits" / "v-fail.json"
    outputs: dict[str, pl.DataFrame] = {"vods": pl.DataFrame({"video_id": ["v1"]})}
    with pytest.raises(TypeError):
        dataset_module._publish(  # pyright: ignore[reportPrivateUsage]
            out, split_path, outputs, {"quality": {"bad": object()}}
        )
    assert not out.exists()
    assert not split_path.exists()
    assert list(out.parent.glob(".v-fail-*")) == []


def test_publish_refuses_an_existing_split_file(tmp_path: Path) -> None:
    out = tmp_path / "processed" / "datasets" / "v-split"
    split_path = tmp_path / "splits" / "v-split.json"
    split_path.parent.mkdir(parents=True)
    split_path.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match="already exists"):
        dataset_module._publish(  # pyright: ignore[reportPrivateUsage]
            out,
            split_path,
            {"vods": pl.DataFrame({"video_id": ["v1"]})},
            {"quality": {}},
        )
    assert split_path.read_text(encoding="utf-8") == "{}"
    assert not out.exists()
    assert list(out.parent.glob(".v-split-*")) == []
