"""scripts/chat_coverage.py on hand-made chat tables (#240): counts only, exit 1 on a gappy one."""

from pathlib import Path

import chat_coverage as cc
import polars as pl
from typer.testing import CliRunner

SECRET_TEXT = "a message nobody should see"


def write_chat(data_dir: Path, video_id: str, offsets: list[float]) -> None:
    path = data_dir / "interim" / "chat" / f"{video_id}.parquet"
    path.parent.mkdir(parents=True, exist_ok=True)
    pl.DataFrame(
        {
            "video_id": [video_id] * len(offsets),
            "offset_s": offsets,
            "user_hash": ["a" * 64] * len(offsets),
            "text": [SECRET_TEXT] * len(offsets),
        }
    ).write_parquet(path)


def write_vods(data_dir: Path, durations: dict[str, float]) -> None:
    path = data_dir / "processed" / "vods.parquet"
    path.parent.mkdir(parents=True, exist_ok=True)
    pl.DataFrame(
        {"video_id": list(durations), "duration_s": list(durations.values())}
    ).write_parquet(path)


def test_reports_each_replay_and_flags_the_gappy_one(tmp_path: Path) -> None:
    whole = [i * 2.0 for i in range(1800)]  # an hour, a message every 2 s
    gappy = [i * 1.0 for i in range(300)] + [3000.0 + i for i in range(600)]
    write_chat(tmp_path, "111", whole)
    write_chat(tmp_path, "222", gappy)
    write_chat(tmp_path, "333", [10.0, 20.0, 1500.0])  # no vods row: length from the last message
    write_vods(tmp_path, {"111": 3600.0, "222": 3600.0})

    result = CliRunner().invoke(cc.app, ["--data-dir", str(tmp_path)])

    assert result.exit_code == 1, result.output
    lines = {line.split()[0]: line for line in result.output.splitlines()}
    assert "12/12" in lines["111"]
    assert " ok " in lines["111"]
    assert "3/12" in lines["222"]
    assert "PARTLY MISSING" in lines["222"]
    assert "5-50 min" in lines["222"]
    assert "~" in lines["333"]
    assert "3 replays, 1 partly missing." in result.output
    assert SECRET_TEXT not in result.output
    assert "a" * 64 not in result.output


def test_a_directory_without_chat_says_so(tmp_path: Path) -> None:
    result = CliRunner().invoke(cc.app, ["--data-dir", str(tmp_path)])

    assert result.exit_code == 0
    assert "No chat files" in result.output
