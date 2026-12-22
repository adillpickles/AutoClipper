"""How many clips an analysis shows, renders and puts in a highlights video by default.

The app shows a number of clips that scales with the analyzed length: small ranges get fewer
clips, long streams get more, clamped to a sensible range. The formula is shared by the backend
(the Auto default) and the web app (the setup screen's Auto count); evaluation keeps its own
fixed top-10 metrics and never uses these counts.

``clip_count = clamp(floor(2 + 6 * sqrt(hours) + 0.5), 5, 20)`` where ``hours`` is the analyzed
span (the clamped range when one is chosen, else the VOD's length) in hours. That gives 5 clips
for 15 minutes, 8 for 1 hour, 12 for 3 hours, 17 for 6 hours and 20 for 10 hours. A user may
also pick an integer from 1 to 20 (``MAX_CLIP_COUNT`` is also the highlights segment limit).
"""

import math
from typing import Final

MIN_CLIP_COUNT: Final = 1
"""Smallest explicit clip count a job may ask for (api-contract.md § 3.1)."""

MAX_CLIP_COUNT: Final = 20
"""Largest clip count, explicit or automatic; also the highlights segment limit (api-contract.md
§ 7.1)."""

AUTO_CLIP_COUNT_MIN: Final = 5
"""Fewest clips the automatic count gives any analyzed range."""

AUTO_CLIP_COUNT_MAX: Final = 20
"""Most clips the automatic count gives any analyzed range."""


def _check_duration(analyzed_duration_s: float) -> float:
    if (
        isinstance(analyzed_duration_s, bool)
        or not isinstance(analyzed_duration_s, (int, float))
        or not math.isfinite(analyzed_duration_s)
        or analyzed_duration_s <= 0
    ):
        raise ValueError(
            f"analyzed_duration_s must be a positive finite number, got {analyzed_duration_s!r}"
        )
    return float(analyzed_duration_s)


def validate_clip_count(value: int) -> int:
    """Return `value` if it is an integer clip count from 1 to 20, else raise ValueError."""
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"clip_count must be an integer, got {value!r}")
    if not MIN_CLIP_COUNT <= value <= MAX_CLIP_COUNT:
        raise ValueError(
            f"clip_count must be between {MIN_CLIP_COUNT} and {MAX_CLIP_COUNT}, got {value!r}"
        )
    return value


def auto_clip_count(analyzed_duration_s: float) -> int:
    """The automatic number of clips for an analyzed span of `analyzed_duration_s` seconds.

    The count grows with the square root of the length in hours (deterministic exactly:
    ``floor(2 + 6 * sqrt(hours) + 0.5)``), clamped to `AUTO_CLIP_COUNT_MIN` and
    `AUTO_CLIP_COUNT_MAX`.

    Raises:
        ValueError: `analyzed_duration_s` isn't a positive finite number.
    """
    hours = _check_duration(analyzed_duration_s) / 3600.0
    raw = math.floor(2.0 + 6.0 * math.sqrt(hours) + 0.5)
    return min(AUTO_CLIP_COUNT_MAX, max(AUTO_CLIP_COUNT_MIN, raw))


def resolve_clip_count(requested: int | None, analyzed_duration_s: float) -> int:
    """The resolved clip count: `requested` when chosen, else the automatic count for the span.

    Raises:
        ValueError: `requested` isn't an integer from 1 to 20, or `analyzed_duration_s` isn't a
            positive finite number.
    """
    if requested is None:
        return auto_clip_count(analyzed_duration_s)
    return validate_clip_count(requested)
