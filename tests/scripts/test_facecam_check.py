"""scripts/facecam_check.py on hand-made labels and a fake framer: scoring, labels, report."""

import json
from pathlib import Path

import facecam_check as fc
import pytest
from typer.testing import CliRunner

CAM = (0.7, 0.0, 0.3, 0.3)
# The facecam pane's shape (1080x672) cut from all of CAM's height on a 16:9 frame.
PANE = (0.7144, 0.0, 0.2712, 0.3)


def write_labels(path: Path, clips: list[dict[str, object]], box: object = CAM) -> Path:
    path.write_text(json.dumps({"vods": {"1": {"facecam": box}}, "clips": clips}), encoding="utf-8")
    return path


def clip(states: str, **extra: object) -> dict[str, object]:
    base: dict[str, object] = {
        "source": "x.mp4",
        "video_id": "1",
        "start_s": 0.0,
        "end_s": 6.0,
        "states": states,
    }
    return base | extra


def test_label_times_sit_in_the_middle_of_equal_shares() -> None:
    assert fc.label_times(0.0, 6.0, 3) == pytest.approx([1.0, 3.0, 5.0])


@pytest.mark.parametrize(
    ("label", "predicted", "hit"),
    [
        pytest.param("F", fc.Prediction("F", PANE), True, id="the-webcam"),
        pytest.param("F", fc.Prediction("F", (0.8, 0.05, 0.15, 0.2)), False, id="part-of-it"),
        pytest.param("F", fc.Prediction("F", (0.0, 0.6, 0.3, 0.4)), False, id="elsewhere"),
        pytest.param("F", fc.Prediction("F"), False, id="no-region"),
        pytest.param("F", fc.Prediction("-"), False, id="missed"),
        pytest.param("C", fc.Prediction("C"), True, id="camera"),
        pytest.param("C", fc.Prediction("-"), False, id="camera-missed"),
        pytest.param("-", fc.Prediction("-"), True, id="neither"),
        pytest.param("-", fc.Prediction("F", CAM), False, id="forced-split"),
    ],
)
def test_a_hit_needs_the_right_framing(label: str, predicted: fc.Prediction, hit: bool) -> None:
    assert fc.is_hit(label, predicted, CAM) is hit


def test_a_pane_showing_a_band_or_a_piece_of_the_webcam_is_a_miss() -> None:
    band = (PANE[0], 0.05, PANE[2], PANE[3])  # runs 0.05 below the webcam
    piece = (0.85, 0.05, 0.12, 0.13)  # all inside, a small piece of it

    assert fc.is_hit("F", fc.Prediction("F", PANE), CAM)
    assert fc.inside_share(band, CAM) < fc.MIN_INSIDE
    assert not fc.is_hit("F", fc.Prediction("F", band), CAM)
    assert fc.inside_share(piece, CAM) == pytest.approx(1.0)
    assert not fc.is_hit("F", fc.Prediction("F", piece), CAM)


def test_labels_are_checked(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="only F, C and -"):
        fc.read_labels(write_labels(tmp_path / "a.json", [clip("FX")]))
    with pytest.raises(ValueError, match="no facecam box"):
        fc.read_labels(write_labels(tmp_path / "b.json", [clip("FF")], box=None))
    with pytest.raises(ValueError, match="4 fractions"):
        fc.read_labels(write_labels(tmp_path / "c.json", [clip("FF")], box=[0, 0, 2, 1]))

    own = fc.read_labels(
        write_labels(tmp_path / "d.json", [clip("FF", facecam=[0, 0.5, 0.2, 0.5])], box=None)
    )
    assert own.clips[0].facecam == (0.0, 0.5, 0.2, 0.5)


def test_the_check_counts_hits_per_label_in_order(tmp_path: Path) -> None:
    labels = fc.read_labels(
        write_labels(
            tmp_path / "labels.json",
            [clip("FFC"), clip("--", facecam=[0.0, 0.6, 0.3, 0.4])],
        )
    )
    seen: list[str] = []

    def framer(labelled: fc.LabelledClip, times: list[float]) -> list[fc.Prediction]:
        seen.append(labelled.states)
        if labelled.states == "FFC":
            return [fc.Prediction("F", CAM), fc.Prediction("-"), fc.Prediction("C")]
        return [fc.Prediction("-") for _ in times]

    report = fc.check(labels, framer, method="test")

    assert seen == ["FFC", "--"]
    assert (report.samples, report.hits) == (5, 4)
    assert report.by_label == {"F": (1, 2), "C": (1, 1), "-": (2, 2)}
    summary = report.to_json()
    assert summary["hit_rate"] == pytest.approx(0.8)
    assert "x.mp4" not in json.dumps(summary)  # counts only, no sources or IDs


def test_a_framer_that_skips_times_is_an_error(tmp_path: Path) -> None:
    labels = fc.read_labels(write_labels(tmp_path / "labels.json", [clip("FF")]))

    with pytest.raises(ValueError, match="predictions"):
        fc.check(labels, lambda *_: [fc.Prediction("F", CAM)], method="test")


def test_the_run_command_prints_rates_and_writes_a_summary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    labels = write_labels(tmp_path / "labels.json", [clip("FFF")])
    monkeypatch.setattr(
        fc, "after_framer", lambda _dir: lambda _clip, times: [fc.Prediction("F", CAM)] * 3
    )
    summary = tmp_path / "out" / "summary.json"

    result = CliRunner().invoke(
        fc.app,
        ["run", "--method", "after", "--labels", str(labels), "--summary", str(summary)],
    )

    assert result.exit_code == 0, result.output
    assert "hit rate: 100.0% (3/3)" in result.output
    assert json.loads(summary.read_text(encoding="utf-8"))["hits"] == 3


def test_an_unknown_method_is_refused(tmp_path: Path) -> None:
    labels = write_labels(tmp_path / "labels.json", [clip("F")])

    result = CliRunner().invoke(fc.app, ["run", "--method", "magic", "--labels", str(labels)])

    assert result.exit_code != 0
