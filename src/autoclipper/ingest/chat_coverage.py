"""How much of a VOD its chat replay covers, so a replay with holes can't pass unnoticed (#240).

The VOD is cut into five-minute stretches (`STRETCH_S`). A stretch is *covered* when it holds at
least one message. A replay is *partly missing* (`ChatCoverage.partly_missing`) when the VOD
clearly has chat (on average at least `MIN_MESSAGES_PER_STRETCH` messages per stretch) and a run
of empty stretches spans at least `MIN_GAP_S`. A busy chat doesn't stop for a quarter of an
hour, so a gap like that means the download lost messages: TwitchDownloaderCLI's parallel
chunking returned about an eighth of the demo VOD's chat, with half an hour missing at a time
and no error. A quiet stream (few messages overall) is never flagged; its gaps can be real.

Everything here works on message offsets only (float seconds from VOD start), never chat text.
"""

import math
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Final

STRETCH_S: Final = 300.0
"""Length of one stretch, in seconds."""

MIN_GAP_S: Final = 900.0
"""The shortest run of empty stretches that makes a busy replay partly missing (15 minutes)."""

MIN_MESSAGES_PER_STRETCH: Final = 10.0
"""Mean messages per stretch from which a VOD clearly has chat (two a minute)."""


@dataclass(frozen=True, slots=True)
class ChatCoverage:
    """The chat replay's coverage of one VOD.

    Attributes:
        duration_s: The VOD's length in seconds.
        n_messages: Messages with an offset inside ``[0, duration_s]``.
        n_stretches: Five-minute stretches of the VOD (the last one may be shorter).
        n_covered: Stretches with at least one message.
        gaps: Runs of empty stretches at least `MIN_GAP_S` long, as ``(start_s, end_s)``.
    """

    duration_s: float
    n_messages: int
    n_stretches: int
    n_covered: int
    gaps: tuple[tuple[float, float], ...]

    @property
    def share_covered(self) -> float:
        """The share of stretches with any chat, in ``[0, 1]``."""
        return self.n_covered / self.n_stretches

    @property
    def has_busy_chat(self) -> bool:
        """Whether the VOD clearly has chat: enough messages that long silences are suspicious."""
        return self.n_messages >= MIN_MESSAGES_PER_STRETCH * self.n_stretches

    @property
    def partly_missing(self) -> bool:
        """Whether a busy replay has a long gap, so messages were most likely lost."""
        return self.has_busy_chat and bool(self.gaps)

    @property
    def missing_s(self) -> float:
        """Seconds of the VOD inside `gaps`."""
        return sum(end - start for start, end in self.gaps)

    def describe_gaps(self) -> str:
        """The gaps as minutes, e.g. ``"5-30, 45-65 min"``."""
        return f"{self._spans()} min"

    def _spans(self) -> str:
        return ", ".join(f"{_minutes(start)}-{_minutes(end)}" for start, end in self.gaps)

    def warning_message(self) -> str:
        """The ``chat_partly_missing`` analysis warning: where chat is missing, and the fix."""
        return (
            f"The chat replay has no messages for minutes {self._spans()} of the "
            "VOD although the rest of it has busy chat, so the download most likely lost them "
            f"(chat in {self.n_covered} of {self.n_stretches} five-minute stretches); chat "
            "signals are missing there. Delete the VOD's file in interim/chat of the data "
            "directory and analyze again to download the chat again"
        )


def chat_coverage(offsets_s: Iterable[float], duration_s: float) -> ChatCoverage:
    """Measure which stretches of a ``duration_s``-second VOD the message offsets cover.

    Offsets outside ``[0, duration_s]`` (chat after the VOD ends, a bad offset) are left out.

    Raises:
        ValueError: ``duration_s`` is not a positive finite number.
    """
    if not (math.isfinite(duration_s) and duration_s > 0):
        raise ValueError(f"duration_s must be a positive number of seconds, got {duration_s}")
    n_stretches = max(1, math.ceil(duration_s / STRETCH_S))
    counts = [0] * n_stretches
    n_messages = 0
    for offset in offsets_s:
        if 0.0 <= offset <= duration_s:
            counts[min(int(offset // STRETCH_S), n_stretches - 1)] += 1
            n_messages += 1
    gaps: list[tuple[float, float]] = []
    run_start: int | None = None
    for index, count in enumerate([*counts, 1]):  # the sentinel closes a trailing run
        if count == 0 and run_start is None:
            run_start = index
        elif count > 0 and run_start is not None:
            start_s = run_start * STRETCH_S
            end_s = min(index * STRETCH_S, duration_s)
            if end_s - start_s >= MIN_GAP_S:
                gaps.append((start_s, end_s))
            run_start = None
    return ChatCoverage(
        duration_s=duration_s,
        n_messages=n_messages,
        n_stretches=n_stretches,
        n_covered=sum(1 for count in counts if count > 0),
        gaps=tuple(gaps),
    )


def _minutes(seconds: float) -> str:
    return f"{seconds / 60:.0f}"
