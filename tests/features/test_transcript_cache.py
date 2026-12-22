"""Tests for the per-VOD, per-span transcript cache (#64)."""

import hashlib
import json
import logging
from pathlib import Path

import pytest

from autoclipper.export.captions import Word
from autoclipper.features import transcript_cache
from autoclipper.features.transcript_cache import (
    TranscriptCache,
    cache_file_path,
    compute_source_key,
    file_source_identity,
    find_cache_for_media,
    resolve_vod_audio_identity,
    slice_words_for_interval,
    transcripts_root,
)
from autoclipper.ingest.media import normalized_audio_path
from autoclipper.ingest.vod import _local_file_identity, audio_source_path


def _write_bytes(path: Path, data: bytes) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def test_file_source_identity_matches_ingest_local_file_identity(tmp_path: Path) -> None:
    small = _write_bytes(tmp_path / "small.mp4", b"hello-vod-bytes" * 100)
    large = _write_bytes(tmp_path / "large.mp4", b"A" * 80_000 + b"B" * 80_000 + b"C" * 80_000)

    assert file_source_identity(small, kind="local_file") == _local_file_identity(small)
    assert file_source_identity(large, kind="local_file") == _local_file_identity(large)


def test_cache_persists_spans_and_reuses_tightest_covering_span(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    wav = _write_bytes(normalized_audio_path(data_dir, "9000000001"), b"fake-wav-content")

    cache = TranscriptCache.for_vod(data_dir, "9000000001", model_name="base", wav_path=wav)
    assert cache.get_span(10.0, 40.0) is None

    # Store a wide padded span [8.0, 42.0] and a narrower span [15.0, 25.0] inside a separate run
    # (note: adding a wider span after a narrower span compacts the narrower one; adding narrower
    # after wider keeps both and selects the tightest covering span).
    cache.put_span(
        8.0,
        42.0,
        [
            Word("before", 8.5, 9.2),
            Word("No", 10.2, 10.5),
            Word("way!", 10.6, 11.1),
            Word("after", 40.5, 41.2),
        ],
    )
    cache.put_span(
        9.5,
        35.0,
        [
            Word("No", 10.2, 10.5),
            Word("way!", 10.6, 11.1),
        ],
    )

    reloaded = TranscriptCache.for_vod(data_dir, "9000000001", model_name="base", wav_path=wav)
    span = reloaded.get_span(10.0, 30.0)
    assert span is not None
    assert (span.start_s, span.end_s) == (9.5, 35.0)

    # Query extending to 40 s falls back to the wider span [8.0, 42.0].
    wider = reloaded.get_span(10.0, 40.0)
    assert wider is not None
    assert (wider.start_s, wider.end_s) == (8.0, 42.0)

    # Clip-relative words shift by start_s and exclude words outside [10.0, 40.0].
    clip_words = reloaded.get_clip_words(10.0, 40.0)
    assert clip_words is not None
    assert [w.text for w in clip_words] == ["No", "way!"]
    assert clip_words[0].start_s == pytest.approx(0.2)
    assert clip_words[1].end_s == pytest.approx(1.1)

    # Uncovered interval misses cleanly.
    assert reloaded.get_clip_words(5.0, 40.0) is None
    assert reloaded.get_clip_words(10.0, 45.0) is None


def test_cache_invalidation_on_audio_source_and_model_changes(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    video_id = "9000000001"
    wav = _write_bytes(normalized_audio_path(data_dir, video_id), b"downloaded-audio-v1")
    sidecar = audio_source_path(data_dir, video_id)

    # 1. Downloaded audio (no sidecar) with model "base".
    c_dl = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)
    c_dl.put_span(0.0, 30.0, [Word("downloaded", 5.0, 5.5)])
    assert c_dl.get_words(2.0, 28.0) is not None

    # 2. Different model name misses.
    c_small = TranscriptCache.for_vod(data_dir, video_id, model_name="small", wav_path=wav)
    assert c_small.get_words(2.0, 28.0) is None

    # 3. Replacing the downloaded WAV invalidates the wav_file identity.
    wav.write_bytes(b"downloaded-audio-v2-different-length")
    c_dl2 = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)
    assert c_dl2.source_key != c_dl.source_key
    assert c_dl2.get_words(2.0, 28.0) is None

    # 4. Switching to a local media file (.source.json written by #138) invalidates the cache.
    local_a = _write_bytes(tmp_path / "vod_a.mp4", b"local-video-A")
    sidecar.write_text(json.dumps(_local_file_identity(local_a)), encoding="utf-8")
    c_local_a = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)
    assert c_local_a.source_key != c_dl2.source_key
    assert c_local_a.get_words(2.0, 28.0) is None
    c_local_a.put_span(0.0, 30.0, [Word("localA", 5.0, 5.5)])

    # 5. Swapping to local file B invalidates the cache.
    local_b = _write_bytes(tmp_path / "vod_b.mp4", b"local-video-B-longer")
    sidecar.write_text(json.dumps(_local_file_identity(local_b)), encoding="utf-8")
    c_local_b = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)
    assert c_local_b.source_key != c_local_a.source_key
    assert c_local_b.get_words(2.0, 28.0) is None

    # 6. Deleting sidecar (back to downloaded audio) invalidates local_b cache.
    sidecar.unlink()
    c_back = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)
    assert c_back.source_key == c_dl2.source_key
    assert c_back.get_words(2.0, 28.0) is None


def test_find_cache_for_media_matches_local_source_and_invalidates_on_edit(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    video_id = "9000000002"
    wav = _write_bytes(normalized_audio_path(data_dir, video_id), b"wav-bytes")
    video = _write_bytes(tmp_path / "vod.mp4", b"video-bytes-v1")
    audio_source_path(data_dir, video_id).write_text(
        json.dumps(_local_file_identity(video)), encoding="utf-8"
    )

    cache = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)
    cache.put_span(10.0, 40.0, [Word("clutch!", 15.0, 15.5)])

    found = find_cache_for_media(data_dir, video, model_name="base")
    assert found is not None
    words = found.get_clip_words(12.0, 38.0)
    assert words == [Word("clutch!", 3.0, 3.5)]

    # Different model name does not match.
    assert find_cache_for_media(data_dir, video, model_name="tiny") is None

    # Editing the video file changes its identity -> cache miss.
    video.write_bytes(b"video-bytes-v2-edited")
    assert find_cache_for_media(data_dir, video, model_name="base") is None


def test_corrupt_sidecar_and_corrupt_cache_file_do_not_crash(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    video_id = "9000000003"
    wav = _write_bytes(normalized_audio_path(data_dir, video_id), b"wav-bytes")
    audio_source_path(data_dir, video_id).write_text("{not valid json", encoding="utf-8")

    # Falls back to WAV fingerprint instead of crashing.
    identity = resolve_vod_audio_identity(data_dir, video_id, wav_path=wav)
    assert identity["kind"] == "wav_file"

    cache = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)
    cache.path.parent.mkdir(parents=True, exist_ok=True)
    cache.path.write_text("corrupt json!!!", encoding="utf-8")
    assert cache.get_span(0.0, 10.0) is None
    assert compute_source_key(identity) == cache.source_key


def test_slice_words_for_interval_uses_midpoint_and_clamps_edges() -> None:
    words = [
        Word("mostly_before", 9.0, 10.2),  # midpoint 9.6 -> excluded
        Word("mostly_inside", 9.8, 10.6),  # midpoint 10.2 -> included, clamped to [10.0, 10.6]
        Word("middle", 12.0, 12.5),
        Word("mostly_after", 19.9, 21.0),  # midpoint 20.45 -> excluded
    ]

    sliced = slice_words_for_interval(words, 10.0, 20.0, clip_relative=True)

    assert [w.text for w in sliced] == ["mostly_inside", "middle"]
    assert sliced[0].start_s == pytest.approx(0.0)
    assert sliced[0].end_s == pytest.approx(0.6)
    assert sliced[1].start_s == pytest.approx(2.0)
    assert sliced[1].end_s == pytest.approx(2.5)


def test_cache_file_path_rejects_empty_model_and_sanitizes_unsafe_names(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    video_id = "9000000004"
    source_key = "a" * 64

    with pytest.raises(ValueError, match="model_name must be non-empty"):
        cache_file_path(data_dir, video_id, "   ", source_key)
    with pytest.raises(ValueError, match="model_name must be non-empty"):
        TranscriptCache(
            data_dir=data_dir,
            video_id=video_id,
            model_name=" \t",
            source_identity={"kind": "test"},
        )

    assert cache_file_path(data_dir, video_id, "base", source_key).name == (
        f"base_{source_key[:16]}.json"
    )

    unsafe = "../models/whisper large-v3!"
    unsafe_suffix = hashlib.sha256(unsafe.encode("utf-8")).hexdigest()[:8]
    unsafe_path = cache_file_path(data_dir, video_id, unsafe, source_key)
    assert unsafe_path.name == f"models_whisper_large-v3-{unsafe_suffix}_{source_key[:16]}.json"

    long_name = "x" * 80
    long_suffix = hashlib.sha256(long_name.encode("utf-8")).hexdigest()[:8]
    assert cache_file_path(data_dir, video_id, long_name, source_key).name == (
        f"{'x' * 40}-{long_suffix}_{source_key[:16]}.json"
    )

    for dotted in (".", ".."):
        suffix = hashlib.sha256(dotted.encode("utf-8")).hexdigest()[:8]
        assert cache_file_path(data_dir, video_id, dotted, source_key).name == (
            f"model-{suffix}_{source_key[:16]}.json"
        )


def test_resolve_vod_audio_identity_malformed_sidecar_and_missing_wav(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    data_dir = tmp_path / "data"
    video_id = "9000000005"
    wav = _write_bytes(normalized_audio_path(data_dir, video_id), b"wav-bytes")
    sidecar = audio_source_path(data_dir, video_id)
    sidecar.parent.mkdir(parents=True, exist_ok=True)

    with caplog.at_level(logging.WARNING, logger="autoclipper.features.transcript_cache"):
        for payload in ("{}", "[]", '"just text"'):
            sidecar.write_text(payload, encoding="utf-8")
            identity = resolve_vod_audio_identity(data_dir, video_id, wav_path=wav)
            assert identity["kind"] == "wav_file"
    malformed = [r.getMessage() for r in caplog.records if "malformed" in r.getMessage()]
    assert len(malformed) == 3

    with pytest.raises(FileNotFoundError, match="normalized audio WAV not found"):
        resolve_vod_audio_identity(data_dir, "9000000006", wav_path=tmp_path / "missing.wav")


def test_put_span_and_slice_words_filter_invalid_words(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    video_id = "9000000007"
    wav = _write_bytes(normalized_audio_path(data_dir, video_id), b"wav-bytes")
    cache = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)
    assert cache.spans() == ()

    stored = cache.put_span(
        5.0,
        15.0,
        [
            Word("   ", 6.0, 7.0),
            Word("nan", float("nan"), 7.0),
            Word("inf", 7.0, float("inf")),
            Word("reversed", 9.0, 8.0),
            Word(" inside ", 8.0, 9.0),
        ],
    )
    assert stored.words == (Word("inside", 8.0, 9.0),)
    assert cache.spans() == (stored,)

    for start_s, end_s in ((5.0, 5.0), (10.0, 5.0), (float("nan"), 5.0), (0.0, float("inf"))):
        with pytest.raises(ValueError, match="invalid interval"):
            slice_words_for_interval([Word("x", 1.0, 2.0)], start_s, end_s)

    words = [
        Word("", 10.0, 11.0),
        Word("nan", float("nan"), 11.0),
        Word("inf", 10.0, float("inf")),
        Word("reversed", 12.0, 11.0),
        Word("zero_at_end", 20.0, 20.0),
        Word("touching_end", 19.5, 20.0),
        Word("ok", 12.0, 13.0),
    ]
    sliced = slice_words_for_interval(words, 10.0, 20.0)
    assert [w.text for w in sliced] == ["ok", "touching_end"]


def test_cache_rejects_non_finite_queries_and_invalid_spans(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    video_id = "9000000008"
    wav = _write_bytes(normalized_audio_path(data_dir, video_id), b"wav-bytes")
    cache = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)

    assert cache.get_span(float("nan"), 10.0) is None
    assert cache.get_span(10.0, 10.0) is None
    assert cache.get_words(float("inf"), 5.0) is None
    assert cache.get_clip_words(15.0, 5.0) is None

    for start_s, end_s in (
        (-1.0, 5.0),
        (5.0, 5.0),
        (1.0, float("inf")),
        (float("nan"), 5.0),
    ):
        with pytest.raises(ValueError, match="span must satisfy 0 <= start_s < end_s"):
            cache.put_span(start_s, end_s, [Word("x", 0.5, 1.0)])
    assert cache.spans() == ()
    assert not cache.path.exists()


def test_cache_refresh_logs_unreadable_path_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    data_dir = tmp_path / "data"
    video_id = "9000000009"
    wav = _write_bytes(normalized_audio_path(data_dir, video_id), b"wav-bytes")
    cache = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)
    original_stat = Path.stat

    def failing_stat(self: Path, *, follow_symlinks: bool = True) -> object:
        if self == cache.path:
            raise PermissionError("denied")
        return original_stat(self, follow_symlinks=follow_symlinks)

    monkeypatch.setattr(Path, "stat", failing_stat)
    with caplog.at_level(logging.WARNING, logger="autoclipper.features.transcript_cache"):
        assert cache.spans() == ()
    assert any("transcript cache unreadable" in record.getMessage() for record in caplog.records)


def test_cache_write_failure_removes_temp_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    video_id = "9000000010"
    wav = _write_bytes(normalized_audio_path(data_dir, video_id), b"wav-bytes")
    cache = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)

    def fail_replace(src: Path, dst: Path) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(transcript_cache, "replace_with_retry", fail_replace)
    with pytest.raises(OSError, match="disk full"):
        cache.put_span(0.0, 10.0, [Word("hello", 1.0, 2.0)])
    assert not cache.path.exists()
    assert list(cache.path.parent.iterdir()) == []


def test_load_cache_file_rejects_malformed_payload_shapes(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    data_dir = tmp_path / "data"
    video_id = "9000000011"
    wav = _write_bytes(normalized_audio_path(data_dir, video_id), b"wav-bytes")
    base = TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)
    base.put_span(0.0, 10.0, [Word("hello", 1.0, 1.5)])
    valid_payload = json.loads(base.path.read_text(encoding="utf-8"))

    def fresh_cache() -> TranscriptCache:
        return TranscriptCache.for_vod(data_dir, video_id, model_name="base", wav_path=wav)

    def write_payload(payload: object) -> None:
        base.path.write_text(json.dumps(payload), encoding="utf-8")

    with caplog.at_level(logging.INFO, logger="autoclipper.features.transcript_cache"):
        write_payload([])
        assert fresh_cache().spans() == ()

        payload = json.loads(json.dumps(valid_payload))
        payload["schema_version"] = 999
        write_payload(payload)
        assert fresh_cache().spans() == ()

        for key, value in (
            ("video_id", "9000000099"),
            ("model_name", "tiny"),
            ("source_key", "0" * 64),
            ("source_identity", {"kind": "other"}),
        ):
            payload = json.loads(json.dumps(valid_payload))
            payload[key] = value
            write_payload(payload)
            assert fresh_cache().spans() == ()

        payload = json.loads(json.dumps(valid_payload))
        payload["spans"] = {}
        write_payload(payload)
        assert fresh_cache().spans() == ()

        payload = json.loads(json.dumps(valid_payload))
        payload["spans"] = [
            "not a mapping",
            {"start_s": True, "end_s": 5.0, "words": []},
            {"start_s": 0.0, "end_s": True, "words": []},
            {"start_s": "0", "end_s": 5.0, "words": []},
            {"start_s": 0.0, "end_s": "5", "words": []},
            {"start_s": 0.0, "end_s": 5.0, "words": "not a list"},
            {"end_s": 5.0, "words": []},
            {"start_s": 5.0, "end_s": 5.0, "words": []},
            {"start_s": -1.0, "end_s": 5.0, "words": []},
            {
                "start_s": 2.0,
                "end_s": 8.0,
                "words": [
                    "not a mapping",
                    {"text": 123, "start_s": 2.0, "end_s": 2.5},
                    {"text": "bool_start", "start_s": True, "end_s": 2.5},
                    {"text": "bool_end", "start_s": 2.0, "end_s": False},
                    {"text": "str_start", "start_s": "2", "end_s": 2.5},
                    {"text": "str_end", "start_s": 2.0, "end_s": "2.5"},
                    {"text": " ok ", "start_s": 2.0, "end_s": 2.5},
                ],
            },
            {
                "start_s": 1.0,
                "end_s": 4.0,
                "words": [{"text": " earlier ", "start_s": 1.5, "end_s": 1.9}],
            },
        ]
        write_payload(payload)
        spans = fresh_cache().spans()
        assert [(span.start_s, span.end_s) for span in spans] == [(1.0, 4.0), (2.0, 8.0)]
        assert spans[0].words == (Word("earlier", 1.5, 1.9),)
        assert spans[1].words == (Word("ok", 2.0, 2.5),)

    messages = [record.getMessage() for record in caplog.records]
    assert any("transcript cache malformed" in message for message in messages)
    assert sum("metadata mismatch" in message for message in messages) == 5


def test_find_cache_for_media_edge_cases_and_directory_iteration(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    media = _write_bytes(tmp_path / "vod.mp4", b"local-video-content")
    assert find_cache_for_media(data_dir, media, model_name="base") is None

    video_id = "9000000012"
    cache = TranscriptCache.for_media(data_dir, video_id, media, model_name="base")
    cache.put_span(1.0, 9.0, [Word("go", 2.0, 2.5)])

    assert find_cache_for_media(data_dir, tmp_path / "missing.mp4", model_name="base") is None
    found = find_cache_for_media(data_dir, media, model_name="base", video_id=video_id)
    assert found is not None
    assert found.video_id == video_id
    assert found.get_words(1.0, 9.0) == [Word("go", 2.0, 2.5)]
    assert find_cache_for_media(data_dir, media, model_name="tiny", video_id=video_id) is None
    with pytest.raises(ValueError, match="invalid video ID"):
        find_cache_for_media(data_dir, media, model_name="base", video_id="not-a-vod")

    edge_data = tmp_path / "edge_data"
    edge_cache = TranscriptCache.for_media(edge_data, "9000000014", media, model_name="base")
    edge_cache.put_span(1.0, 9.0, [Word("edge", 3.0, 3.5)])
    root = transcripts_root(edge_data)
    (root / "000-stray.txt").write_text("ignore me", encoding="utf-8")
    invalid_dir = root / "000-bad-key"
    invalid_dir.mkdir()
    (invalid_dir / edge_cache.path.name).write_bytes(edge_cache.path.read_bytes())
    stale_dir = root / "9000000013"
    stale_dir.mkdir()
    (stale_dir / edge_cache.path.name).write_text("{}", encoding="utf-8")

    found_edge = find_cache_for_media(edge_data, media, model_name="base")
    assert found_edge is not None
    assert found_edge.video_id == "9000000014"
    assert found_edge.get_words(1.0, 9.0) == [Word("edge", 3.0, 3.5)]
