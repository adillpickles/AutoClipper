"""Tests for the text the analyze pipeline sends to the AI helper (#385)."""

from pathlib import Path

import pytest

from autoclipper import analyze as analyze_module
from autoclipper.analysis import Candidate
from autoclipper.analyze import _moment_texts
from autoclipper.export.captions import Word


class _FakeTranscriptCache:
    def __init__(self, words: list[Word]) -> None:
        self._words = words

    @classmethod
    def for_vod(
        cls,
        data_dir: Path,
        video_id: str,
        *,
        model_name: str,
        wav_path: Path | None = None,
        source_identity: object | None = None,
    ) -> "_FakeTranscriptCache":
        return cls(
            [
                Word("hey", 1.0, 1.2),
                Word("xqc", 1.3, 1.5),
                Word("here", 1.6, 1.9),
            ]
        )

    def get_words(self, start_s: float, end_s: float) -> list[Word] | None:
        return self._words


def test_cached_transcript_redacts_the_channels_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(analyze_module, "TranscriptCache", _FakeTranscriptCache)
    candidate = Candidate(
        candidate_id="c1",
        rank=1,
        score=0.5,
        start_s=0.0,
        end_s=5.0,
        source="viewer_clips",
        n_viewer_clips=1,
    )

    texts = _moment_texts(
        [candidate],
        None,
        data_dir=tmp_path,
        video_id="9000000100",
        audio_wav=tmp_path / "audio.wav",
        speech_model="base",
        names=("xqc",),
    )

    assert len(texts) == 1
    assert texts[0].transcript == "hey [streamer] here"
    assert "xqc" not in (texts[0].transcript or "")
