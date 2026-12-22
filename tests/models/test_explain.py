"""Tests for candidate explanations, titles, grades and display scores (autoclipper.models.explain).

Synthetic features only. The grade and score scale is docs/ml/scores-and-grades.md (#303).
"""

import itertools
import logging
import math
import re
import wave
from pathlib import Path

import numpy as np
import polars as pl
import pytest

from autoclipper.analysis import Candidate
from autoclipper.models import explain as explain_module
from autoclipper.models.explain import (
    AUDIO_EVENT_MIN_PROB,
    AUDIO_EVENT_POINTS,
    GRADE_WEIGHTS,
    REACTION_MIN_RATE,
    REACTION_MIN_STD,
    SILENT_AUDIO_FRAC,
    candidate_stats,
    clip_lift_points,
    clip_points,
    display_score_for,
    explain_candidates,
    grade_for_points,
    z_points,
)
from autoclipper.models.pauses import snap_interval_to_wav

RANKING_YAML = Path(__file__).resolve().parents[2] / "configs" / "ranking.yaml"


def _candidate(
    rank: int,
    *,
    score: float = 2.0,
    start_s: float = 100.0,
    end_s: float = 130.0,
    source: str = "discovered",
    n_viewer_clips: int = 0,
    top_signals: tuple[str, ...] = (),
) -> Candidate:
    return Candidate(
        candidate_id=f"c{rank:03d}",
        rank=rank,
        score=score,
        start_s=start_s,
        end_s=end_s,
        source=source,  # type: ignore[arg-type]
        n_viewer_clips=n_viewer_clips,
        top_signals=top_signals,
    )


def _windows(n: int, step_s: float = 10.0) -> pl.DataFrame:
    return pl.DataFrame(
        {
            "window_id": [f"w{i:04d}" for i in range(n)],
            "start_s": [i * step_s for i in range(n)],
            "end_s": [(i + 1) * step_s for i in range(n)],
        }
    )


def _spike(n: int, at: int, value: float, base: float = 0.0) -> np.ndarray:
    values = np.full(n, base)
    values[at] = value
    return values


def _write_wav(path: Path, samples: np.ndarray, sample_rate: int = 16_000) -> Path:
    pcm = np.clip(samples * 32767.0, -32768, 32767).astype("<i2")
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(pcm.tobytes())
    return path


def _explain_at(
    *,
    chat_z: float | None = None,
    audio_z: float | None = None,
    clips: int = 0,
    clips_total: int | None = 10,
    extra: dict[str, np.ndarray] | None = None,
) -> Candidate:
    """One candidate over window 10 (100-110 s) of a 60-window VOD with the given peaks."""
    n = 60
    win = _windows(n)
    columns: dict[str, object] = {"window_id": win["window_id"]}
    if chat_z is not None:
        columns["chat_msg_rate"] = _spike(n, 10, 4.0, base=1.0)
        columns["chat_msg_rate_z"] = _spike(n, 10, chat_z)
    if audio_z is not None:
        columns["audio_rms_max"] = _spike(n, 10, 0.5, base=0.1)
        columns["audio_rms_max_z"] = _spike(n, 10, audio_z)
        columns["audio_is_muted"] = np.zeros(n)
    columns.update(extra or {})
    features = pl.DataFrame(columns) if len(columns) > 1 else None
    cand = _candidate(
        1,
        start_s=95.0,
        end_s=125.0,
        source="both" if clips else "discovered",
        n_viewer_clips=clips,
    )
    (out,) = explain_candidates(
        [cand], windows=win, features=features, n_viewer_clips_total=clips_total
    )
    return out


def _grades(candidate: Candidate) -> tuple[str | None, str | None, str | None]:
    assert candidate.grades is not None
    g = candidate.grades
    return g.chat.grade, g.audio.grade, g.viewer_clips.grade


# --- The scale ----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("z", "points", "grade"),
    [
        (-2.0, 0.0, "D"),
        (0.0, 0.0, "D"),
        (0.5, 20.0, "D"),
        (0.99, 39.6, "D"),
        (1.0, 40.0, "C"),
        (1.99, 59.8, "C"),
        (2.0, 60.0, "B"),
        (2.99, 79.8, "B"),
        (3.0, 80.0, "A"),
        (4.5, 90.0, "A"),
        (6.0, 100.0, "A"),
        (25.0, 100.0, "A"),
    ],
)
def test_z_points_and_grade_boundaries(z: float, points: float, grade: str) -> None:
    assert z_points(z) == pytest.approx(points)
    assert grade_for_points(z_points(z)) == grade


@pytest.mark.parametrize(
    ("count", "points", "grade"),
    [
        (0, 25.0, "D"),
        (1, 50.0, "C"),
        (2, 60.0, "B"),
        (4, 73.33, "B"),
        (5, 80.0, "A"),
        (10, 100.0, "A"),
        (40, 100.0, "A"),
    ],
)
def test_clip_points_and_grade_boundaries(count: int, points: float, grade: str) -> None:
    assert clip_points(count) == pytest.approx(points, abs=0.01)
    assert grade_for_points(clip_points(count)) == grade


@pytest.mark.parametrize(
    ("points", "grade"),
    [
        (100.0, "A"),
        (80.0, "A"),
        (79.999, "B"),
        (60.0, "B"),
        (59.999, "C"),
        (40.0, "C"),
        (39.999, "D"),
        (0.0, "D"),
    ],
)
def test_grade_bands(points: float, grade: str) -> None:
    assert grade_for_points(points) == grade


def test_display_score_is_the_weighted_mean_of_the_available_families() -> None:
    # A Twitch VOD's three families make up the whole; "Most replayed" is YouTube's (#376).
    twitch = ("chat", "audio", "viewer_clips")
    assert sum(GRADE_WEIGHTS[f] for f in twitch) == pytest.approx(1.0)
    both = {"chat": 80.0, "audio": 60.0, "viewer_clips": 100.0}
    expected = 0.45 * 80 + 0.30 * 60 + 0.25 * 100
    assert display_score_for(both) == round(expected)  # type: ignore[arg-type]
    # An unavailable family is left out, not counted as 0: the others' weights scale up.
    no_clips = {"chat": 80.0, "audio": 60.0, "viewer_clips": None}
    assert display_score_for(no_clips) == round((0.45 * 80 + 0.30 * 60) / 0.75)  # type: ignore[arg-type]
    assert display_score_for({"chat": None, "audio": None, "viewer_clips": None}) is None  # type: ignore[arg-type]
    # Half up, not to even.
    assert display_score_for({"chat": 72.5, "audio": None, "viewer_clips": None}) == 73  # type: ignore[arg-type]


def test_the_score_never_disagrees_with_the_grades() -> None:
    """A C or D anywhere keeps a score out of the 90s; three As keep it at 80 or above."""
    # The reachable points of each letter: chat and audio z-scores are graded at 1 decimal,
    # viewer clips are counts.
    z_band = {
        "A": (z_points(3.0), z_points(6.0)),
        "B": (z_points(2.0), z_points(2.9)),
        "C": (z_points(1.0), z_points(1.9)),
        "D": (z_points(0.0), z_points(0.9)),
    }
    clip_band = {
        "A": (clip_points(5), clip_points(10)),
        "B": (clip_points(2), clip_points(4)),
        "C": (clip_points(1), clip_points(1)),
        "D": (clip_points(0), clip_points(0)),
    }
    families = ("chat", "audio", "viewer_clips")

    def band(family: str, letter: str) -> tuple[float, float]:
        return (clip_band if family == "viewer_clips" else z_band)[letter]

    for letters in itertools.product("ABCD", repeat=3):
        for available in itertools.product((True, False), repeat=3):
            if not any(available):
                continue
            best = {
                f: band(f, g)[1] if on else None
                for f, g, on in zip(families, letters, available, strict=True)
            }
            worst = {
                f: band(f, g)[0] if on else None
                for f, g, on in zip(families, letters, available, strict=True)
            }
            shown = [g for g, on in zip(letters, available, strict=True) if on]
            high = display_score_for(best)  # type: ignore[arg-type]
            low = display_score_for(worst)  # type: ignore[arg-type]
            assert high is not None
            assert low is not None
            if any(g in "CD" for g in shown):
                assert high < 90, (letters, available, high)
            if all(g == "A" for g in shown):
                assert low >= 80, (letters, available, low)
            if all(g in "CD" for g in shown):
                assert high < 60, (letters, available, high)


def test_weak_chat_and_few_clips_cannot_score_in_the_90s() -> None:
    out = _explain_at(chat_z=1.5, audio_z=9.0, clips=1)
    assert _grades(out) == ("C", "A", "C")
    assert out.display_score is not None
    assert out.display_score < 80


def test_strong_signals_score_high_and_a_result_need_not_reach_80() -> None:
    strong = _explain_at(chat_z=5.0, audio_z=4.0, clips=8)
    assert _grades(strong) == ("A", "A", "A")
    assert strong.display_score is not None
    assert strong.display_score >= 90

    middling = _explain_at(chat_z=1.4, audio_z=2.2, clips=0)
    assert _grades(middling) == ("C", "B", "D")
    assert middling.display_score is not None
    assert middling.display_score < 60


def test_scores_are_fixed_not_relative_to_the_other_candidates() -> None:
    """The same moment scores the same whatever else is in the result."""
    n = 60
    win = _windows(n)
    chat_z = np.zeros(n)
    chat_z[10] = 2.4
    chat_z[40] = 8.0
    features = pl.DataFrame(
        {"window_id": win["window_id"], "chat_msg_rate_z": chat_z, "chat_msg_rate": np.ones(n)}
    )
    moment = _candidate(2, score=1.0, start_s=95.0, end_s=125.0)
    alone = explain_candidates([moment], windows=win, features=features)
    with_best = explain_candidates(
        [_candidate(1, score=9.0, start_s=395.0, end_s=425.0), moment],
        windows=win,
        features=features,
    )
    assert alone[0].display_score == with_best[1].display_score
    assert alone[0].grades == with_best[1].grades


# --- Grades -------------------------------------------------------------------------------------


def test_every_candidate_gets_all_three_grades_with_notes() -> None:
    out = _explain_at(chat_z=3.4, audio_z=0.4, clips=2)
    assert out.grades is not None
    for grade in (out.grades.chat, out.grades.audio, out.grades.viewer_clips):
        assert grade.note.strip()
    assert _grades(out) == ("A", "D", "B")
    assert out.grades.chat.note == "Chat was far busier than usual"
    assert out.grades.audio.note == "About as loud as usual"
    assert out.grades.viewer_clips.note == "A few viewers clipped this moment"


def test_chat_grade_takes_the_strongest_of_rate_unique_and_reactions() -> None:
    """Saturated chat (rate barely up) with a burst of laughs grades on the reaction."""
    n = 60
    laugh = np.full(n, 0.2)
    laugh[10] = 3.0  # far above its usual rate: a big reaction z
    out = _explain_at(
        chat_z=1.2,
        extra={"chat_laugh_rate": laugh, "chat_unique_rate_z": _spike(n, 10, 1.5)},
    )
    assert out.grades is not None
    assert out.grades.chat.grade == "A"
    assert out.grades.chat.note == "Far more laughing in chat than usual"
    assert out.title == "Chat erupts laughing"
    reaction = next(d for d in out.signal_details if d.kind == "chat_laugh")
    assert "75% of messages" in reaction.detail  # 3 laughs/s of 4 msgs/s
    assert "reactions z=" in reaction.detail

    unique = _explain_at(chat_z=0.4, extra={"chat_unique_rate_z": _spike(n, 10, 2.3)})
    assert unique.grades is not None
    assert unique.grades.chat.grade == "B"
    assert unique.grades.chat.note == "Clearly more people chatting than usual"
    assert any(d.kind == "chat_unique" and "z=2.3" in d.detail for d in unique.signal_details)


def test_a_reaction_is_named_only_when_it_is_a_real_share_of_chat() -> None:
    """A category far above its own tiny average but 3% of messages isn't 'hype chat'."""
    n = 60
    hype = np.full(n, 0.01)
    hype[10] = 0.12  # 12x its average, 3% of the 4 msgs/s
    out = _explain_at(chat_z=3.2, extra={"chat_hype_rate": hype})
    assert out.title == "Big chat spike"
    assert out.reason == "Chat exploded"
    assert out.grades is not None
    assert "hype" not in out.grades.chat.note


def test_a_confident_audio_event_makes_audio_a_b_without_claiming_loudness() -> None:
    n = 60
    out = _explain_at(chat_z=0.3, audio_z=0.2, extra={"audio_evt_scream": _spike(n, 10, 0.9)})
    assert out.grades is not None
    assert out.grades.audio.grade == "B"
    assert out.grades.audio.note == "A scream or shout was detected in the audio"
    # The loudness itself was ordinary, so nothing says "Loud".
    assert out.title == "Scream moment"
    assert out.reason == "The streamer screamed"
    assert any(d.kind == "audio_event" and "90%" in d.detail for d in out.signal_details)
    assert any(d.detail == "Peak loudness (z=0.2)" for d in out.signal_details)

    loud = _explain_at(audio_z=2.4, extra={"audio_evt_scream": _spike(n, 10, 0.9)})
    assert loud.title == "Loud scream moment"
    laugh = _explain_at(audio_z=0.2, extra={"audio_evt_laughter": _spike(n, 10, 0.9)})
    assert laugh.title == "Laugh moment"
    big_laugh = _explain_at(audio_z=3.1, extra={"audio_evt_laughter": _spike(n, 10, 0.9)})
    assert big_laugh.title == "Big laugh moment"
    assert AUDIO_EVENT_POINTS == 60.0


def test_an_unsure_audio_event_is_a_detail_only() -> None:
    n = 60
    unsure = _explain_at(
        audio_z=0.2, extra={"audio_evt_scream": _spike(n, 10, AUDIO_EVENT_MIN_PROB - 0.1)}
    )
    assert unsure.grades is not None
    assert unsure.grades.audio.grade == "D"
    assert "scream" not in (unsure.title or "").lower()
    assert "scream" not in (unsure.reason or "").lower()
    assert any(d.kind == "audio_event" for d in unsure.signal_details)
    # Music never counts toward the grade.
    music = _explain_at(audio_z=0.5, extra={"audio_evt_music": _spike(n, 10, 0.95)})
    assert music.grades is not None
    assert music.grades.audio.grade == "D"


# --- Unavailable signals ------------------------------------------------------------------------


def test_missing_chat_replay_is_unavailable_and_left_out_of_the_score() -> None:
    out = _explain_at(audio_z=3.0, clips=0, clips_total=0)
    assert out.grades is not None
    assert out.grades.chat.grade is None
    assert out.grades.chat.note.startswith("No chat replay was available")
    assert out.grades.viewer_clips.grade is None
    assert out.grades.viewer_clips.note.startswith("Nobody has clipped this VOD yet")
    # Only audio is graded: the score is audio's points, not dragged down by zeros.
    assert out.display_score == 80


def test_missing_audio_is_unavailable() -> None:
    out = _explain_at(chat_z=2.0)
    assert out.grades is not None
    assert out.grades.audio.grade is None
    assert out.grades.audio.note.startswith("No audio was available")


def test_a_failed_download_is_not_called_a_vod_without_chat_or_audio() -> None:
    win = _windows(60)
    cand = _candidate(1, start_s=95.0, end_s=125.0, source="discovered", n_viewer_clips=0)
    audio_only = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "audio_rms_max": _spike(60, 10, 0.5, base=0.1),
            "audio_rms_max_z": _spike(60, 10, 3.0),
            "audio_is_muted": np.zeros(60),
        }
    )
    (no_chat,) = explain_candidates(
        [cand], windows=win, features=audio_only, chat_download_failed=True
    )
    assert no_chat.grades is not None
    assert no_chat.grades.chat.grade is None
    assert no_chat.grades.chat.note == (
        "The chat replay couldn't be downloaded, so the score leaves chat out"
    )
    assert no_chat.grades.audio.grade is not None  # the audio that arrived is still graded

    chat_only = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": _spike(60, 10, 4.0, base=1.0),
            "chat_msg_rate_z": _spike(60, 10, 2.0),
        }
    )
    (no_audio,) = explain_candidates(
        [cand], windows=win, features=chat_only, audio_download_failed=True
    )
    assert no_audio.grades is not None
    assert no_audio.grades.audio.grade is None
    assert no_audio.grades.audio.note == (
        "The audio couldn't be downloaded, so the score leaves audio out"
    )

    # The flag only words a family that never arrived: chat that did arrive is graded.
    (graded,) = explain_candidates(
        [cand], windows=win, features=chat_only, chat_download_failed=True
    )
    assert graded.grades is not None
    assert graded.grades.chat.grade is not None


def test_audio_muted_or_silent_in_every_window_is_unavailable_with_the_reason() -> None:
    n = 60
    win = _windows(n)
    muted = np.zeros(n)
    muted[9:13] = 1.0
    silent = np.zeros(n)
    silent[39:43] = 1.0
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate_z": np.zeros(n),
            "audio_rms_max": np.full(n, 0.1),
            "audio_rms_max_z": np.full(n, 4.0),  # loud-looking values that must not be graded
            "audio_is_muted": muted,
            "audio_silence_frac": silent * SILENT_AUDIO_FRAC,
        }
    )
    muted_cand = _candidate(1, start_s=95.0, end_s=125.0)
    silent_cand = _candidate(2, score=1.0, start_s=395.0, end_s=425.0)
    out = explain_candidates([muted_cand, silent_cand], windows=win, features=features)

    assert out[0].grades is not None
    assert out[1].grades is not None
    assert out[0].grades.audio.grade is None
    assert out[0].grades.audio.note.startswith("Twitch muted the audio here")
    assert out[1].grades.audio.grade is None
    assert out[1].grades.audio.note.startswith("The audio is silent here")
    for cand in out:
        assert all(d.kind != "audio_loudness" for d in cand.signal_details)
        assert "loud" not in (cand.title or "").lower()

    # The threshold is the ranking rules' own: a stricter one (configs/ranking.yaml edited to
    # 0.99) leaves those 95 %-silent windows usable, so the second moment gets an Audio grade.
    stricter = explain_candidates(
        [muted_cand, silent_cand], windows=win, features=features, silence_frac_min=0.99
    )
    assert stricter[1].grades is not None
    assert stricter[1].grades.audio.grade is not None


def test_the_silence_threshold_is_the_ranking_rules_default() -> None:
    from autoclipper.models.ranking_rules import RankingRules, load_ranking_rules

    assert RankingRules().silence_frac_min == SILENT_AUDIO_FRAC
    assert load_ranking_rules(RANKING_YAML).silence_frac_min == SILENT_AUDIO_FRAC


@pytest.mark.parametrize(
    ("total", "clipped_elsewhere", "grade", "note"),
    [
        (..., False, None, "No viewer clips were found for this VOD"),
        (..., True, "D", "Viewers clipped other moments of this stream, but not this one"),
        (None, False, None, "Twitch's viewer clips couldn't be fetched"),
        (0, False, None, "Nobody has clipped this VOD yet"),
        (12, False, "D", "Viewers clipped other moments of this stream, but not this one"),
    ],
)
def test_viewer_clips_none_vs_unavailable(
    total: int | None, clipped_elsewhere: bool, grade: str | None, note: str
) -> None:
    n = 60
    win = _windows(n)
    features = pl.DataFrame({"window_id": win["window_id"], "chat_msg_rate_z": np.zeros(n)})
    moment = _candidate(1, start_s=95.0, end_s=125.0)
    others = (
        [_candidate(2, score=1.0, start_s=395.0, end_s=425.0, source="both", n_viewer_clips=3)]
        if clipped_elsewhere
        else []
    )
    out = explain_candidates(
        [moment, *others], windows=win, features=features, n_viewer_clips_total=total
    )
    assert out[0].grades is not None
    assert out[0].grades.viewer_clips.grade == grade
    assert out[0].grades.viewer_clips.note.startswith(note)


def test_nothing_measured_has_no_score_but_still_three_grades() -> None:
    (out,) = explain_candidates([_candidate(1)])
    assert out.display_score is None
    assert _grades(out) == (None, None, None)
    assert out.title == "Unmeasured moment"
    assert out.reason == "No chat, audio or viewer clips were measured for this moment"


def test_viewer_clips_alone_are_graded_when_no_signal_arrived() -> None:
    clipped = _candidate(1, source="viewer_clips", n_viewer_clips=6)
    (out,) = explain_candidates([clipped], n_viewer_clips_total=6)
    assert _grades(out) == (None, None, "A")
    assert out.display_score == round(clip_points(6))
    assert out.title == "Popular viewer clip"
    assert out.reason == "Lots of viewers clipped it"


def test_a_single_clip_is_named_only_when_clips_counted_in_the_ranking() -> None:
    one = _candidate(1, source="viewer_clips", n_viewer_clips=1)
    (plain,) = explain_candidates([one], n_viewer_clips_total=1)
    (ranked,) = explain_candidates([one], n_viewer_clips_total=1, viewer_clips_ranked=True)
    assert plain.reason == "Nothing stood out much here"
    assert ranked.reason == "A viewer clipped it"
    # A heavily clipped stream, where three clips is about its usual level: still a C.
    three = _candidate(1, source="viewer_clips", n_viewer_clips=3)
    length = three.end_s - three.start_s
    (usual,) = explain_candidates(
        [three], n_viewer_clips_total=200, duration_s=100 * length, viewer_clips_ranked=True
    )
    assert usual.grades is not None
    assert usual.grades.viewer_clips.grade == "C"
    assert usual.reason == "A few viewers clipped it"
    # Nobody clipped it: nothing about clips.
    (none,) = explain_candidates(
        [_candidate(1, n_viewer_clips=0)], n_viewer_clips_total=9, viewer_clips_ranked=True
    )
    assert "clipped" not in (none.reason or "")


# --- Title, sentence and grades agree -----------------------------------------------------------


_CHAT_TITLE_WORDS = re.compile(r"chat|laugh", re.IGNORECASE)
_LOUD_TITLE_WORDS = re.compile(r"loud|scream|shout|cheer", re.IGNORECASE)


@pytest.mark.parametrize(
    ("chat_z", "audio_z", "shock"),
    list(itertools.product((0.3, 1.2, 1.9, 2.4, 3.6), (0.2, 1.5, 2.1, 3.3), (False, True))),
)
def test_title_sentence_and_grades_agree(chat_z: float, audio_z: float, shock: bool) -> None:
    n = 60
    extra = {"chat_shock_rate": _spike(n, 10, 1.5)} if shock else {}
    out = _explain_at(chat_z=chat_z, audio_z=audio_z, extra=extra)
    chat, audio, _ = _grades(out)
    title = out.title or ""
    reason = out.reason or ""
    # A title or sentence names a signal only when its grade is A or B ("Small ..." titles
    # name C grades, and only when nothing is graded higher).
    if title.startswith("Small"):
        assert {chat, audio}.isdisjoint({"A", "B"}), (title, chat, audio)
        assert ("chat" in title) == (chat == "C"), (title, chat)
        assert ("loudness" in title or "audio" in title) == (audio == "C"), (title, audio)
    else:
        if _CHAT_TITLE_WORDS.search(title):
            assert chat in ("A", "B"), (title, chat)
        if _LOUD_TITLE_WORDS.search(title):
            assert audio in ("A", "B"), (title, audio)
    if "chat" in reason.lower() and "a little" not in reason:
        assert chat in ("A", "B"), (reason, chat)
    if re.search(r"loud", reason) and "a little" not in reason:
        assert audio in ("A", "B"), (reason, audio)
    # And a signal graded A or B is named in the sentence.
    if chat in ("A", "B"):
        assert reason.lower().startswith("chat"), (reason, chat)
    if audio in ("A", "B"):
        assert "audio" in reason or "loudest" in reason, (reason, audio)


def test_loud_audio_and_shocked_chat_title_has_matching_grades() -> None:
    n = 60
    out = _explain_at(chat_z=2.6, audio_z=3.1, extra={"chat_shock_rate": _spike(n, 10, 1.5)})
    assert out.title == "Loud audio & shocked chat"
    chat, audio, _ = _grades(out)
    assert chat in ("A", "B")
    assert audio == "A"
    assert out.reason is not None
    assert out.reason.startswith(("Chat erupted in shock while", "Chat reacted in shock while"))
    assert "loud" in out.reason
    # Middling audio no longer earns "Loud audio" in the title.
    quieter = _explain_at(chat_z=2.6, audio_z=1.6, extra={"chat_shock_rate": _spike(n, 10, 1.5)})
    assert _grades(quieter)[1] == "C"
    assert quieter.title == "Shocked chat reaction"
    assert "audio" not in (quieter.reason or "")


def test_loudest_moment_of_stream_and_muted_guard() -> None:
    n = 30  # 300 s (5 minutes)
    win = _windows(n)
    rms_max = np.full(n, 0.1)
    rms_max[5] = 0.8  # loudest unmuted
    rms_max[15] = 0.95  # muted window: must be ignored
    muted = np.zeros(n)
    muted[15] = 1.0
    rms_z = (rms_max - rms_max.mean()) / rms_max.std()
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "audio_rms_max": rms_max,
            "audio_rms_max_z": rms_z,
            "audio_is_muted": muted,
        }
    )
    loudest = _candidate(1, score=3.0, start_s=40.0, end_s=70.0)
    partly_muted = _candidate(2, score=1.0, start_s=150.0, end_s=170.0)

    out = explain_candidates([loudest, partly_muted], windows=win, features=features)

    assert out[0].title == "Loudest moment of stream"
    assert out[0].reason == "The stream hit its loudest point"
    assert out[0].grades is not None
    assert out[0].grades.audio.note == "The loudest moment of the stream"
    loudness = next(d for d in out[0].signal_details if d.kind == "audio_loudness")
    assert loudness.detail.startswith("Loudest moment of the stream (z=")
    # Only the quiet unmuted window counts for the partly muted candidate.
    assert out[1].grades is not None
    assert out[1].grades.audio.grade == "D"
    assert "loud" not in (out[1].title or "").lower()


def test_flat_moment_reads_as_quiet_not_as_hype() -> None:
    n = 20
    win = _windows(n)
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": np.full(n, 1.0),
            "chat_msg_rate_z": np.zeros(n),
            "audio_rms_max": np.full(n, 0.2),
            "audio_rms_max_z": np.zeros(n),
        }
    )
    (out,) = explain_candidates(
        [_candidate(1, score=0.0, start_s=20.0, end_s=50.0)], windows=win, features=features
    )
    assert out.title == "Quiet stream moment"
    assert out.reason == "Nothing stood out much here"
    assert _grades(out) == ("D", "D", None)


def test_mild_signals_say_so() -> None:
    out = _explain_at(chat_z=1.3, audio_z=1.4)
    assert _grades(out)[:2] == ("C", "C")
    assert out.title == "Small chat & audio bump"
    assert out.reason == "Chat and audio picked up a little"


# --- The sentence and the details don't repeat each other ---------------------------------------


def test_reason_is_one_plain_sentence_and_details_hold_the_numbers() -> None:
    n = 200
    win = _windows(n)
    msg_rate = np.full(n, 1.0)
    msg_rate[140] = 6.0
    laugh_rate = np.full(n, 0.05)
    laugh_rate[140] = 3.0
    laugh_rate[60] = 1.0  # another laugh burst, so the reaction z differs from the rate z
    rms_max = np.full(n, 0.15)
    rms_max[10] = 0.95  # louder, 21 minutes earlier
    rms_max[140] = 0.70
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_msg_rate_z": (msg_rate - msg_rate.mean()) / msg_rate.std(),
            "chat_laugh_rate": laugh_rate,
            "audio_rms_max": rms_max,
            "audio_rms_max_z": (rms_max - rms_max.mean()) / rms_max.std(),
            "audio_is_muted": np.zeros(n),
        }
    )
    cand = _candidate(1, score=5.2, start_s=1380.0, end_s=1420.0, source="both", n_viewer_clips=3)

    (out,) = explain_candidates([cand], windows=win, features=features, duration_s=2000.0)

    assert out.title == "Loud audio & laughing chat"
    assert out.reason == (
        "Chat erupted in laughter while the audio got really loud, and a few viewers clipped it"
    )
    assert not re.search(r"\d", out.reason)  # every number lives in the details
    details = {d.kind: d.detail for d in out.signal_details}
    assert details["chat_rate"].startswith("6\u00d7 usual stream rate (z=")
    assert details["chat_laugh"].startswith("Laughs made up 50% of messages")
    assert details["audio_loudness"].startswith("Loudest in the last 21 min (z=")
    assert details["viewer_clips"] == "3 viewer clips overlap this moment"
    assert len(details) == len(out.signal_details)  # one entry per kind
    # No statistic appears in two entries.
    numbers = [re.findall(r"\d+(?:\.\d+)?", d.detail) for d in out.signal_details]
    flat = [num for entry in numbers for num in entry]
    assert len(flat) == len(set(flat)), numbers
    # Notes are plain words too.
    assert out.grades is not None
    for grade in (out.grades.chat, out.grades.audio, out.grades.viewer_clips):
        assert not re.search(r"\d", grade.note)


def test_emote_and_caps_fractions_measured_on_peak_chat_window_only() -> None:
    # Window 8 has 1 emote in a quiet window (0.1 msg/s, 100% emotes); window 9 is the busy peak
    # (10.0 msg/s, 0% emotes, 0% caps). Must NOT claim "100% emotes in peak window".
    n = 30
    win = _windows(n)
    msg_rate = np.full(n, 1.0)
    msg_rate[8] = 0.1
    msg_rate[9] = 10.0
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_emote_frac": _spike(n, 8, 1.0),
            "chat_caps_frac": _spike(n, 8, 1.0),
        }
    )
    (out,) = explain_candidates(
        [_candidate(1, start_s=80.0, end_s=110.0)], windows=win, features=features
    )
    assert all(d.kind not in ("chat_emotes", "chat_caps") for d in out.signal_details)


def test_secondary_chat_details() -> None:
    n = 20
    win = _windows(n)
    msg_rate = np.full(n, 0.5)
    msg_rate[5] = 1.0
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_msg_rate_z": _spike(n, 5, 2.2),
            "chat_event_count": _spike(n, 5, 3.0),
            "chat_emote_frac": _spike(n, 5, 0.72),
        }
    )
    (out,) = explain_candidates(
        [_candidate(1, start_s=50.0, end_s=70.0)], windows=win, features=features
    )
    details = {d.kind: d.detail for d in out.signal_details}
    assert details["chat_events"] == "3 stream events in chat"
    assert details["chat_emotes"] == "72% emotes in peak window"
    assert details["chat_rate"] == "1.9\u00d7 usual stream rate (z=2.2)"


def test_optional_audio_events_with_null_unscored_windows() -> None:
    n = 15
    win = _windows(n)
    # Subset mode leaves unselected windows as null.
    laughter: list[float | None] = [None] * n
    scream: list[float | None] = [None] * n
    laughter[4] = 0.88
    scream[9] = 0.91
    msg_rate = np.full(n, 1.0)
    msg_rate[9] = 5.0
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_msg_rate_z": _spike(n, 9, 3.5),
            "chat_hype_rate": _spike(n, 9, 2.0),
            "audio_evt_laughter": pl.Series(laughter, dtype=pl.Float64),
            "audio_evt_scream": pl.Series(scream, dtype=pl.Float64),
        }
    )
    c1 = _candidate(1, score=3.0, start_s=35.0, end_s=55.0)
    c2 = _candidate(2, score=2.0, start_s=85.0, end_s=105.0)
    c3 = _candidate(3, score=1.0, start_s=0.0, end_s=20.0)

    out = explain_candidates([c1, c2, c3], windows=win, features=features, duration_s=150.0)

    assert out[0].title == "Laugh moment"  # detected, but no loudness reading to call it big
    assert out[0].reason == "The streamer burst out laughing"
    assert any(d.kind == "audio_event" and "88%" in d.detail for d in out[0].signal_details)
    assert out[1].title == "Hype shout & chat surge"
    assert out[1].reason == "Chat went wild with hype while the streamer screamed"
    # Unscored (null) windows: no event, nothing graded for audio.
    assert out[2].grades is not None
    assert out[2].grades.audio.grade is None
    assert out[2].grades.audio.note.startswith("Audio wasn't measured here")


def test_pause_snapped_speech_detected_from_wav_explicit_edges_and_not_on_silence(
    tmp_path: Path,
) -> None:
    sr = 16_000
    duration_s = 40.0
    t = np.arange(int(duration_s * sr)) / sr
    # Speech from 0..10.2 s, long pause 10.2..13.0 s, speech 13.0..34.8 s, silence 34.8..40.0 s.
    speech = np.zeros_like(t, dtype=np.float32)
    active = ((t >= 0.0) & (t <= 10.2)) | ((t >= 13.0) & (t <= 34.8))
    speech[active] = (0.3 * np.sin(2 * math.pi * 440.0 * t[active])).astype(np.float32)
    speech_wav = _write_wav(tmp_path / "speech.wav", speech, sr)

    snapped_start, snapped_end = snap_interval_to_wav(
        speech_wav,
        10.0,
        35.0,
        peak=(20.0, 30.0),
        duration_s=duration_s,
        min_len_s=20.0,
        max_len_s=45.0,
    )
    assert snapped_start == pytest.approx(12.85, abs=0.1)

    snapped = _candidate(1, score=2.0, start_s=snapped_start, end_s=snapped_end)
    unsnapped = _candidate(2, score=1.0, start_s=16.0, end_s=28.0)

    out = explain_candidates([snapped, unsnapped], duration_s=duration_s, audio_path=speech_wav)
    assert any(d.kind == "pause_snap" for d in out[0].signal_details)
    assert "pause" not in (out[0].reason or "").lower()  # a detail, not the sentence
    assert all(d.kind != "pause_snap" for d in out[1].signal_details)

    (explicit_start_only,) = explain_candidates(
        [unsnapped], pause_snapped_edges={"c002": (True, False)}
    )
    assert any(
        d.kind == "pause_snap" and "Start aligned" in d.detail
        for d in explicit_start_only.signal_details
    )

    silent_wav = _write_wav(tmp_path / "silent.wav", np.zeros_like(t, dtype=np.float32), sr)
    (silent_out,) = explain_candidates([snapped], duration_s=duration_s, audio_path=silent_wav)
    assert all(d.kind != "pause_snap" for d in silent_out.signal_details)


# --- Unchanged guarantees -----------------------------------------------------------------------


def test_privacy_never_leaks_raw_chat_text_or_usernames() -> None:
    n = 10
    win = _windows(n)
    secret_user = "RealViewerName_99123"
    secret_msg = "SUPER_PRIVATE_CHAT_LINE_XYZ"
    secret_hash = "deadbeef" * 8

    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": [1.0, 1.0, 8.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0],
            "chat_msg_rate_z": [0.0, 0.0, 4.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            "chat_laugh_rate": [0.0, 0.0, 5.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            # Extra raw columns that must never be touched.
            "text": [secret_msg] * n,
            "username": [secret_user] * n,
            "user_hash": [secret_hash] * n,
        }
    )
    cand = _candidate(1, start_s=15.0, end_s=35.0, top_signals=("chat_msg_rate_z",))

    (out,) = explain_candidates([cand], windows=win, features=features, duration_s=100.0)
    serialized = out.model_dump_json()

    assert secret_user not in serialized
    assert secret_msg not in serialized
    assert secret_hash not in serialized
    assert out.title is not None
    assert out.reason is not None


def test_ranking_order_and_scores_are_strictly_unchanged() -> None:
    n = 60
    win = _windows(n)
    msg_rate = np.full(n, 1.0)
    msg_rate[50] = 20.0  # huge chat spike on the rank 4 candidate
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_msg_rate_z": (msg_rate - msg_rate.mean()) / msg_rate.std(),
        }
    )
    original = [
        _candidate(1, score=9.5, start_s=10.0, end_s=40.0),
        _candidate(2, score=5.0, start_s=100.0, end_s=130.0),
        _candidate(
            3, score=5.0, start_s=200.0, end_s=230.0, source="viewer_clips", n_viewer_clips=2
        ),
        _candidate(
            4,
            score=1.2,
            start_s=490.0,
            end_s=520.0,
            source="both",
            n_viewer_clips=5,
            top_signals=("chat_msg_rate_z",),
        ),
    ]

    explained_a = explain_candidates(original, windows=win, features=features, duration_s=600.0)
    explained_b = explain_candidates(original, windows=win, features=features, duration_s=600.0)

    assert explained_a == explained_b  # deterministic
    assert len(explained_a) == len(original)
    for before, after in zip(original, explained_a, strict=True):
        assert after.candidate_id == before.candidate_id
        assert after.rank == before.rank
        assert after.score == before.score
        assert after.start_s == before.start_s
        assert after.end_s == before.end_s
        assert after.source == before.source
        assert after.n_viewer_clips == before.n_viewer_clips
        assert after.top_signals == before.top_signals
        assert after.title is not None
        assert after.reason is not None
        assert after.grades is not None
    # The display score describes the moment; it doesn't follow the rank.
    assert explained_a[3].display_score is not None
    assert explained_a[0].display_score is not None
    assert explained_a[3].display_score > explained_a[0].display_score


def test_ranking_rule_flags_are_stated_in_the_reason_and_details() -> None:
    """A candidate the default ranking's rules lowered says why (#192); others don't."""
    n = 100
    win = _windows(n)
    msg_rate = np.full(n, 1.0)
    msg_rate[4] = 8.0
    msg_rate[50] = 8.0
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_msg_rate_z": (msg_rate - msg_rate.mean()) / msg_rate.std(),
        }
    )
    lowered = _candidate(2, start_s=30.0, end_s=60.0, top_signals=("chat_msg_rate_z",))
    plain = _candidate(1, start_s=490.0, end_s=520.0, top_signals=("chat_msg_rate_z",))

    out = explain_candidates(
        [plain, lowered],
        windows=win,
        features=features,
        ranking_flags={"c002": ("stream_start", "silent_audio")},
    )

    assert out[1].reason == (
        "Chat exploded; ranked lower: near the start of the stream, the VOD's audio is silent here"
    )
    rule = [d for d in out[1].signal_details if d.kind == "ranking_rule"]
    assert [d.detail for d in rule] == [
        "Near the start of the stream; the VOD's audio is silent here"
    ]
    assert out[0].reason is not None
    assert "ranked lower" not in out[0].reason
    assert all(d.kind != "ranking_rule" for d in out[0].signal_details)
    assert [c.candidate_id for c in out] == ["c001", "c002"]
    assert [c.score for c in out] == [plain.score, lowered.score]


def test_a_range_edge_flag_says_selected_range_not_stream() -> None:
    n = 400
    win = _windows(n)
    msg_rate = np.full(n, 1.0)
    msg_rate[310] = 8.0
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_msg_rate_z": (msg_rate - msg_rate.mean()) / msg_rate.std(),
        }
    )
    lowered = _candidate(1, start_s=3090.0, end_s=3120.0, top_signals=("chat_msg_rate_z",))

    (out,) = explain_candidates(
        [lowered], windows=win, features=features, ranking_flags={"c001": ("range_start",)}
    )

    assert out.reason is not None
    assert out.reason.endswith("; ranked lower: near the start of the selected range")
    assert "of the stream" not in out.reason


def test_signal_strength_is_each_family_s_peak_z_inside_the_candidate() -> None:
    """#265: the peak chat_msg_rate_z and audio_rms_max_z of the candidate's windows (muted
    audio skipped), the same peaks the details quote, rounded to 2 decimals."""
    n = 60
    win = _windows(n)
    chat_z = np.zeros(n)
    chat_z[11] = 3.456  # the chat peak lags the audio peak by a window
    audio_z = np.zeros(n)
    audio_z[10] = 2.5
    audio_z[12] = 9.0  # louder, but Twitch muted it
    muted = np.zeros(n)
    muted[12] = 1.0
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": np.ones(n),
            "chat_msg_rate_z": chat_z,
            "audio_rms_max": np.full(n, 0.1),
            "audio_rms_max_z": audio_z,
            "audio_is_muted": muted,
        }
    )
    inside = _candidate(1, start_s=95.0, end_s=130.0)
    elsewhere = _candidate(2, score=1.0, start_s=400.0, end_s=430.0)

    out = explain_candidates([inside, elsewhere], windows=win, features=features)

    assert out[0].signal_strength is not None
    assert out[0].signal_strength.chat_z == 3.46
    assert out[0].signal_strength.audio_z == 2.5
    assert out[1].signal_strength is not None
    assert out[1].signal_strength.chat_z == 0.0
    assert out[1].signal_strength.audio_z == 0.0
    chat_detail = next(d for d in out[0].signal_details if d.kind == "chat_rate")
    assert "z=3.5" in chat_detail.detail  # the grade and the detail agree
    assert _grades(out[0])[:2] == ("A", "B")


def test_signal_strength_is_null_for_a_missing_family() -> None:
    n = 30
    win = _windows(n)
    chat_only = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": np.ones(n),
            "chat_msg_rate_z": np.linspace(-1.0, 2.0, n),
        }
    )
    candidate = _candidate(1, start_s=10.0, end_s=40.0)

    (with_chat,) = explain_candidates([candidate], windows=win, features=chat_only)
    (without_features,) = explain_candidates([candidate])

    assert with_chat.signal_strength is not None
    assert with_chat.signal_strength.audio_z is None
    assert with_chat.signal_strength.chat_z is not None
    assert without_features.signal_strength is not None
    assert without_features.signal_strength.chat_z is None
    assert without_features.signal_strength.audio_z is None
    # Serialized with both keys, nulls included, so the UI tells "missing" from "old result".
    assert '"signal_strength":{"chat_z":null,"audio_z":null}' in (
        without_features.model_dump_json()
    )
    # And the grades say the same in words.
    assert '"audio":{"grade":null,"note":"No audio was available' in with_chat.model_dump_json()


# --- Review regressions (#303) ------------------------------------------------------------------


def test_one_reaction_message_on_a_stream_where_reactions_are_rare_stays_low() -> None:
    """A single "lol" in a quiet window must not make chat an A and the moment a 100."""
    n = 1440  # 4 hours of 10 s windows
    win = _windows(n)
    rng = np.random.default_rng(7)
    msg_rate = np.clip(rng.normal(0.3, 0.18, n), 0.0, None)
    laugh = np.zeros(n)
    laugh[rng.choice(np.arange(200, n), size=12, replace=False)] = 0.1  # 12 scattered laughs
    msg_rate[100] = 0.5  # 5 messages...
    laugh[100] = 0.1  # ...one of them a laugh: 20% of the window
    msg_z = (msg_rate - msg_rate.mean()) / msg_rate.std()
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_msg_rate_z": msg_z,
            "chat_laugh_rate": laugh,
        }
    )
    (out,) = explain_candidates(
        [_candidate(1, start_s=990.0, end_s=1010.0)],
        windows=win,
        features=features,
        n_viewer_clips_total=0,
    )
    assert _grades(out)[0] in ("C", "D")
    assert out.display_score is not None
    assert out.display_score < 60
    assert "laugh" not in (out.title or "").lower()
    assert all(d.kind != "chat_laugh" for d in out.signal_details)


def test_a_few_reaction_messages_cannot_reach_b() -> None:
    """Three laughs (the minimum that counts) on a stream where reactions are rare: at most C."""
    n = 1440
    win = _windows(n)
    msg_rate = np.full(n, 0.3)
    msg_rate[100] = 0.6
    laugh = np.zeros(n)
    laugh[100] = REACTION_MIN_RATE  # 3 laughs in 10 s, half the window's messages
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_msg_rate_z": np.zeros(n),
            "chat_laugh_rate": laugh,
        }
    )
    (out,) = explain_candidates(
        [_candidate(1, start_s=990.0, end_s=1010.0)], windows=win, features=features
    )
    assert _grades(out)[0] == "C"  # the reaction counts, but its z-score has a floor on spread
    reaction = next(d for d in out.signal_details if d.kind == "chat_laugh")
    expected_z = round((REACTION_MIN_RATE - laugh.mean()) / REACTION_MIN_STD, 1)
    assert f"reactions z={expected_z:.1f}" in reaction.detail
    assert out.title == "Small chat bump"


def test_audio_past_the_end_of_the_audio_is_unavailable_not_quiet() -> None:
    """Windows with no audio frames (loudness and silence both 0) aren't graded as quiet."""
    n = 200
    win = _windows(n)
    rms = np.full(n, 0.2)
    rms[150:] = 0.0
    silence = np.full(n, 0.1)
    silence[150:] = 0.0
    rms_z = np.full(n, 0.3)
    rms_z[150:] = -6.0
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": np.ones(n),
            "chat_msg_rate_z": _spike(n, 170, 4.0),
            "audio_rms_max": rms,
            "audio_rms_max_z": rms_z,
            "audio_silence_frac": silence,
            "audio_is_muted": np.zeros(n),
        }
    )
    (out,) = explain_candidates(
        [_candidate(1, start_s=1690.0, end_s=1720.0)], windows=win, features=features
    )
    assert out.grades is not None
    assert out.grades.audio.grade is None
    assert out.grades.audio.note.startswith("There's no audio for this part of the VOD")
    assert out.display_score == round(z_points(4.0))  # chat alone
    assert out.signal_strength is not None
    assert out.signal_strength.audio_z is None


def test_a_gap_in_the_chat_replay_is_unavailable_not_quiet() -> None:
    n = 120
    win = _windows(n)
    msg_rate = np.ones(n)
    msg_rate[30:60] = 0.0  # lost by the download, not a quiet chat
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_msg_rate_z": (msg_rate - msg_rate.mean()) / msg_rate.std(),
            "audio_rms_max": np.full(n, 0.2),
            "audio_rms_max_z": _spike(n, 40, 4.0),
            "audio_is_muted": np.zeros(n),
        }
    )
    in_gap = _candidate(1, start_s=395.0, end_s=425.0)
    straddling = _candidate(2, score=1.0, start_s=585.0, end_s=625.0)

    trusting = explain_candidates([in_gap], windows=win, features=features)
    assert _grades(trusting[0])[0] == "D"  # today's behaviour without the spans

    out = explain_candidates(
        [in_gap, straddling],
        windows=win,
        features=features,
        chat_missing_spans=[(300.0, 600.0)],
    )
    assert out[0].grades is not None
    assert out[0].grades.chat.grade is None
    assert out[0].grades.chat.note.startswith("The chat replay is missing here")
    assert out[0].display_score == round(z_points(4.0))  # audio alone, not dragged to 35
    assert all(not d.kind.startswith("chat_") for d in out[0].signal_details)
    assert out[0].signal_strength is not None
    assert out[0].signal_strength.chat_z is None
    # Partly inside: graded on the windows outside the gap, and the note says so.
    assert out[1].grades is not None
    assert out[1].grades.chat.grade is not None
    assert out[1].grades.chat.note.endswith("(part of the chat replay is missing here)")


@pytest.mark.parametrize("clips", [1, 2, 6])
def test_a_single_viewer_clip_is_never_named(clips: int) -> None:
    out = _explain_at(chat_z=0.2, audio_z=2.4, clips=clips)
    clip_grade = _grades(out)[2]
    if "clip" in (out.title or "").lower():
        assert clip_grade in ("A", "B"), (out.title, clip_grade)
    # The sentence names viewer clips exactly when they're graded A or B.
    named_in_reason = "clipped" in (out.reason or "").lower()
    assert named_in_reason == (clip_grade in ("A", "B")), (out.reason, clip_grade)
    if clips == 1:
        assert clip_grade == "C"
        assert out.reason == "The stream hit its loudest point"
    no_loudest = _explain_at(
        chat_z=0.2,
        audio_z=2.4,
        clips=clips,
        extra={"audio_rms_max": _spike(60, 40, 0.9, base=0.3)},  # a later window is louder
    )
    named = _grades(no_loudest)[2] in ("A", "B")
    assert no_loudest.title == ("Loud moment with viewer clips" if named else "Loud audio spike")


def test_viewer_clips_are_graded_against_the_vod_s_own_clip_rate() -> None:
    """On a heavily clipped VOD a handful of clips is ordinary; on a rarely clipped one it isn't."""
    n = 360  # one hour
    win = _windows(n)
    features = pl.DataFrame({"window_id": win["window_id"], "chat_msg_rate_z": np.zeros(n)})

    def clips_grade(count: int, total: int) -> tuple[str | None, str, str]:
        moment = _candidate(1, start_s=1000.0, end_s=1040.0, source="both", n_viewer_clips=count)
        (out,) = explain_candidates(
            [moment], windows=win, features=features, n_viewer_clips_total=total
        )
        assert out.grades is not None
        detail = next(d.detail for d in out.signal_details if d.kind == "viewer_clips")
        return out.grades.viewer_clips.grade, out.grades.viewer_clips.note, detail

    # 150 clips an hour: 40 s of stream gets about 1.7 clips on average.
    # 6 clips is A on counts, but only 3.6x the average.
    grade, note, detail = clips_grade(6, 150)
    assert grade == "B"
    assert note.startswith("Clipped more than a typical moment of this stream")
    assert detail == "6 viewer clips overlap this moment (4\u00d7 this stream's usual clip rate)"
    assert clips_grade(23, 150)[0] == "A"
    assert clips_grade(2, 150)[0] == "C"
    # 5 clips an hour: the counts decide, as without a total.
    assert clips_grade(1, 5)[0] == "C"
    assert clips_grade(2, 5)[0] == "B"
    assert clips_grade(5, 5)[0] == "A"
    assert clip_lift_points(1.0) == 40.0
    assert clip_lift_points(10.0) == 80.0


@pytest.mark.parametrize(
    ("chat_z", "rate", "note"),
    [
        (0.4, 4.0, "Chat stayed near its usual pace"),
        (-0.8, 4.0, "Chat was quieter than usual"),
        (-1.2, 0.0, "Nobody chatted here"),
    ],
)
def test_d_notes_say_quiet_or_silent(chat_z: float, rate: float, note: str) -> None:
    n = 60
    win = _windows(n)
    # Every window of the candidate (9-12) gets the value, so the peak is it.
    span = slice(9, 13)
    msg_rate = np.full(n, 1.0)
    msg_rate[span] = rate
    msg_z = np.zeros(n)
    msg_z[span] = chat_z
    audio_z = np.full(n, 0.5)
    audio_z[span] = -0.7
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": msg_rate,
            "chat_msg_rate_z": msg_z,
            "audio_rms_max": np.full(n, 0.2),
            "audio_rms_max_z": audio_z,
        }
    )
    (out,) = explain_candidates(
        [_candidate(1, start_s=95.0, end_s=125.0)], windows=win, features=features
    )
    assert out.grades is not None
    assert out.grades.chat.grade == "D"
    assert out.grades.chat.note == note
    assert out.grades.audio.note == "Quieter than usual for this stream"


def test_the_number_behind_the_chat_grade_is_always_listed() -> None:
    """Unique chatters beating the message rate set the grade, so their z is in the details."""
    n = 60
    out = _explain_at(chat_z=0.2, extra={"chat_unique_rate_z": _spike(n, 10, 0.7)})
    assert _grades(out)[0] == "D"
    assert any(d.kind == "chat_unique" and "z=0.7" in d.detail for d in out.signal_details)


# --- Coverage of fallbacks, replay and edge paths -----------------------------------------------


def test_no_candidates_and_a_youtube_video_read_in_video_words() -> None:
    assert explain_candidates([]) == []

    n = 10
    win = _windows(n)
    audio = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "audio_rms_max": _spike(n, 2, 0.5, base=0.1),
            "audio_rms_max_z": _spike(n, 2, 4.0),
            "audio_is_muted": np.zeros(n),
        }
    )
    cand = _candidate(1, start_s=15.0, end_s=45.0)

    (video,) = explain_candidates(
        [cand],
        windows=win,
        features=audio,
        youtube=True,
        replay_peaks={"c001": 0.9},
    )

    assert video.title == "Most replayed, loud moment"
    assert video.reason is not None
    assert "video" in video.reason
    assert video.grades is not None
    assert video.grades.chat.note == (
        "YouTube videos have no chat replay here, so the score leaves chat out"
    )
    assert video.grades.viewer_clips.note == (
        "YouTube videos have no viewer clips, so the score leaves them out"
    )
    assert video.grades.audio.note == "The loudest moment of the video"
    assert video.grades.most_replayed is not None
    assert video.grades.most_replayed.note == "One of the most replayed parts of the video"
    for detail in video.signal_details:
        assert "stream" not in detail.label.lower()
        assert "stream" not in detail.detail.lower()
    assert "stream" not in (video.title or "").lower()
    assert "stream" not in (video.reason or "").lower()

    (quiet,) = explain_candidates([_candidate(1)], youtube=True, replay_peaks={"c001": 0.1})
    assert quiet.title == "Quiet moment"
    assert quiet.grades is not None
    assert quiet.grades.most_replayed is not None
    assert quiet.grades.most_replayed.grade == "D"
    (unmeasured,) = explain_candidates([_candidate(1)], youtube=True)
    assert unmeasured.title == "Unmeasured moment"
    assert unmeasured.grades is not None
    assert unmeasured.grades.most_replayed is None


def test_pause_alignment_ids_flags_errors_and_tiny_windows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    cand = _candidate(1)

    (both,) = explain_candidates([cand], pause_snapped_ids={"c001"})
    assert any(
        d.kind == "pause_snap" and d.detail == "Start and end aligned to speech pauses"
        for d in both.signal_details
    )
    (end_only,) = explain_candidates([cand], pause_snapped_edges={"c001": (False, True)})
    assert any(
        d.kind == "pause_snap" and d.detail == "End aligned to a speech pause"
        for d in end_only.signal_details
    )

    wav_path = tmp_path / "clip.wav"
    wav_path.write_bytes(b"not-read-here")
    n = 10
    win = _windows(n)
    chat = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": np.ones(n),
            "chat_msg_rate_z": np.zeros(n),
        }
    )
    # A candidate tiny window near the ends has less room than min_pause_s: no pause check there.
    tiny = _write_wav(tmp_path / "tiny.wav", np.zeros(640, dtype=np.float32))
    tiny_cand = _candidate(1, start_s=0.0, end_s=0.04)
    (short,) = explain_candidates([tiny_cand], duration_s=0.04, audio_path=tiny)
    assert all(d.kind != "pause_snap" for d in short.signal_details)

    # Muted edge windows are not checked for pauses either.
    muted_features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": np.ones(n),
            "chat_msg_rate_z": np.zeros(n),
            "audio_is_muted": np.ones(n),
        }
    )
    (muted,) = explain_candidates(
        [cand], windows=win, features=muted_features, duration_s=100.0, audio_path=wav_path
    )
    assert all(d.kind != "pause_snap" for d in muted.signal_details)

    durations: list[float] = []

    def fake_detect(
        path: Path,
        start_s: float,
        end_s: float,
        *,
        duration_s: float,
        params: object,
        index: object,
    ) -> None:
        del path, start_s, end_s, params, index
        durations.append(duration_s)
        return None

    monkeypatch.setattr(explain_module, "_detect_pause_alignment", fake_detect)
    (from_index,) = explain_candidates([cand], windows=win, features=chat, audio_path=wav_path)
    assert durations == [100.0]
    assert all(d.kind != "pause_snap" for d in from_index.signal_details)

    def broken_detect(*_: object, **__: object) -> None:
        raise OSError("cannot read wav")

    monkeypatch.setattr(explain_module, "_detect_pause_alignment", broken_detect)
    with caplog.at_level(logging.WARNING):
        out = explain_candidates([_candidate(1), _candidate(2, score=1.0)], audio_path=wav_path)
    assert durations == [100.0]
    assert any("skipping pause alignment check" in record.getMessage() for record in caplog.records)
    assert all(all(d.kind != "pause_snap" for d in c.signal_details) for c in out)


def test_most_replayed_grades_titles_reasons_and_clamp() -> None:
    cand = _candidate(1)
    n = 10
    win = _windows(n)
    audio = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "audio_rms_max": _spike(n, 2, 0.5, base=0.1),
            "audio_rms_max_z": _spike(n, 2, 4.0),
            "audio_is_muted": np.zeros(n),
        }
    )
    loud = _candidate(1, start_s=15.0, end_s=45.0)
    (loud_out,) = explain_candidates(
        [loud], windows=win, features=audio, replay_peaks={"c001": 0.9}
    )
    assert loud_out.title == "Most replayed, loud moment"
    assert loud_out.reason == (
        "One of the most replayed parts of the video, and the stream hit its loudest point"
    )
    replay_detail = loud_out.signal_details[0]
    assert replay_detail.kind == "most_replayed"
    assert replay_detail.label == "Most replayed"
    assert replay_detail.detail == "Replayed 90% as often as the video's most replayed part"

    (a,) = explain_candidates([cand], replay_peaks={"c001": 0.92})
    assert a.title == "Most replayed moment"
    assert a.reason == "One of the most replayed parts of the video"
    assert a.display_score == 92
    assert a.grades is not None
    assert a.grades.most_replayed is not None
    assert a.grades.most_replayed.grade == "A"

    (b,) = explain_candidates([cand], replay_peaks={"c001": 0.7})
    assert b.title == "Often replayed moment"
    assert b.reason == "Replayed more than most of the video"
    assert b.display_score == 70
    assert b.grades is not None
    assert b.grades.most_replayed is not None
    assert b.grades.most_replayed.grade == "B"

    for missing in (None, float("nan"), float("-inf")):
        (none,) = explain_candidates([cand], replay_peaks={"c001": missing})
        assert none.grades is not None
        assert none.grades.most_replayed is not None
        assert none.grades.most_replayed.grade is None
        assert none.grades.most_replayed.note == (
            "YouTube's Most replayed curve doesn't cover this part, so the score leaves it out"
        )
        assert none.display_score is None
        assert all(d.kind != "most_replayed" for d in none.signal_details)

    (clamped,) = explain_candidates([cand], replay_peaks={"c001": 1.5})
    assert clamped.signal_details[0].detail.endswith(
        "Replayed 100% as often as the video's most replayed part"
    )
    assert clamped.display_score == 100

    (low,) = explain_candidates([cand], replay_peaks={"c001": -0.2})
    assert low.title == "Quiet stream moment"
    assert low.grades is not None
    assert low.grades.most_replayed is not None
    assert low.grades.most_replayed.grade == "D"
    assert low.display_score == 0


def test_candidate_stats_and_feature_frame_shapes() -> None:
    n = 3
    win = _windows(n)
    cand = _candidate(1, start_s=0.0, end_s=30.0)
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": [1.0, float("nan"), 2.345],
            "audio_rms_max_z": [1.0, 9.0, 2.5],
            "audio_is_muted": [0.0, 1.0, 0.0],
            "audio_silence_frac": [0.0, 0.0, 0.0],
            "chat_emote_frac": [float("nan")] * n,
            "text": ["secret", "words", "here"],
        }
    )

    stats = candidate_stats([cand], windows=win, features=features)
    assert stats == [{"chat_msg_rate": 2.35, "audio_rms_max_z": 2.5}]
    assert candidate_stats([cand]) == [{}]

    no_allowed = pl.DataFrame({"window_id": win["window_id"], "text": ["a", "b", "c"]})
    assert candidate_stats([cand], windows=win, features=no_allowed) == [{}]
    no_window_id = pl.DataFrame({"chat_msg_rate": [1.0, 2.0, 3.0]})
    assert candidate_stats([cand], windows=win, features=no_window_id) == [{}]
    with_span = pl.DataFrame(
        {"start_s": [0.0, 10.0], "end_s": [10.0, 20.0], "chat_msg_rate": [1.5, 4.0]}
    )
    assert candidate_stats([cand], features=with_span) == [{"chat_msg_rate": 4.0}]
    no_span = pl.DataFrame({"chat_msg_rate": [1.0]})
    assert candidate_stats([cand], features=no_span) == [{}]
    empty_windows = win.head(0)
    assert candidate_stats(
        [cand],
        windows=empty_windows,
        features=pl.DataFrame({"window_id": ["w0000"], "chat_msg_rate": [1.0]}),
    ) == [{}]


def test_reactions_without_rates_and_with_a_zero_window_rate() -> None:
    n = 10
    win = _windows(n)
    cand = _candidate(1, start_s=15.0, end_s=45.0)
    no_rates = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_laugh_rate": _spike(n, 2, 0.5),
            "chat_msg_rate_z": _spike(n, 2, 2.0),
        }
    )
    (out,) = explain_candidates([cand], windows=win, features=no_rates)
    laugh = next(d for d in out.signal_details if d.kind == "chat_laugh")
    assert laugh.detail.startswith("Laughs in chat (reactions z=")

    zero_rate = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": np.zeros(n),
            "chat_laugh_rate": _spike(n, 2, 0.5),
        }
    )
    (quiet,) = explain_candidates([cand], windows=win, features=zero_rate)
    assert all(d.kind != "chat_laugh" for d in quiet.signal_details)
    assert quiet.grades is not None
    assert quiet.grades.chat.grade is None


def test_unmeasured_audio_and_loudness_without_finite_rms() -> None:
    n = 5
    win = _windows(n)
    audio = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "audio_rms_max": np.full(n, float("nan")),
            "audio_rms_max_z": _spike(n, 1, 2.5),
            "audio_is_muted": np.zeros(n),
        }
    )
    outside = _candidate(1, start_s=1000.0, end_s=1030.0)
    (none_outside,) = explain_candidates([outside], windows=win, features=audio)
    assert none_outside.grades is not None
    assert none_outside.grades.audio.grade is None
    assert (
        none_outside.grades.audio.note == "Audio wasn't measured here, so the score leaves it out"
    )

    inside = _candidate(1, start_s=5.0, end_s=15.0)
    (peak,) = explain_candidates([inside], windows=win, features=audio)
    loudness = next(d for d in peak.signal_details if d.kind == "audio_loudness")
    assert loudness.detail.startswith("Peak loudness (z=2.5)")


def test_loudness_lookback_reports_hours() -> None:
    n = 220
    win = _windows(n, step_s=60.0)
    rms = np.full(n, 0.2)
    rms[0] = 0.9
    rms[200] = 0.5
    features = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "audio_rms_max": rms,
            "audio_rms_max_z": _spike(n, 200, 2.0),
            "audio_is_muted": np.zeros(n),
        }
    )
    cand = _candidate(1, start_s=12_000.0, end_s=12_060.0)
    (out,) = explain_candidates([cand], windows=win, features=features)
    loudness = next(d for d in out.signal_details if d.kind == "audio_loudness")
    assert loudness.detail.startswith("Loudest in over 3 hours (z=2.0)")


def test_titles_for_laughter_hype_shock_and_cheer() -> None:
    n = 10
    win = _windows(n)
    cand = _candidate(1, start_s=15.0, end_s=45.0)

    laugh = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": _spike(n, 2, 2.0, base=1.0),
            "chat_msg_rate_z": _spike(n, 2, 2.0),
            "chat_laugh_rate": _spike(n, 2, 0.5),
            "audio_evt_laughter": _spike(n, 2, 0.9),
        }
    )
    (laugh_out,) = explain_candidates([cand], windows=win, features=laugh)
    assert laugh_out.title == "Laughter & chat burst"

    hype_loud = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": _spike(n, 2, 2.0, base=1.0),
            "chat_msg_rate_z": _spike(n, 2, 2.0),
            "chat_hype_rate": _spike(n, 2, 0.5),
            "audio_rms_max": _spike(n, 2, 0.5, base=0.1),
            "audio_rms_max_z": _spike(n, 2, 2.5),
            "audio_is_muted": np.zeros(n),
        }
    )
    (hype_out,) = explain_candidates([cand], windows=win, features=hype_loud)
    assert hype_out.title == "Loud audio & hype chat"

    hype_big = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": _spike(n, 2, 2.0, base=1.0),
            "chat_msg_rate_z": _spike(n, 2, 3.0),
            "chat_hype_rate": _spike(n, 2, 0.5),
        }
    )
    (big_out,) = explain_candidates([cand], windows=win, features=hype_big)
    assert big_out.title == "Hype chat surge"
    hype_mild = hype_big.with_columns(pl.Series("chat_msg_rate_z", _spike(n, 2, 2.0)))
    (mild_out,) = explain_candidates([cand], windows=win, features=hype_mild)
    assert mild_out.title == "Hyped-up chat"

    shock = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": _spike(n, 2, 2.0, base=1.0),
            "chat_msg_rate_z": _spike(n, 2, 2.0),
            "chat_shock_rate": _spike(n, 2, 0.5),
            "audio_evt_scream": _spike(n, 2, 0.9),
        }
    )
    (shock_out,) = explain_candidates([cand], windows=win, features=shock)
    assert shock_out.title == "Shocked shout & chat spike"

    cheer_only = pl.DataFrame({"window_id": win["window_id"], "audio_evt_cheer": _spike(n, 2, 0.9)})
    (cheer_alone,) = explain_candidates([cand], windows=win, features=cheer_only)
    assert cheer_alone.title == "Cheering moment"
    cheer_chat = cheer_only.with_columns(
        pl.Series("chat_msg_rate", np.ones(n)),
        pl.Series("chat_msg_rate_z", _spike(n, 2, 2.0)),
    )
    (cheer_with_chat,) = explain_candidates([cand], windows=win, features=cheer_chat)
    assert cheer_with_chat.title == "Cheering & chat surge"


def test_no_finite_chat_rate_silence_without_rms_and_reaction_vod_z_edges() -> None:
    n = 10
    win = _windows(n)
    cand = _candidate(1, start_s=15.0, end_s=45.0)
    all_nan_rate = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": np.full(n, float("nan")),
            "chat_msg_rate_z": _spike(n, 2, 2.0),
            "chat_event_count": np.full(n, 0.25),
        }
    )
    (nan_out,) = explain_candidates([cand], windows=win, features=all_nan_rate)
    rate = next(d for d in nan_out.signal_details if d.kind == "chat_rate")
    assert rate.detail == "z=2.0 against the stream's usual rate"
    assert all(d.kind != "chat_events" for d in nan_out.signal_details)

    no_rms = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "audio_rms_max_z": _spike(n, 2, 3.0),
            "audio_silence_frac": np.zeros(n),
            "audio_is_muted": np.zeros(n),
        }
    )
    (loud,) = explain_candidates([cand], windows=win, features=no_rms)
    assert _grades(loud)[1] == "A"

    nan_reactions = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": np.ones(n),
            "chat_msg_rate_z": np.zeros(n),
            "chat_laugh_rate": np.full(n, float("nan")),
        }
    )
    (nan_reaction_out,) = explain_candidates([cand], windows=win, features=nan_reactions)
    assert _grades(nan_reaction_out)[0] == "D"
    assert all(d.kind != "chat_laugh" for d in nan_reaction_out.signal_details)

    flat_reactions = pl.DataFrame(
        {
            "window_id": win["window_id"],
            "chat_msg_rate": np.ones(n),
            "chat_msg_rate_z": np.zeros(n),
            "chat_laugh_rate": np.zeros(n),
        }
    )
    (flat_out,) = explain_candidates([cand], windows=win, features=flat_reactions)
    assert _grades(flat_out)[0] == "D"
