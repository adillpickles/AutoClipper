"""Edge cases of autoclipper.synthetic.dataset edge cases."""

import json
import logging
import shutil
from pathlib import Path

import pyarrow as pa
import pytest

from autoclipper import tables as table_schemas
from autoclipper.synthetic import OutputDirError, generate_dataset
from autoclipper.synthetic import dataset as dataset_module
from autoclipper.synthetic.dataset import MANIFEST


def _file_bytes(root: Path) -> dict[str, bytes]:
    return {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()}


def test_out_dir_that_is_a_file_is_rejected(tmp_path: Path) -> None:
    out = tmp_path / "out"
    out.write_text("not a directory", encoding="utf-8")

    with pytest.raises(OutputDirError, match="exists and is not a directory"):
        generate_dataset(out, seed=1)

    assert out.read_text(encoding="utf-8") == "not a directory"


@pytest.mark.parametrize(
    "manifest",
    [
        pytest.param([], id="not-an-object"),
        pytest.param({"generator": "someone-else", "files": []}, id="other-generator"),
        pytest.param({"generator": dataset_module.GENERATOR, "files": {}}, id="files-not-a-list"),
        pytest.param(
            {"generator": dataset_module.GENERATOR, "files": ["notes.txt"]},
            id="entry-not-an-object",
        ),
        pytest.param(
            {"generator": dataset_module.GENERATOR, "files": [{"path": 7}]},
            id="path-not-a-string",
        ),
    ],
)
def test_force_refuses_a_directory_whose_manifest_is_not_a_synthetic_dataset(
    tmp_path: Path, manifest: object
) -> None:
    out = tmp_path / "out"
    out.mkdir()
    (out / MANIFEST).write_text(json.dumps(manifest), encoding="utf-8")
    (out / "keep.txt").write_text("keep", encoding="utf-8")

    with pytest.raises(OutputDirError, match="aren't part of a synthetic dataset"):
        generate_dataset(out, seed=1, force=True)

    assert (out / "keep.txt").read_text(encoding="utf-8") == "keep"


def test_failed_swap_with_a_non_os_error_restores_the_earlier_dataset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out = generate_dataset(tmp_path / "out", seed=1).out_dir
    before = _file_bytes(out)
    real_rename = Path.rename

    def rename(self: Path, target: Path) -> Path:
        if self.name.endswith(".partial"):
            raise RuntimeError("unexpected rename failure")
        return real_rename(self, target)

    monkeypatch.setattr(Path, "rename", rename)
    with pytest.raises(RuntimeError, match="unexpected rename failure"):
        generate_dataset(out, seed=2, force=True)

    assert _file_bytes(out) == before
    assert sorted(p.name for p in tmp_path.iterdir()) == ["out"]


def test_replaced_dataset_still_succeeds_when_backup_cleanup_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    out = generate_dataset(tmp_path / "out", seed=1).out_dir
    real_rmtree = shutil.rmtree

    def failing_rmtree(path: str | Path, *, ignore_errors: bool = False) -> None:
        del ignore_errors
        if str(path).endswith(".old"):
            raise OSError("backup is busy")
        real_rmtree(path)

    monkeypatch.setattr(dataset_module.shutil, "rmtree", failing_rmtree)

    with caplog.at_level(logging.WARNING, logger=dataset_module.log.name):
        generate_dataset(out, seed=2, force=True)

    assert json.loads((out / MANIFEST).read_text(encoding="utf-8"))["seed"] == 2
    messages = [record.getMessage() for record in caplog.records]
    assert any("could not delete the replaced synthetic dataset" in text for text in messages)


def test_write_parquet_rejects_nulls_in_a_non_nullable_column(tmp_path: Path) -> None:
    table = pa.Table.from_pylist(
        [
            {
                "broadcaster_id": "1",
                "login": None,
                "display_name": "n",
                "broadcaster_type": "partner",
            }
        ],
        schema=table_schemas.BROADCASTERS,
    )
    path = tmp_path / "bad.parquet"

    with pytest.raises(ValueError, match=r"bad\.parquet: non-nullable column login has nulls"):
        dataset_module._write_parquet(table, path)  # pyright: ignore[reportPrivateUsage]

    assert not path.exists()
