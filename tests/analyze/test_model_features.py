"""`autoclipper analyze --model` builds the extra features a saved model reads (#371)."""

from pathlib import Path

import polars as pl
import pytest

from autoclipper import analyze
from autoclipper.features.audio_events import FEATURE_COLUMNS as EVENT_COLUMNS
from autoclipper.features.audio_events import AudioEventsError
from autoclipper.features.chat import Lexicon, compute_chat_features, load_lexicon
from autoclipper.features.reactions import compute_reaction_features
from autoclipper.features.sound_events import compute_sound_event_features
from autoclipper.labels.windows import make_windows
from autoclipper.models.ranker import ViewRankScorer

LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
DURATION_S = 400.0


@pytest.fixture(scope="module")
def lexicon() -> Lexicon:
    return load_lexicon(LEXICON_PATH)


@pytest.fixture(scope="module")
def messages() -> pl.DataFrame:
    """Steady chat with a burst of laughs at 200 s."""
    rows = [(float(t), f"u{t % 17}", "ok then") for t in range(0, int(DURATION_S), 2)]
    rows += [(200.0 + 0.1 * i, f"l{i}", "KEKW") for i in range(40)]
    return pl.DataFrame(
        {
            "video_id": ["v"] * len(rows),
            "offset_s": [r[0] for r in rows],
            "user_hash": [r[1] for r in rows],
            "text": [r[2] for r in rows],
            "n_emotes": [int(r[2] == "KEKW") for r in rows],
            "bits": [0] * len(rows),
        }
    )


def fake_events(windows: pl.DataFrame, *_: object, **__: object) -> pl.DataFrame:
    """Event probabilities with one scream, in the window starting at 200 s."""
    scream = [0.9 if start == 200.0 else 0.0 for start in windows["start_s"]]
    return pl.DataFrame(
        {
            "window_id": windows["window_id"],
            **{
                c: scream if c == "audio_evt_scream" else [0.0] * len(scream) for c in EVENT_COLUMNS
            },
        }
    )


def save_ranker(directory: Path, features: pl.DataFrame) -> Path:
    """A tiny view ranker whose best windows are the ones around 200 s."""
    index = features["window_id"].str.extract(r":(\d+)$").cast(pl.Int64)
    grades = pl.Series([4 if 18 <= i <= 20 else 0 for i in index])
    ViewRankScorer(n_estimators=5, min_child_samples=2, n_seeds=2).fit(features, grades).save(
        directory
    )
    return directory


def test_a_saved_model_gets_its_reaction_and_sound_event_features(
    lexicon: Lexicon, messages: pl.DataFrame, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    windows = make_windows("v", DURATION_S)
    chat = compute_chat_features(windows, messages, lexicon=lexicon)
    reactions = compute_reaction_features(windows, messages, lexicon=lexicon)
    sounds = compute_sound_event_features(windows, fake_events(windows))
    training = (
        chat.select("window_id", "chat_msg_rate_z")
        .join(reactions.select("window_id", "react_laugh_pct"), on="window_id")
        .join(sounds.select("window_id", "sound_scream_pct"), on="window_id")
    )
    run = save_ranker(tmp_path / "run", training)
    monkeypatch.setattr(analyze, "audio_events_available", lambda: True)
    monkeypatch.setattr(analyze, "compute_audio_event_features", fake_events)

    def extra(
        scorer: analyze.Scorer, audio: Path | None = tmp_path / "v.wav"
    ) -> pl.DataFrame | None:
        return analyze._extra_model_features(  # pyright: ignore[reportPrivateUsage]
            scorer, windows, messages, audio, lexicon=lexicon, cache_dir=tmp_path
        )

    scored = analyze._score_windows(  # pyright: ignore[reportPrivateUsage]
        windows, chat, None, baseline="chat_loudness", model_dir=run, extra=extra
    )

    assert scored is not None
    scores, scorer, run_id = scored
    assert (scorer.name, scorer.kind, run_id) == ("view_ranker", "trained_model", "run")
    assert scores.height == windows.height
    best = scores.sort("score", descending=True)["start_s"].head(3).to_list()
    assert sorted(best) == [180.0, 190.0, 200.0]
    assert analyze._needed_steps(scorer) == ("audio", "chat")  # pyright: ignore[reportPrivateUsage]

    # Without the audio, the sound-event columns are missing and the scorer says so.
    with pytest.raises(analyze._ScorerUnavailable, match="sound_scream_pct") as missing:  # pyright: ignore[reportPrivateUsage]
        analyze._score_windows(  # pyright: ignore[reportPrivateUsage]
            windows,
            chat,
            None,
            baseline="chat_loudness",
            model_dir=run,
            extra=lambda scorer: extra(scorer, None),
        )
    assert missing.value.needed == ("audio", "chat")


def test_sound_events_need_the_optional_extra(
    lexicon: Lexicon, messages: pl.DataFrame, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    windows = make_windows("v", DURATION_S)
    sounds = compute_sound_event_features(windows, fake_events(windows))
    scorer = ViewRankScorer.load(
        save_ranker(tmp_path / "run", sounds.select("window_id", "sound_scream_pct")),
        ViewRankScorer(n_estimators=5, min_child_samples=2, n_seeds=2).params(),
    )

    def extra() -> pl.DataFrame | None:
        return analyze._extra_model_features(  # pyright: ignore[reportPrivateUsage]
            scorer, windows, messages, tmp_path / "v.wav", lexicon=lexicon, cache_dir=tmp_path
        )

    monkeypatch.setattr(analyze, "audio_events_available", lambda: False)
    hint = "uv sync --extra captions --extra audio-events"
    with pytest.raises(analyze._ScorerUnavailable, match=hint):  # pyright: ignore[reportPrivateUsage]
        extra()

    def broken(*_: object, **__: object) -> pl.DataFrame:
        raise AudioEventsError("model download failed")

    monkeypatch.setattr(analyze, "audio_events_available", lambda: True)
    monkeypatch.setattr(analyze, "compute_audio_event_features", broken)
    with pytest.raises(analyze._ScorerUnavailable, match="model download failed"):  # pyright: ignore[reportPrivateUsage]
        extra()

    monkeypatch.setattr(analyze, "compute_audio_event_features", fake_events)
    frame = extra()
    assert frame is not None
    assert [c for c in frame.columns if c.startswith("react_")] == []  # not asked for
    assert frame["sound_scream"].max() == 0.9


def test_a_model_on_the_usual_features_builds_nothing_extra(
    lexicon: Lexicon, messages: pl.DataFrame, tmp_path: Path
) -> None:
    windows = make_windows("v", DURATION_S)
    chat = compute_chat_features(windows, messages, lexicon=lexicon)
    scorer = ViewRankScorer.load(
        save_ranker(tmp_path / "run", chat.select("window_id", "chat_msg_rate_z")),
        ViewRankScorer(n_estimators=5, min_child_samples=2, n_seeds=2).params(),
    )

    extra = analyze._extra_model_features(  # pyright: ignore[reportPrivateUsage]
        scorer, windows, messages, tmp_path / "v.wav", lexicon=lexicon, cache_dir=tmp_path
    )

    assert extra is None
