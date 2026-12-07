"""Reaction features per time window: who reacts, how, and how unusual it is for this stream.

`compute_reaction_features` turns a VOD's ``chat_messages`` rows and its ``windows`` into the
``features_reactions`` table (docs/ml/features.md § Reaction features, #371): one row per
window, keyed by ``window_id``. Where the chat features (`autoclipper.features.chat`) measure
how busy one window is, these look at the **next 30 seconds** (chat reacts 5-15 s after the
event) and don't depend on channel size: shares, percentiles within the VOD and comparisons with
its last minutes, plus two per-message values, so a small and a large channel give comparable
numbers.

Rules:

- **Clip links first**, as for the chat features: messages matching the lexicon's ``clip_filter``
  are removed before any count.
- **Counts per window**, then ``x`` = the sum over this window and the next `NEXT_WINDOWS - 1`.
  Each count gives three columns: ``_share`` (``x`` over the messages in those windows, plus
  `SHARE_PRIOR`), ``_pct`` (the percentile of ``x`` among the VOD's windows) and ``_z5m``
  (``x`` against the mean and standard deviation of the `RECENT` windows before it).
- **Returning chatters** are messages from someone silent for `RETURNING_GAP_S` or more, or
  writing for the first time in this VOD; **first-time** counts only the latter.
- **Empty windows are 0, never null.** Windows are assumed consecutive within a VOD (as
  `autoclipper.labels.windows` makes them); "next" and "before" follow that order.

All of it is offline: the look-ahead needs the chat after the window.
"""

import logging
from typing import Final

import numpy as np
import polars as pl
from numpy.typing import NDArray

from autoclipper.features.chat import (
    WINDOW_COLUMNS,
    Lexicon,
    _check_columns,  # pyright: ignore[reportPrivateUsage]
)

log = logging.getLogger(__name__)

# Bump when a definition below changes. The lexicon's version is appended, as for chat features.
REACTION_FEATURE_VERSION: Final = "reactions-v1"

NEXT_WINDOWS: Final = 3
"""Windows a reaction is summed over: this one and the next two (30 s of 10 s windows)."""
RECENT: Final = (3, 32)
"""The "last 5 minutes": windows t-32 to t-3, which the sums at t-3 and before still cover."""
LONG: Final = (3, 92)
"""The "last 15 minutes": windows t-92 to t-3."""
RETURNING_GAP_S: Final = 600.0
SHARE_PRIOR: Final = 5.0
"""Added to the message count under a share, so three messages can't be a 100% reaction."""
VOLUME_PRIOR: Final = 3.0
BURST_BUCKET_S: Final = 2.0
REPEAT_MIN_MSGS: Final = 5
"""A window needs this many messages before its most repeated message or token counts."""

MESSAGE_COLUMNS: Final = ("video_id", "offset_s", "user_hash", "text", "n_emotes")
"""Required ``chat_messages`` columns; ``is_subscriber`` is used when present."""

# Laughter the lexicon's `laugh` list leaves out: skull and crying emoji, "dead"-style phrases.
_LAUGH_EXTRA: Final = (
    r"[💀😭☠]|(?i:\b(?:dead|crying|im dying|i'm dying|bro is|nah bro|ain't no way|aint no way"
    r"|aintnoway)\b)"
)
_QUESTION: Final = r"^\s*\?+\s*$"
_CLIP: Final = r"(?i)\bclip"
_EMOJI: Final = r"[\x{1F300}-\x{1FAFF}\x{2600}-\x{27BF}]"
_WIN_LOSS: Final = r"^\s*(?:W+|L+)\s*$"
_CAPS_MIN_LETTERS: Final = 4

CATEGORIES: Final = (
    "laugh",
    "laugh_wide",
    "hype",
    "shock",
    "question",
    "clip",
    "caps",
    "emoji",
    "win_loss",
    "first_time",
    "returning",
    "short",
    "emote_only",
)
"""Message kinds counted per window; each becomes ``react_<kind>_share``, ``_pct`` and ``_z5m``.

``laugh``, ``hype`` and ``shock`` are the lexicon's categories. ``laugh_wide`` adds skull and
crying emoji and "dead"-style phrases; ``question`` is a message of only "?"; ``clip`` mentions
"clip"; ``caps`` is four or more capital letters and no small ones; ``win_loss`` is only "W"s or
only "L"s; ``short`` is at most two words; ``emote_only`` has no word that isn't an emote.
"""

FEATURE_COLUMNS: Final = (
    "react_chat_pct",
    "react_chat_vs_5m",
    "react_chat_vs_15m",
    "react_chat_vs_prev30",
    "react_chat_z5m",
    "react_unique_ratio",
    "react_unique_pct",
    *(f"react_{kind}_{form}" for kind in CATEGORIES for form in ("share", "pct", "z5m")),
    "react_top_message_share",
    "react_top_token_share",
    "react_token_burst_pct",
    "react_token_burst",
    "react_burst2s_pct",
    "react_burst2s_ratio",
    "react_mean_len",
    "react_mean_len_pct",
    "react_sub_share",
)
"""The ``features_reactions`` feature columns, all Float64, in output order."""

type Array = NDArray[np.float64]


def reaction_feature_version(lexicon: Lexicon) -> str:
    """``feature_version`` of reaction features computed with this lexicon."""
    return f"{REACTION_FEATURE_VERSION}+lexicon-v{lexicon.version}"


def compute_reaction_features(
    windows: pl.DataFrame, messages: pl.DataFrame, *, lexicon: Lexicon
) -> pl.DataFrame:
    """Compute the reaction features of every window.

    Args:
        windows: Rows of the ``windows`` table, one or more VODs.
        messages: Rows of the ``chat_messages`` table for those VODs (at least
            `MESSAGE_COLUMNS`). Messages of VODs without windows are ignored.
        lexicon: From `autoclipper.features.chat.load_lexicon`.

    Returns:
        One row per window, in ``video_id`` and window order: ``window_id``, the
        `FEATURE_COLUMNS` (Float64, never null) and ``feature_version``.

    Raises:
        ValueError: A column is missing or null, ``window_id`` repeats, or a message offset is
            not finite.
    """
    _check_columns(windows, WINDOW_COLUMNS, "windows")
    _check_columns(messages, MESSAGE_COLUMNS, "messages")
    windows = windows.select(WINDOW_COLUMNS).sort(["video_id", "start_s"])
    if windows["window_id"].n_unique() != windows.height:
        raise ValueError("windows lists a window_id more than once")
    if not messages["offset_s"].is_finite().all():
        raise ValueError("messages has an offset_s that is not finite")

    placed = _placed_messages(windows, messages, lexicon)
    counts = _window_counts(windows, placed)
    parts = [
        _vod_features(part)
        for part in counts.partition_by("video_id", maintain_order=True, include_key=False)
    ]
    schema = {"window_id": pl.String, **dict.fromkeys(FEATURE_COLUMNS, pl.Float64)}
    frame = pl.concat(parts) if parts else pl.DataFrame(schema=schema)
    log.info("reaction features windows=%d messages=%d", windows.height, placed.height)
    return frame.select(
        "window_id",
        *(pl.col(c).cast(pl.Float64) for c in FEATURE_COLUMNS),
        feature_version=pl.lit(reaction_feature_version(lexicon)),
    )


def _placed_messages(
    windows: pl.DataFrame, messages: pl.DataFrame, lexicon: Lexicon
) -> pl.DataFrame:
    """The messages inside a window, with their window and one flag per kind in `CATEGORIES`."""
    text = pl.col("text")
    subscriber = (
        pl.col("is_subscriber").cast(pl.Float64)
        if "is_subscriber" in messages.columns
        else pl.lit(None, dtype=pl.Float64)
    )
    chat = (
        messages.filter(pl.col("video_id").is_in(windows["video_id"].unique().implode()))
        .filter(~text.str.contains(lexicon.clip_filter))
        .select(*MESSAGE_COLUMNS, subscriber.alias("subscriber"))
        .sort(["video_id", "offset_s"])
    )
    n_tokens = text.str.count_matches(r"\S+")
    gap = pl.col("offset_s") - pl.col("offset_s").shift(1).over(["video_id", "user_hash"])
    laugh = text.str.contains(lexicon.reactions["laugh"])
    chat = chat.with_columns(
        normalized=text.str.to_lowercase().str.replace_all(r"\s+", " ").str.strip_chars(),
        n_chars=text.str.len_chars(),
        bucket=(pl.col("offset_s") / BURST_BUCKET_S).floor(),
        is_laugh=laugh,
        is_laugh_wide=laugh | text.str.contains(_LAUGH_EXTRA),
        is_hype=text.str.contains(lexicon.reactions["hype"]),
        is_shock=text.str.contains(lexicon.reactions["shock"]),
        is_question=text.str.contains(_QUESTION),
        is_clip=text.str.contains(_CLIP),
        is_caps=(text.str.count_matches(r"[A-Z]") >= _CAPS_MIN_LETTERS)
        & (text.str.count_matches(r"[a-z]") == 0),
        is_emoji=text.str.contains(_EMOJI),
        is_win_loss=text.str.contains(_WIN_LOSS),
        is_first_time=gap.is_null(),
        is_returning=gap.is_null() | (gap >= RETURNING_GAP_S),
        is_short=n_tokens <= 2,
        is_emote_only=(pl.col("n_emotes") >= 1) & (n_tokens <= pl.col("n_emotes")),
    )
    # As for the chat features: the last window of the VOD starting at or before the message,
    # if the message is still inside it.
    return chat.join_asof(
        windows.select("video_id", "window_id", "start_s", "end_s"),
        left_on="offset_s",
        right_on="start_s",
        by="video_id",
        strategy="backward",
        check_sortedness=False,
    ).filter(pl.col("window_id").is_not_null() & (pl.col("offset_s") < pl.col("end_s")))


def _window_counts(windows: pl.DataFrame, placed: pl.DataFrame) -> pl.DataFrame:
    """One row per window, in order: message counts by kind and the repeat and burst peaks."""
    counts = placed.group_by("window_id").agg(
        n=pl.len(),
        unique=pl.col("user_hash").n_unique(),
        chars=pl.col("n_chars").sum(),
        sub_share=pl.col("subscriber").mean(),
        **{kind: pl.col(f"is_{kind}").sum() for kind in CATEGORIES},
    )
    top_message = (
        placed.group_by("window_id", "normalized")
        .len()
        .group_by("window_id")
        .agg(top_message=pl.col("len").max())
    )
    burst = (
        placed.group_by("window_id", "bucket")
        .len()
        .group_by("window_id")
        .agg(burst2s=pl.col("len").max())
    )
    # A token counts once per message. Its burst is how far this window's count is above the
    # token's average per window, in Poisson-like units, so everyday words don't stand out.
    per_token = (
        placed.select(
            "video_id", "window_id", token=pl.col("normalized").str.split(" ").list.unique()
        )
        .explode("token")
        .filter(pl.col("token").str.len_chars() > 0)
        .group_by("video_id", "window_id", "token")
        .len()
    )
    n_windows = windows.group_by("video_id").agg(n_windows=pl.len())
    expected = pl.col("len").sum().over(["video_id", "token"]) / pl.col("n_windows")
    tokens = (
        per_token.join(n_windows, on="video_id")
        .with_columns(burst=(pl.col("len") - expected) / (expected + 1).sqrt())
        .group_by("window_id")
        .agg(top_token=pl.col("len").max(), token_burst=pl.col("burst").max())
    )
    frame = windows.select("video_id", "window_id")
    for table in (counts, top_message, burst, tokens):
        frame = frame.join(table, on="window_id", how="left", maintain_order="left")
    return frame.with_columns(pl.exclude("video_id", "window_id").cast(pl.Float64).fill_null(0.0))


def _vod_features(counts: pl.DataFrame) -> pl.DataFrame:
    """The feature columns of one VOD's windows from their counts, in window order."""

    def column(name: str) -> Array:
        return counts[name].to_numpy().astype(np.float64)

    n = column("n")
    volume = next_sum(n)
    recent = _previous_mean(volume, *RECENT)
    previous_30s = next_sum(np.concatenate([np.zeros(NEXT_WINDOWS), n])[: len(n)])
    out: dict[str, Array] = {
        "react_chat_pct": vod_percentile(volume),
        "react_chat_vs_5m": np.log((volume + VOLUME_PRIOR) / (recent + VOLUME_PRIOR)),
        "react_chat_vs_15m": np.log(
            (volume + VOLUME_PRIOR) / (_previous_mean(volume, *LONG) + VOLUME_PRIOR)
        ),
        "react_chat_vs_prev30": np.log((volume + VOLUME_PRIOR) / (previous_30s + VOLUME_PRIOR)),
        "react_chat_z5m": _recent_z(volume),
        "react_unique_ratio": column("unique") / np.maximum(n, 1.0),
        "react_unique_pct": vod_percentile(next_sum(column("unique"))),
    }
    for kind in CATEGORIES:
        x = next_sum(column(kind))
        out[f"react_{kind}_share"] = x / (volume + SHARE_PRIOR)
        out[f"react_{kind}_pct"] = vod_percentile(x)
        out[f"react_{kind}_z5m"] = _recent_z(x)
    enough = n >= REPEAT_MIN_MSGS
    out["react_top_message_share"] = next_max(column("top_message") / np.maximum(n, 1.0) * enough)
    out["react_top_token_share"] = next_max(column("top_token") / np.maximum(n, 1.0) * enough)
    token_burst = next_max(column("token_burst"))
    out["react_token_burst_pct"] = vod_percentile(token_burst)
    out["react_token_burst"] = token_burst / np.sqrt(np.median(n) + 1.0) if len(n) else token_burst
    burst = next_max(column("burst2s"))
    out["react_burst2s_pct"] = vod_percentile(burst)
    # Against what an even spread of the last 5 minutes' chat would put into one 2 s bucket.
    buckets_per_window = 5.0
    out["react_burst2s_ratio"] = burst / (_previous_mean(n, 1, 30) / buckets_per_window + 1.0)
    mean_len = next_sum(column("chars")) / np.maximum(volume, 1.0)
    out["react_mean_len"] = mean_len
    out["react_mean_len_pct"] = vod_percentile(mean_len)
    out["react_sub_share"] = column("sub_share")
    return pl.DataFrame({"window_id": counts["window_id"], **out})


def next_sum(x: Array, k: int = NEXT_WINDOWS) -> Array:
    """Sum over windows t to t+k-1 (fewer at the VOD's end)."""
    total = np.concatenate([[0.0], np.cumsum(x)])
    index = np.arange(len(x))
    return total[np.minimum(index + k, len(x))] - total[index]


def next_max(x: Array, k: int = NEXT_WINDOWS) -> Array:
    """Maximum over windows t to t+k-1 (fewer at the VOD's end)."""
    out = x.copy()
    for step in range(1, min(k, len(x))):
        out[: len(x) - step] = np.maximum(out[: len(x) - step], x[step:])
    return out


def _previous_mean(x: Array, nearest: int, farthest: int) -> Array:
    """Mean over windows t-farthest to t-nearest that exist; 0 when none does."""
    total = np.concatenate([[0.0], np.cumsum(x)])
    index = np.arange(len(x))
    low = np.maximum(index - farthest, 0)
    high = np.maximum(index - nearest + 1, 0)
    return (total[high] - total[low]) / np.maximum(high - low, 1)


def _recent_z(x: Array) -> Array:
    """`x` against the mean and standard deviation of the `RECENT` windows (std + 1 below)."""
    mean = _previous_mean(x, *RECENT)
    variance = np.maximum(_previous_mean(x * x, *RECENT) - mean * mean, 0.0)
    return (x - mean) / (np.sqrt(variance) + 1.0)


def vod_percentile(x: Array) -> Array:
    """Each value's rank among the VOD's windows, in (0, 1); ties share their average rank."""
    if len(x) == 0:
        return x
    ranks = pl.Series(x).rank("average").to_numpy()
    return (ranks - 0.5) / len(x)
