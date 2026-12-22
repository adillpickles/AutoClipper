import math

import pytest

from autoclipper.labels.windows import WINDOWS_SCHEMA, make_windows


def test_zero_duration_vod_has_no_windows() -> None:
    windows = make_windows("v", 0.0, [(0.0, 10.0)])
    assert windows.height == 0
    assert windows.schema == WINDOWS_SCHEMA


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"window_s": math.nan}, "window_s"),
        ({"stride_s": math.inf}, "stride_s"),
        ({"muted_segments": [(math.nan, 5.0)]}, "muted"),
        ({"muted_segments": [(1.0, math.inf)]}, "muted"),
    ],
)
def test_non_finite_window_inputs_are_rejected(kwargs: dict[str, object], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        make_windows("v", 30.0, **kwargs)  # type: ignore[arg-type]


def test_several_muted_segments_flag_every_overlapping_window() -> None:
    windows = make_windows("v", 30.0, [(0.0, 5.0), (25.0, 5.0)])
    assert windows["is_muted"].to_list() == [True, False, True]
