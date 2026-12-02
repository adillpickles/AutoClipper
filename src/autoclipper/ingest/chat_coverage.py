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

`chat_coverage` measures a replay's message offsets. `binned_chat_coverage` measures chat that
was already counted in bins (feature windows, or the points of a result's timeline activity),
so a saved result can be checked without its replay (#304).

Everything here works on message offsets or counts only (float seconds from VOD start), never
chat text.
"""

import math
from collections.abc import Iterable, Sequence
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

    def missing_in(self, span: tuple[float, float] | None) -> tuple[tuple[float, float], ...]:
        """The suspect gaps' parts inside ``span`` (all of every gap for None), in VOD order."""
        if span is None:
            return self.suspect_gaps
        lo, hi = span
        return tuple((max(start, lo), min(end, hi)) for start, end in self.suspect_gaps_in(span))

    def warning_message(
        self, *, span: tuple[float, float] | None = None, saved_result: bool = False
    ) -> str:
        """The ``chat_partly_missing`` analysis warning, in plain words for the user.

        Which parts of the stream have no chat, and what that means for the ranking: moments
        there get no help from chat. With `span` (the analyzed part of the VOD) it counts only
        the parts of the gaps inside it. It offers no retry: ingest already downloaded the
        replay a second time, and analyzing again reuses the saved replay (its details are in
        the ingest log, `_log_partly_missing`). With `saved_result`, the gaps were found in a
        result saved before ingest checked its chat (#304), whose scores counted the lost chat
        as quiet chat: re-analyzing rebuilds them from the saved replay (downloading it again
        first if it predates #240).
        """
        if span is not None and span[0] <= 0 and span[1] >= self.duration_s:
            span = None  # a range covering the whole VOD is the whole VOD
        return lost_chat_message(
            self.missing_in(span), ranged=span is not None, saved_result=saved_result
        )


def lost_chat_message(
    gaps_s: Sequence[tuple[float, float]], *, ranged: bool = False, saved_result: bool = False
) -> str:
    """The ``chat_partly_missing`` sentence for `gaps_s` (``(start_s, end_s)``, in VOD order).

    `ChatCoverage.warning_message` builds it from a replay's gaps; results saved before the
    sentence was plain have theirs rebuilt from the minutes they name
    (`autoclipper.analyze.plain_warnings`). `ranged` says "the selected part of this stream",
    and `saved_result` adds the result's hint to re-analyze.
    """
    minutes = sum(end - start for start, end in gaps_s) / 60
    listed = [f"{_minutes(start)}-{_minutes(end)}" for start, end in gaps_s]
    joined = listed[0] if len(listed) == 1 else f"{', '.join(listed[:-1])} and {listed[-1]}"
    where = "the selected part of this stream" if ranged else "this stream"
    whole = round(minutes)
    amount = (
        "less than a minute"
        if whole == 0
        else "about 1 minute"
        if whole == 1
        else f"about {whole} minutes"
    )
    message = (
        f"Twitch's chat replay is missing {amount} of {where} ({joined} min), so moments "
        "there could only rank on their audio and viewer clips."
    )
    if saved_result:
        message += " This result is older than the check for lost chat. Re-analyze to update it."
    return message


def chat_coverage(offsets_s: Iterable[float], duration_s: float) -> ChatCoverage:
    """Measure which stretches of a ``duration_s``-second VOD the message offsets cover.

    Offsets outside ``[0, duration_s]`` (chat after the VOD ends, a bad offset) are left out.

    Raises:
        ValueError: ``duration_s`` is not a positive finite number.
    """
    counts = _empty_stretches(duration_s)
    n_messages = 0
    for offset in offsets_s:
        if 0.0 <= offset <= duration_s:
            counts[min(int(offset // STRETCH_S), len(counts) - 1)] += 1
            n_messages += 1
    return _measure(counts, n_messages, duration_s)


def binned_chat_coverage(
    starts_s: Iterable[float],
    counts: Iterable[float],
    duration_s: float,
    *,
    ends_s: Iterable[float] | None = None,
) -> ChatCoverage:
    """Like `chat_coverage`, for chat already counted in bins: feature windows or timeline points.

    A bin inside one stretch counts toward it, which is exact for 10 s feature windows (a
    five-minute stretch is whole windows). Without `ends_s` every bin is taken to be such a
    bin, counted by its start.

    With `ends_s`, a bin that crosses a stretch boundary (a timeline point of 40, 70 or 80 s:
    300 s isn't a multiple of them) could hold its messages on either side. It counts toward
    the first stretch it overlaps that has chat from bins inside it, else toward the stretch
    holding its start. A bin at a gap's edge then counts on the chat side, as its messages
    must, and can't shrink the gap below its real length (#304).

    Counts are rounded to whole messages (a rate times a length is rarely an exact integer); a
    bin starting outside ``[0, duration_s]`` is left out.

    Raises:
        ValueError: ``duration_s`` is not a positive finite number, a count is negative or not
            finite, or the arguments have different lengths.
    """
    stretches = _empty_stretches(duration_s)
    last_index = len(stretches) - 1
    starts = list(starts_s)
    bin_counts = list(counts)
    ends = starts if ends_s is None else list(ends_s)
    if not len(starts) == len(bin_counts) == len(ends):
        raise ValueError("starts_s, counts and ends_s must have the same length")
    bins: list[tuple[int, int, int]] = []  # first stretch, last stretch, messages
    for start, end, count in zip(starts, ends, bin_counts, strict=True):
        if not (math.isfinite(count) and count >= 0):
            raise ValueError(f"message counts must be finite and >= 0, got {count}")
        whole = round(count)
        if whole and 0.0 <= start <= duration_s:
            first = min(int(start // STRETCH_S), last_index)
            # The end is exclusive: a bin ending exactly on a boundary stays in one stretch.
            last = min(max(first, math.ceil(min(end, duration_s) / STRETCH_S) - 1), last_index)
            bins.append((first, last, whole))
    anchored = {first for first, last, _ in bins if first == last}
    n_messages = 0
    for first, last, whole in bins:
        target = first
        if first not in anchored:
            target = next((k for k in range(first + 1, last + 1) if k in anchored), first)
        stretches[target] += whole
        n_messages += whole
    return _measure(stretches, n_messages, duration_s)


def _empty_stretches(duration_s: float) -> list[int]:
    if not (math.isfinite(duration_s) and duration_s > 0):
        raise ValueError(f"duration_s must be a positive number of seconds, got {duration_s}")
    return [0] * max(1, math.ceil(duration_s / STRETCH_S))


def _measure(counts: list[int], n_messages: int, duration_s: float) -> ChatCoverage:
    """The coverage of a VOD whose stretches hold `counts` messages."""
    n_stretches = len(counts)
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
