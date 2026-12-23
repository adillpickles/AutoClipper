"""Tests for burned-in captions: line grouping, the ASS file, and a real FFmpeg burn-in."""

import importlib
import importlib.util
import subprocess
import sys
import threading
import time
import types
import wave
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from autoclipper.config import get_settings
from autoclipper.export import captions
from autoclipper.export.captions import (
    CaptioningError,
    CaptionLine,
    FasterWhisperTranscriber,
    Word,
    ass_subtitles,
    export_clip_with_captions,
    group_words,
    subtitles_filter,
)
from autoclipper.export.cut import Interval
from autoclipper.export.encode import ExportRequest
from autoclipper.ffmpeg import (
    FFMPEG,
    CommandResult,
    FFmpegError,
    FFmpegNotFoundError,
    ffmpeg_command,
    find_program,
    run_command,
)


def words(*items: tuple[str, float, float]) -> list[Word]:
    return [Word(text, start, end) for text, start, end in items]


# --- Grouping ----------------------------------------------------------------------------------


def test_words_close_together_share_a_line_until_it_is_full() -> None:
    lines = group_words(
        words(
            ("no", 0.0, 0.2),
            ("way", 0.25, 0.5),
            ("that", 0.55, 0.7),
            ("just", 0.75, 0.9),
            ("happened", 0.95, 1.4),  # would make 25 characters: starts a new line
        )
    )

    assert [line.text for line in lines] == ["no way that just", "happened"]
    assert (lines[0].start_s, lines[1].end_s) == (0.0, 1.4)


def test_a_pause_starts_a_new_line() -> None:
    lines = group_words(words(("wait", 0.0, 0.3), ("what", 1.2, 1.5)))

    assert [line.text for line in lines] == ["wait", "what"]


def test_lines_hold_word_and_time_limits() -> None:
    many = [Word(f"w{i}", 0.1 * i, 0.1 * i + 0.08) for i in range(12)]

    lines = group_words(many)

    assert all(len(line.text.split()) <= captions.MAX_LINE_WORDS for line in lines)
    slow = group_words(
        [Word("a", 0.0, 0.5), Word("b", 0.6, 1.5), Word("c", 1.6, 2.6), Word("d", 2.7, 3.4)]
    )
    assert all(line.end_s - line.start_s <= captions.MAX_LINE_S + 1e-9 for line in slow)


def test_a_short_gap_keeps_the_line_up_until_the_next() -> None:
    lines = group_words(words(("one", 0.0, 0.5), ("two", 0.7, 1.0)), pause_s=0.1)

    assert lines[0].end_s == 0.7  # held over the 0.2 s gap
    assert lines[1].start_s == 0.7


def test_bad_and_empty_words_are_skipped() -> None:
    lines = group_words(
        words(("ok", 0.0, 0.3), (" ", 0.4, 0.5), ("bad", 2.0, 1.0), ("nan", float("nan"), 1.0))
    )

    assert [line.text for line in lines] == ["ok"]
    assert group_words([]) == []


# --- ASS and the filter ------------------------------------------------------------------------


def test_ass_document_has_the_frame_size_and_timed_lines() -> None:
    document = ass_subtitles(
        [CaptionLine("hello {there}", 0.5, 1.25), CaptionLine("bye", 61.0, 3725.5)]
    )

    assert "PlayResX: 1080" in document
    assert "PlayResY: 1920" in document
    assert "Dialogue: 0,0:00:00.50,0:00:01.25,Default,,0,0,0,,hello there" in document
    assert "Dialogue: 0,0:01:01.00,1:02:05.50,Default,,0,0,0,,bye" in document


def test_subtitles_filter_escapes_for_both_ffmpeg_parsers(tmp_path: Path) -> None:
    value = subtitles_filter(tmp_path / "it's [a], b; c.ass")

    assert value.startswith("subtitles=filename=")
    assert "it\\\\\\'s \\[a\\]\\, b\\; c.ass" in value


def test_the_default_transcriber_uses_the_configured_model(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_WHISPER_MODEL", "small")
    get_settings.cache_clear()
    asked: list[str] = []

    def fake_transcriber_for(model_size: str) -> FakeTranscriber:
        asked.append(model_size)
        raise CaptioningError("stop here")

    monkeypatch.setattr(captions, "transcriber_for", fake_transcriber_for)

    with pytest.raises(CaptioningError, match="stop here"):
        export_clip_with_captions(
            ExportRequest(tmp_path / "vod.mp4", Interval(0, 1), tmp_path / "c.mp4")
        )

    assert asked == ["small"]


def test_one_transcriber_is_shared_per_model_size() -> None:
    assert captions.transcriber_for("tiny") is captions.transcriber_for("tiny")
    assert captions.transcriber_for("tiny") is not captions.transcriber_for("base")


def test_concurrent_first_requests_share_one_transcriber() -> None:
    size = "concurrency-test-model"  # never loaded: only the instance is compared
    gate = threading.Barrier(8)

    def get() -> FasterWhisperTranscriber:
        gate.wait(timeout=5)
        return captions.transcriber_for(size)

    with ThreadPoolExecutor(8) as pool:
        found = list(pool.map(lambda _: get(), range(8)))

    assert all(t is found[0] for t in found)


def test_concurrent_first_calls_load_the_model_once(monkeypatch: pytest.MonkeyPatch) -> None:
    loads: list[str] = []
    gate = threading.Barrier(4)

    class FakeModel:
        def __init__(self, size: str, **_: object) -> None:
            time.sleep(0.05)  # long enough for the other threads to arrive
            loads.append(size)

    real = importlib.import_module

    def fake_import(name: str, package: str | None = None) -> object:
        if name == "faster_whisper":
            return types.SimpleNamespace(WhisperModel=FakeModel)
        return real(name, package)

    monkeypatch.setattr(captions.importlib, "import_module", fake_import)
    transcriber = FasterWhisperTranscriber("tiny")

    def load() -> object:
        gate.wait(timeout=5)
        return transcriber._load()  # pyright: ignore[reportPrivateUsage]

    with ThreadPoolExecutor(4) as pool:
        models = list(pool.map(lambda _: load(), range(4)))

    assert loads == ["tiny"]
    assert all(model is models[0] for model in models)


def test_missing_faster_whisper_is_a_captioning_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    real = importlib.import_module

    def fake_import(name: str, package: str | None = None) -> object:
        if name == "faster_whisper":
            raise ImportError("No module named 'faster_whisper'")
        return real(name, package)

    monkeypatch.setattr(captions.importlib, "import_module", fake_import)

    with pytest.raises(CaptioningError, match="uv sync --extra captions"):
        FasterWhisperTranscriber()(tmp_path / "clip.wav")


def test_captions_available_reflects_faster_whisper_and_ffmpeg_subtitles(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The answer is kept for the process, so the real one comes back after the test.
    monkeypatch.setattr(
        captions,
        "_faster_whisper_loads",
        captions._faster_whisper_loads.__wrapped__,  # pyright: ignore[reportPrivateUsage]
    )
    monkeypatch.setattr(captions.importlib.util, "find_spec", lambda name: None)
    monkeypatch.setattr(captions, "ffmpeg_supports_subtitles", lambda: True)
    assert captions.captions_available() is False

    monkeypatch.setattr(captions.importlib.util, "find_spec", lambda name: object())

    def blocked(name: str) -> object:
        raise PermissionError(f"[WinError 5] Access is denied: {name}")

    monkeypatch.setattr(captions.importlib, "import_module", blocked)
    assert captions.captions_available() is False

    monkeypatch.setattr(captions.importlib, "import_module", lambda name: object())
    monkeypatch.setattr(captions, "ffmpeg_supports_subtitles", lambda: False)
    assert captions.captions_available() is False

    monkeypatch.setattr(captions, "ffmpeg_supports_subtitles", lambda: True)
    assert captions.captions_available() is True


@pytest.fixture
def found_ffmpeg(monkeypatch: pytest.MonkeyPatch) -> Iterator[Callable[[str | None], None]]:
    """Sets where FFmpeg is found (None: nowhere), with no answer kept from another test."""
    cached = captions._lists_subtitles_filter  # pyright: ignore[reportPrivateUsage]

    def found(path: str | None) -> None:
        def find(program: str) -> Path:
            if path is None:
                raise FFmpegNotFoundError(program)
            return Path(path)

        monkeypatch.setattr(captions, "find_program", find)

    cached.cache_clear()
    found("tools/ffmpeg")
    yield found
    cached.cache_clear()


def _answers(line: bytes) -> Callable[..., CommandResult]:
    return lambda *_args, **_kwargs: CommandResult(0, line, b"")


ASS_FILTER = b" .. ass               V->V       Render ASS subtitles onto input video.\n"
SUBTITLES_FILTER = b" .. subtitles         V->V       Render text subtitles onto input video.\n"


@pytest.mark.parametrize(("line", "supported"), [(ASS_FILTER, False), (SUBTITLES_FILTER, True)])
def test_ffmpeg_supports_subtitles_matches_filter_name_not_description(
    monkeypatch: pytest.MonkeyPatch,
    found_ffmpeg: Callable[[str | None], None],
    line: bytes,
    supported: bool,
) -> None:
    monkeypatch.setattr(captions, "run_command", _answers(line))
    assert captions.ffmpeg_supports_subtitles() is supported


def test_captions_come_on_when_ffmpeg_is_downloaded_after_the_first_question(
    monkeypatch: pytest.MonkeyPatch, found_ffmpeg: Callable[[str | None], None]
) -> None:
    # A first launch: the app asks before its tools are there.
    monkeypatch.setattr(captions, "run_command", _answers(SUBTITLES_FILTER))
    found_ffmpeg(None)
    assert captions.ffmpeg_supports_subtitles() is False
    found_ffmpeg("tools/ffmpeg")
    assert captions.ffmpeg_supports_subtitles() is True


def test_another_ffmpeg_is_asked_again(
    monkeypatch: pytest.MonkeyPatch, found_ffmpeg: Callable[[str | None], None]
) -> None:
    monkeypatch.setattr(captions, "run_command", _answers(ASS_FILTER))
    assert captions.ffmpeg_supports_subtitles() is False
    found_ffmpeg("managed/ffmpeg")
    monkeypatch.setattr(captions, "run_command", _answers(SUBTITLES_FILTER))
    assert captions.ffmpeg_supports_subtitles() is True


def test_ffmpeg_that_answered_is_not_asked_again(
    monkeypatch: pytest.MonkeyPatch, found_ffmpeg: Callable[[str | None], None]
) -> None:
    monkeypatch.setattr(captions, "run_command", _answers(SUBTITLES_FILTER))
    assert captions.ffmpeg_supports_subtitles() is True
    monkeypatch.setattr(captions, "run_command", _answers(b""))
    assert captions.ffmpeg_supports_subtitles() is True


# --- FFmpeg ------------------------------------------------------------------------------------


def black_video(path: Path, seconds: float = 6.0, *, tone_from_s: float = 0.0) -> Path:
    """A black video whose audio is silent until `tone_from_s`, then a 440 Hz tone."""
    tone = f"if(gte(t,{tone_from_s}),0.5*sin(2*PI*440*t),0)"
    command = ffmpeg_command(
        "-y",
        *("-f", "lavfi", "-i", f"color=black:size=640x360:rate=25:duration={seconds}"),
        *("-f", "lavfi", "-i", f"aevalsrc='{tone}':sample_rate=48000:duration={seconds}"),
        *("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"),
        "-shortest",
        path,
    )
    run_command(command, timeout_s=120)
    return path


def bright_pixels(video: Path, at_s: float, tmp_path: Path) -> int:
    """Pixels brighter than 200 in the lower half of the frame at `at_s` (white caption text)."""
    gray = tmp_path / f"frame-{at_s}.gray"
    command = ffmpeg_command(
        "-y",
        *("-ss", str(at_s), "-i", video, "-frames:v", "1"),
        *("-vf", "crop=iw:ih/2:0:ih/2,format=gray", "-f", "rawvideo", gray),
    )
    run_command(command, timeout_s=60)
    return sum(1 for value in gray.read_bytes() if value > 200)


def tone_onset_s(wav: Path) -> float:
    """Seconds from the start of `wav` to its first loud sample."""
    samples = captions.read_wav(wav)
    loud = (abs(samples) > 0.1).nonzero()[0]
    assert loud.size, "the clip's audio has no tone"
    return float(loud[0]) / captions.SAMPLE_RATE_HZ


class OnsetTranscriber:
    """Hears one word, "NOW", where the tone starts in the WAV it is given."""

    def __call__(self, wav: Path, /) -> list[Word]:
        onset = tone_onset_s(wav)
        return [Word("NOW", onset, onset + 0.6)]


class FakeTranscriber:
    """Returns fixed words (clip time) and records the WAVs it was given."""

    def __init__(self, result: list[Word]) -> None:
        self.result = result
        self.calls: list[Path] = []

    def __call__(self, wav: Path, /) -> list[Word]:
        self.calls.append(wav)
        assert wav.stat().st_size > 1000  # the clip's audio was extracted
        return self.result


@pytest.mark.ffmpeg
def test_captions_are_burned_in_while_their_words_are_spoken(tmp_path: Path) -> None:
    source = black_video(tmp_path / "vod.mp4")
    transcriber = FakeTranscriber(words(("HELLO", 0.5, 0.9), ("WORLD", 1.0, 1.6)))

    result = export_clip_with_captions(
        ExportRequest(source, Interval(1.0, 5.0), tmp_path / "clip.mp4"),
        transcriber=transcriber,
    )

    assert len(transcriber.calls) == 1
    assert (result.width, result.height) == (1080, 1920)
    shown = bright_pixels(result.output, 1.2, tmp_path)  # during "HELLO WORLD" (0.5-1.6 s)
    before = bright_pixels(result.output, 0.2, tmp_path)
    after = bright_pixels(result.output, 3.0, tmp_path)
    assert shown > 1000
    assert before == 0
    assert after == 0


@pytest.mark.ffmpeg
def test_captions_follow_the_clips_own_audio(tmp_path: Path) -> None:
    # The tone starts 2.0 s into the source, so 1.0 s into a clip cut from 1.0 s. A caption at
    # 2.0 s would mean the audio was taken from the wrong place.
    source = black_video(tmp_path / "vod.mp4", tone_from_s=2.0)

    result = export_clip_with_captions(
        ExportRequest(source, Interval(1.0, 5.0), tmp_path / "clip.mp4"),
        transcriber=OnsetTranscriber(),
    )

    assert bright_pixels(result.output, 0.8, tmp_path) == 0
    assert bright_pixels(result.output, 1.3, tmp_path) > 1000
    assert bright_pixels(result.output, 2.2, tmp_path) == 0


DIRECTORY_NAMES = ["it's", "a, b; c", "[x]", "100% =ok"] + (
    [] if sys.platform == "win32" else ["a:b", "back\\slash"]
)


@pytest.mark.ffmpeg
@pytest.mark.parametrize("name", DIRECTORY_NAMES)
def test_the_subtitles_filter_reads_paths_with_special_characters(
    name: str, tmp_path: Path
) -> None:
    ass = tmp_path / name / "captions.ass"
    ass.parent.mkdir()
    ass.write_text(captions.ass_subtitles([CaptionLine("HELLO", 0.0, 5.0)]), encoding="utf-8")
    command = [
        str(find_program(FFMPEG)),
        *("-v", "error", "-f", "lavfi", "-i", "color=black:size=1080x1920:duration=1"),
        *("-vf", f"{subtitles_filter(ass)},format=gray", "-frames:v", "1"),
        *("-f", "rawvideo", "-"),
    ]

    frame = subprocess.run(command, capture_output=True, check=True, timeout=60).stdout

    assert sum(1 for value in frame if value > 200) > 1000


@pytest.mark.ffmpeg
def test_failed_audio_extraction_is_a_captioning_error(tmp_path: Path) -> None:
    source = tmp_path / "silent.mp4"
    run_command(
        ffmpeg_command(
            "-y",
            *("-f", "lavfi", "-i", "color=black:size=640x360:rate=25:duration=2"),
            *("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", source),
        ),
        timeout_s=60,
    )

    with pytest.raises(CaptioningError, match="extract the clip's audio"):
        export_clip_with_captions(
            ExportRequest(source, Interval(0.0, 1.0), tmp_path / "clip.mp4"),
            transcriber=FakeTranscriber([]),
            has_audio=lambda _: True,  # wrong on purpose: the source has no audio stream
        )

    assert not (tmp_path / "clip.mp4").exists()


@pytest.mark.ffmpeg
def test_a_clip_without_speech_is_exported_without_captions(tmp_path: Path) -> None:
    source = black_video(tmp_path / "vod.mp4", seconds=3.0)

    result = export_clip_with_captions(
        ExportRequest(source, Interval(0.0, 2.0), tmp_path / "clip.mp4"),
        transcriber=FakeTranscriber([]),
    )

    assert result.output.is_file()
    assert bright_pixels(result.output, 1.0, tmp_path) == 0


@pytest.mark.ffmpeg
def test_a_failed_transcription_writes_nothing(tmp_path: Path) -> None:
    source = black_video(tmp_path / "vod.mp4", seconds=3.0)

    def broken(wav: Path, /) -> list[Word]:
        raise CaptioningError("transcription failed: boom")

    with pytest.raises(CaptioningError):
        export_clip_with_captions(
            ExportRequest(source, Interval(0.0, 2.0), tmp_path / "clip.mp4"), transcriber=broken
        )

    assert not (tmp_path / "clip.mp4").exists()


def has_flite() -> bool:
    try:
        command = [str(find_program(FFMPEG)), "-hide_banner", "-filters"]
    except Exception:
        return False
    output = subprocess.run(command, capture_output=True, text=True, timeout=30).stdout
    return " flite " in output


@pytest.mark.live
@pytest.mark.skipif(
    importlib.util.find_spec("faster_whisper") is None, reason="needs `uv sync --extra captions`"
)
def test_the_real_model_captions_synthesized_speech(tmp_path: Path) -> None:
    # Downloads the tiny model on first run. FFmpeg's flite filter speaks a known sentence 1 s
    # into the clip; the model must hear those words, starting after the silence.
    if not has_flite():
        pytest.skip("needs an FFmpeg built with libflite")
    wav = tmp_path / "speech.wav"
    run_command(
        ffmpeg_command(
            "-y",
            *("-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=1"),
            *("-f", "lavfi", "-i", "flite=text='no way that just happened':voice=kal16"),
            *("-filter_complex", "[0][1]concat=n=2:v=0:a=1", "-ac", "1", "-ar", "16000", wav),
        ),
        timeout_s=60,
    )
    with wave.open(str(wav)) as audio:
        assert audio.getframerate() == 16000

    result = FasterWhisperTranscriber("tiny")(wav)

    spoken = " ".join(word.text.lower().strip(".,!?") for word in result)
    assert "way" in spoken
    assert "happened" in spoken
    assert result[0].start_s >= 0.7
    lines = group_words(result)
    assert lines
    assert all(len(line.text) <= captions.MAX_LINE_CHARS for line in lines)


# --- Transcriber, WAV, grouping and cache edges ------------------------------------------------


def _pcm_wav(path: Path, rate: int = 16_000, channels: int = 1, width: int = 2) -> Path:
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(channels)
        handle.setsampwidth(width)
        handle.setframerate(rate)
        handle.writeframes(b"\x00\x00" * 160 * channels)
    return path


def test_faster_whisper_transcriber_reads_word_timestamps(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wav = _pcm_wav(tmp_path / "clip.wav")
    seen: dict[str, object] = {}

    class FakeWhisperModel:
        def __init__(self, size: str, **kwargs: object) -> None:
            seen["init"] = (size, kwargs)

        def transcribe(self, samples: object, **kwargs: object) -> tuple[object, None]:
            seen["samples"] = samples
            seen["kwargs"] = kwargs
            segments = [
                types.SimpleNamespace(
                    words=[
                        types.SimpleNamespace(word=" Hello ", start=0.1, end=0.4),
                        types.SimpleNamespace(word="  ", start=0.45, end=0.5),
                    ]
                ),
                types.SimpleNamespace(words=None),
                types.SimpleNamespace(
                    words=[types.SimpleNamespace(word="world", start=0.7, end=0.9)]
                ),
            ]
            return iter(segments), None

    monkeypatch.setattr(
        captions.importlib,
        "import_module",
        lambda name: types.SimpleNamespace(WhisperModel=FakeWhisperModel),
    )

    result = FasterWhisperTranscriber("tiny")(wav)

    assert [(word.text, word.start_s, word.end_s) for word in result] == [
        ("Hello", 0.1, 0.4),
        ("world", 0.7, 0.9),
    ]
    assert seen["init"] == ("tiny", {"device": "cpu", "compute_type": "int8"})
    assert seen["kwargs"] == {"word_timestamps": True, "vad_filter": True, "beam_size": 1}
    assert seen["samples"] is not None


class _TwoLanguageModel:
    """A Whisper that guesses Welsh for English speech, as the small models do with accents.

    `texts` gives each language's segments as (text, seconds, compression ratio, log-probability).
    """

    def __init__(
        self,
        probabilities: list[tuple[str, float]],
        texts: dict[str, list[tuple[str, float, float, float]]],
    ) -> None:
        self.probabilities = probabilities
        self.texts = texts
        self.read: list[tuple[str, bool]] = []  # (language, one pass only) of each run read

    def transcribe(
        self,
        _samples: object,
        *,
        language: str | None = None,
        temperature: float | None = None,
        **_: object,
    ) -> tuple[object, object]:
        chosen = language or self.probabilities[0][0]

        def segments() -> Iterator[object]:
            self.read.append((chosen, temperature == 0.0))
            start = 0.0
            for text, seconds, compression, logprob in self.texts[chosen]:
                yield types.SimpleNamespace(
                    start=start,
                    end=start + seconds,
                    compression_ratio=compression,
                    avg_logprob=logprob,
                    words=[types.SimpleNamespace(word=text, start=start, end=start + seconds)],
                )
                start += seconds

        return segments(), types.SimpleNamespace(
            language=chosen, all_language_probs=None if language else self.probabilities
        )


_LOOP = ("gwaith yw'r gwaith", 10.0, 15.0, -0.16)
_DOUBTED = ("teulu", 10.0, 1.2, -4.0)
_CLEAR = ("hello there", 10.0, 1.6, -0.4)


@pytest.mark.parametrize(
    ("probabilities", "texts", "spoken", "read"),
    [
        pytest.param(
            [("cy", 0.86), ("en", 0.13), ("pl", 0.01)],
            {"cy": [_LOOP, _LOOP], "en": [_CLEAR]},
            ["hello there"],
            [("cy", True), ("en", True)],
            id="the-first-guess-repeats-itself",
        ),
        pytest.param(
            [("cy", 0.57), ("en", 0.43)],
            {"cy": [_DOUBTED], "en": [_CLEAR]},
            ["hello there"],
            [("cy", True), ("en", True)],
            id="the-model-doubts-the-first-guess",
        ),
        pytest.param(
            [("en", 0.61), ("nn", 0.3)],
            {"en": [_CLEAR]},
            ["hello there"],
            [("en", True)],
            id="the-first-guess-reads-well",
        ),
        pytest.param(
            [("ja", 0.99), ("ko", 0.01)],
            {"ja": [_LOOP]},
            ["gwaith yw'r gwaith"],
            [("ja", False)],
            id="no-other-language-is-likely",
        ),
        pytest.param(
            [("en", 0.7), ("hu", 0.11)],
            {"en": [_CLEAR, _CLEAR, _LOOP]},
            ["hello there", "hello there", "gwaith yw'r gwaith"],
            [("en", True), ("en", False)],
            id="a-shout-in-good-text-is-no-reason-to-switch",
        ),
        pytest.param(
            [("en", 0.7), ("hu", 0.11)],
            {"en": [_LOOP], "hu": [_DOUBTED]},
            ["gwaith yw'r gwaith"],
            [("en", True), ("hu", True), ("en", False)],
            id="neither-reads-well",
        ),
    ],
)
def test_captions_use_the_language_whose_text_reads_properly(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    probabilities: list[tuple[str, float]],
    texts: dict[str, list[tuple[str, float, float, float]]],
    spoken: list[str],
    read: list[tuple[str, bool]],
) -> None:
    # A British talk came out captioned in nonsense Welsh and Korean.
    model = _TwoLanguageModel(probabilities, texts)
    monkeypatch.setattr(
        captions.importlib,
        "import_module",
        lambda name: types.SimpleNamespace(WhisperModel=lambda *_, **__: model),
    )

    words = FasterWhisperTranscriber("base")(_pcm_wav(tmp_path / "clip.wav"))

    assert [word.text for word in words] == spoken
    assert model.read == read


def test_faster_whisper_model_load_and_transcribe_failures(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wav = _pcm_wav(tmp_path / "clip.wav")

    class ExplodingModel:
        def __init__(self, *_: object, **__: object) -> None:
            raise RuntimeError("cannot download")

    monkeypatch.setattr(
        captions.importlib,
        "import_module",
        lambda name: types.SimpleNamespace(WhisperModel=ExplodingModel),
    )
    with pytest.raises(CaptioningError, match="can't load the faster-whisper model 'tiny'"):
        FasterWhisperTranscriber("tiny")(wav)

    class FailingModel:
        def __init__(self, *_: object, **__: object) -> None:
            pass

        def transcribe(self, _samples: object, **_: object) -> object:
            raise RuntimeError("transcription exploded")

    monkeypatch.setattr(
        captions.importlib,
        "import_module",
        lambda name: types.SimpleNamespace(WhisperModel=FailingModel),
    )
    with pytest.raises(CaptioningError, match="transcription failed: transcription exploded"):
        FasterWhisperTranscriber("tiny")(wav)


def test_read_wav_rejects_the_wrong_format(tmp_path: Path) -> None:
    wrong = _pcm_wav(tmp_path / "wrong.wav", rate=8000, channels=2)
    with pytest.raises(CaptioningError, match="isn't a 16 kHz mono 16-bit WAV"):
        captions.read_wav(wrong)


def test_overlapping_word_times_shorten_the_previous_line() -> None:
    lines = group_words(words(("hello", 0.0, 0.5), ("world", 0.1, 0.9)), max_words=1)
    assert [line.text for line in lines] == ["hello", "world"]
    assert lines[0].end_s == pytest.approx(0.1)


def test_word_timed_styles_skip_words_that_escape_to_nothing() -> None:
    line = CaptionLine("hi", 0.0, 0.5, words=(Word("{}", 0.0, 0.2), Word("hi", 0.2, 0.5)))
    document = ass_subtitles([line], style="bold")
    assert "HI" in document
    assert "{}" not in document


def test_seam_for_timed_parts_with_different_split_rows_warns(
    caplog: pytest.LogCaptureFixture,
) -> None:
    from autoclipper.export.captions import caption_seam
    from autoclipper.export.reframe import (
        FixedRegion,
        LayoutPart,
        StackedLayout,
        TimedLayout,
        plan_reframe,
    )

    cam = FixedRegion(0.0, 0.5, 0.4, 0.5, fit="crop")
    layout = TimedLayout(
        (
            LayoutPart(0.0, 1.0, StackedLayout(facecam=cam, facecam_fraction=0.18)),
            LayoutPart(1.0, 2.0, StackedLayout(facecam=cam, facecam_fraction=0.35)),
        )
    )
    plan = plan_reframe(layout, 1920, 1080)
    with caplog.at_level("WARNING"):
        seam = caption_seam(layout, plan)
    assert seam is not None
    assert seam.y == 346
    assert seam.facecam_below is False
    assert any("disagree on their seam rows" in record.getMessage() for record in caplog.records)


def test_auto_transcript_cache_handles_missing_settings_dir_and_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"x")

    def no_settings() -> object:
        raise RuntimeError("no settings")

    monkeypatch.setattr(captions, "get_settings", no_settings)
    assert captions._auto_transcript_cache(source, "base") is None  # pyright: ignore[reportPrivateUsage]

    monkeypatch.setattr(
        captions,
        "get_settings",
        lambda: types.SimpleNamespace(data_dir=tmp_path),
    )
    assert captions._auto_transcript_cache(source, "base") is None  # pyright: ignore[reportPrivateUsage]

    (tmp_path / "interim" / "transcripts").mkdir(parents=True)
    from autoclipper.features import transcript_cache as transcript_cache_module

    def broken(*_: object, **__: object) -> object:
        raise OSError("unreadable transcripts")

    monkeypatch.setattr(transcript_cache_module, "find_cache_for_media", broken)
    assert captions._auto_transcript_cache(source, "base") is None  # pyright: ignore[reportPrivateUsage]

    sentinel = object()
    monkeypatch.setattr(transcript_cache_module, "find_cache_for_media", lambda *_, **__: sentinel)
    assert (
        captions._auto_transcript_cache(source, "base") is sentinel  # pyright: ignore[reportPrivateUsage]
    )


def test_ffmpeg_supports_subtitles_is_false_when_ffmpeg_errors(
    monkeypatch: pytest.MonkeyPatch, found_ffmpeg: Callable[[str | None], None]
) -> None:
    def failing(*_: object, **__: object) -> object:
        raise FFmpegError("ffmpeg failed")

    monkeypatch.setattr(captions, "run_command", failing)
    assert captions.ffmpeg_supports_subtitles() is False
    # An error isn't an answer, so it's asked again.
    monkeypatch.setattr(captions, "run_command", _answers(SUBTITLES_FILTER))
    assert captions.ffmpeg_supports_subtitles() is True
