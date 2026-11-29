"""How much of a VOD its chat replay covers, so a replay with holes can't pass unnoticed (#240).

The VOD is cut into five-minute stretches (`STRETCH_S`). A stretch is *covered* when it holds at
least one message. A *gap* is a run of empty stretches at least `MIN_GAP_S` long. A gap is
*suspect* when chat is busy right at its edges: the stretch before it and the stretch after it
each hold at least `MIN_EDGE_MESSAGES` messages (a gap at the start or end of the VOD has one
edge). A busy chat doesn't stop dead for a quarter of an hour and then resume busy, so a suspect
gap means the download lost messages: TwitchDownloaderCLI's parallel chunking returned about an
eighth of the demo VOD's chat, with half an hour missing at a time and no error. A replay with a
suspect gap is *partly missing* (`ChatCoverage.partly_missing`).

Gaps are judged by their edges, not by the VOD's average rate, so a quiet stream that ends in a
raid burst isn't flagged: its gaps sit between quiet stretches.

Everything here works on message offsets only (float seconds from VOD start), never chat text.
"""

import math
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Final

STRETCH_S: Final = 300.0
"""Length of one stretch, in seconds."""

MIN_GAP_S: Final = 900.0
"""The shortest run of empty stretches that counts as a gap (15 minutes)."""

MIN_EDGE_MESSAGES: Final = 10
"""Messages a stretch next to a gap needs for the gap to be suspect (two a minute)."""


@dataclass(frozen=True, slots=True)
class ChatCoverage:
    """The chat replay's coverage of one VOD.

    Attributes:
        duration_s: The VOD's length in seconds.
        n_messages: Messages with an offset inside ``[0, duration_s]``.
        n_stretches: Five-minute stretches of the VOD (the last one may be shorter).
        n_covered: Stretches with at least one message.
        gaps: Runs of empty stretches at least `MIN_GAP_S` long, as ``(start_s, end_s)``.
        suspect_gaps: The gaps with busy chat at every edge they have (see the module docstring).
    """

    duration_s: float
    n_messages: int
    n_stretches: int
    n_covered: int
    gaps: tuple[tuple[float, float], ...]
    suspect_gaps: tuple[tuple[float, float], ...]

    @property
    def share_covered(self) -> float:
        """The share of stretches with any chat, in ``[0, 1]``."""
        return self.n_covered / self.n_stretches

    @property
    def partly_missing(self) -> bool:
        """Whether a gap has busy chat at its edges, so messages were most likely lost."""
        return bool(self.suspect_gaps)

    @property
    def missing_s(self) -> float:
        """Seconds of the VOD inside `suspect_gaps`."""
        return sum(end - start for start, end in self.suspect_gaps)

    def suspect_gaps_in(self, span: tuple[float, float] | None) -> tuple[tuple[float, float], ...]:
        """The suspect gaps overlapping ``span`` (``(start_s, end_s)``); all of them for None.

        A gap that only touches the span's edge doesn't overlap it.
        """
        if span is None:
            return self.suspect_gaps
        lo, hi = span
        return tuple((start, end) for start, end in self.suspect_gaps if start < hi and end > lo)

    def describe_gaps(
        self, *, compact: bool = False, span: tuple[float, float] | None = None
    ) -> str:
        """The suspect gaps in minutes: ``"5-30, 45-65 min"``, or ``"5-30,45-65"`` for logs.

        With `span`, only the gaps overlapping it (`suspect_gaps_in`).
        """
        gaps = self.suspect_gaps_in(span)
        spans = [f"{_minutes(start)}-{_minutes(end)}" for start, end in gaps]
        return ",".join(spans) if compact else f"{', '.join(spans)} min"

    def warning_message(self, *, span: tuple[float, float] | None = None) -> str:
        """The ``chat_partly_missing`` analysis warning: where chat is missing, and the fix.

        With `span` (the analyzed part of the VOD), it names only the gaps overlapping it.
        """
        spans = self.describe_gaps(span=span)[: -len(" min")]
        return (
            f"The chat replay has no messages for minutes {spans} of the VOD although chat is "
            "busy right before and after, so the download most likely lost them (chat in "
            f"{self.n_covered} of {self.n_stretches} five-minute stretches); chat signals are "
            "missing there. Ingest already downloaded it a second time; to try once more, "
            "delete the VOD's file in interim/chat of the data directory and analyze again"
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
    suspect: list[tuple[float, float]] = []
    run_start: int | None = None
    for index, count in enumerate([*counts, 1]):  # the sentinel closes a trailing run
        if count == 0 and run_start is None:
            run_start = index
        elif count > 0 and run_start is not None:
            start_s = run_start * STRETCH_S
            end_s = min(index * STRETCH_S, duration_s)
            if end_s - start_s >= MIN_GAP_S:
                gaps.append((start_s, end_s))
                edges = [counts[i] for i in (run_start - 1, index) if 0 <= i < n_stretches]
                if edges and all(edge >= MIN_EDGE_MESSAGES for edge in edges):
                    suspect.append((start_s, end_s))
            run_start = None
    return ChatCoverage(
        duration_s=duration_s,
        n_messages=n_messages,
        n_stretches=n_stretches,
        n_covered=sum(1 for count in counts if count > 0),
        gaps=tuple(gaps),
        suspect_gaps=tuple(suspect),
    )


def partly_missing_warning(
    offsets_s: Iterable[float],
    duration_s: float,
    *,
    span: tuple[float, float] | None = None,
) -> str | None:
    """The ``chat_partly_missing`` warning message for a replay, or None when there's none.

    With `span` (``(start_s, end_s)``, the part of the VOD being analyzed, #265) only the
    suspect gaps overlapping it count, and the message names only those. Coverage is still
    measured over the whole VOD: whether a gap is suspect depends on the chat at both its edges,
    which may lie outside the span.

    A VOD without a positive length (Helix reports ``0s`` for some) can't be measured: None.
    """
    if not (math.isfinite(duration_s) and duration_s > 0):
        return None
    coverage = chat_coverage(offsets_s, duration_s)
    return coverage.warning_message(span=span) if coverage.suspect_gaps_in(span) else None


def _minutes(seconds: float) -> str:
    return f"{seconds / 60:.0f}"
