"""Tests for the crop that follows the people in a talk video (`autoclipper.export.speaker`).

People are drawn: numbers in the planner's tests, a coloured square on a plain picture in the ones
that run FFmpeg, with a fake face finder that looks for the square.
"""

import json
from collections.abc import Sequence
from itertools import pairwise
from pathlib import Path

import numpy as np
import pytest

from autoclipper.export import clip as clip_module
from autoclipper.export.clip import ClipSpec, frame_clip, resolve_layout
from autoclipper.export.cut import Interval
from autoclipper.export.encode import ExportRequest, export_clip
from autoclipper.export.face_model import FaceMarks, YuNetFaceDetector
from autoclipper.export.facecam import FacecamCache, FacecamDetection
from autoclipper.export.framing import still_moves
from autoclipper.export.reframe import (
    CenterCrop,
    CropMove,
    FollowLayout,
    InvalidLayoutError,
    LayoutPart,
    StackedLayout,
    TimedLayout,
    plan_reframe,
)
from autoclipper.export.speaker import (
    SAMPLES_PER_S,
    Person,
    _link,  # pyright: ignore[reportPrivateUsage]
    _shots,  # pyright: ignore[reportPrivateUsage]
    find_cuts,
    follow_people,
    mouth_motion,
    plan_moves,
    shows_people,
)
from autoclipper.ffmpeg import ffmpeg_command, run_command

WINDOW = 0.316  # a 9:16 crop of a 16:9 frame
QUIET, TALKING = 0.12, 0.35


def seconds(length_s: float, *people: Person) -> list[list[Person]]:
    return [list(people)] * round(length_s * SAMPLES_PER_S)


def plan(*shots: Sequence[Sequence[Person]]) -> tuple[CropMove, ...]:
    timed, start_s = [], 0.0
    for shot in shots:
        end_s = start_s + len(shot) / SAMPLES_PER_S
        timed.append((start_s, end_s, shot))
        start_s = end_s
    return plan_moves(timed, WINDOW)


def holds(move: CropMove, person: Person) -> bool:
    return abs(move.x - person.x) + person.width / 2 <= WINDOW / 2


# --- The plan ---------------------------------------------------------------------------------


def test_someone_who_sits_still_gets_one_crop() -> None:
    [only] = plan(seconds(30, Person(0.7, 0.12, 0)))

    assert only.at_s == 0
    assert only.x == pytest.approx(0.7, abs=0.03)


def test_a_head_that_sways_or_drifts_a_little_moves_nothing() -> None:
    rng = np.random.default_rng(3)
    k = np.arange(30 * SAMPLES_PER_S)
    sway = 0.45 + 0.02 * np.sin(k / 7) + rng.normal(0, 0.006, len(k)) + 0.03 * k / len(k)

    assert len(plan([[Person(float(x), 0.12, 0)] for x in sway])) == 1


def test_a_glance_away_moves_nothing_and_a_new_seat_is_followed_with_one_eased_move() -> None:
    there, aside, seat = (Person(x, 0.12, 0) for x in (0.4, 0.52, 0.6))

    glance = plan([*seconds(10, there), *seconds(0.6, aside), *seconds(10, there)])
    moved = plan([*seconds(10, there), *seconds(10, seat)])

    assert len(glance) == 1
    assert len(moved) == 2
    assert moved[1].ease_s > 0
    assert moved[1].at_s == pytest.approx(10, abs=0.6)
    assert holds(moved[1], seat)


def test_a_large_face_that_leans_out_of_the_crop_is_followed_there_and_back() -> None:
    middle, side = Person(0.48, 0.2, 0, 0.2), Person(0.76, 0.2, 0, 0.2)

    moves = plan([*seconds(11, middle), *seconds(5, side), *seconds(12, middle)])

    assert len(moves) == 3
    assert all(map(holds, moves, (middle, side, middle)))
    assert [m.at_s for m in moves[1:]] == pytest.approx([11, 16], abs=0.3)


def test_a_face_wider_than_the_crop_stays_in_the_middle_of_it() -> None:
    (move,) = plan(seconds(5, Person(0.6, 0.4, 0, 0.2)))

    assert move.x == pytest.approx(0.6, abs=0.02)


def test_a_camera_cut_jumps_exactly_on_the_cut() -> None:
    left, right = Person(0.25, 0.12, 0), Person(0.75, 0.12, 0)

    moves = plan(seconds(4, left), seconds(1, right), seconds(4, left))

    # Even a one-second shot is framed on its own person.
    assert [(m.at_s, m.ease_s) for m in moves] == [(0, 0), (4, 0), (5, 0)]
    assert holds(moves[1], right)
    assert holds(moves[2], left)


def test_of_two_people_the_one_talking_is_shown() -> None:
    def two(left: float, right: float) -> tuple[Person, Person]:
        return Person(0.2, 0.1, 0, left), Person(0.8, 0.1, 1, right)

    moves = plan(
        [*seconds(8, *two(TALKING, QUIET)), *seconds(8, *two(QUIET, TALKING))],
    )

    assert len(moves) == 2
    assert moves[0].x < 0.35
    assert moves[1].x > 0.65
    assert moves[1].ease_s == 0  # across the picture is a cut, not a pan
    assert moves[1].at_s == pytest.approx(8, abs=1.5)


def test_quick_back_and_forth_doesnt_flip_the_crop() -> None:
    shot: list[list[Person]] = []
    for turn in range(20):  # a second each
        talks = turn % 2 == 0
        left = Person(0.2, 0.1, 0, TALKING if talks else QUIET)
        right = Person(0.8, 0.1, 1, QUIET if talks else TALKING)
        shot += seconds(1, left, right)

    assert len(plan(shot)) == 1


def test_noisy_mouths_never_flip_faster_than_every_two_seconds() -> None:
    rng = np.random.default_rng(11)
    for _ in range(20):
        motion = rng.uniform(0.05, 0.5, (30 * SAMPLES_PER_S, 2))
        moves = plan(
            [[Person(0.2, 0.1, 0, float(a)), Person(0.8, 0.1, 1, float(b))] for a, b in motion]
        )
        assert all(b.at_s - a.at_s >= 2 for a, b in pairwise(moves))


def test_without_mouths_to_go_by_the_larger_face_is_shown() -> None:
    [only] = plan(seconds(20, Person(0.2, 0.08, 0), Person(0.75, 0.13, 1)))

    assert only.x > 0.6


def test_people_who_fit_together_are_shown_together() -> None:
    left, right = Person(0.45, 0.07, 0, TALKING), Person(0.6, 0.07, 1, QUIET)

    [only] = plan(seconds(20, left, right))

    assert holds(only, left)
    assert holds(only, right)


def test_nobody_for_a_while_goes_back_to_the_middle_and_a_short_gap_doesnt() -> None:
    aside = Person(0.72, 0.12, 0)

    gap = plan([*seconds(10, aside), *seconds(1.5), *seconds(10, aside)])
    gone = plan([*seconds(10, aside), *seconds(10)])

    assert len(gap) == 1
    assert len(gone) == 2
    assert gone[1].x == pytest.approx(0.5, abs=0.02)


def test_the_plan_is_a_valid_layout_whatever_people_do() -> None:
    rng = np.random.default_rng(5)
    for _ in range(10):
        shots = [
            [
                [
                    Person(float(rng.uniform(0, 1)), float(rng.uniform(0.03, 0.4)), t, 0.2)
                    for t in range(rng.integers(0, 4))
                ]
                for _ in range(rng.integers(0, 40))
            ]
            for _ in range(8)
        ]
        shots[0] = shots[0] or [[]]
        moves = plan(*shots)
        FollowLayout(moves, CenterCrop())  # raises if they overlap or leave the frame
        assert all(WINDOW / 2 - 1e-3 <= m.x <= 1 - WINDOW / 2 + 1e-3 for m in moves)


@pytest.mark.parametrize(
    ("samples", "followed"),
    [
        (seconds(10, Person(0.5, 0.12, 0)), True),
        (seconds(10, Person(0.3, 0.05, 0), Person(0.7, 0.05, 1)), True),  # a wide shot
        (seconds(10, Person(0.1, 0.05, 0)), False),  # a webcam over a game
        (seconds(10, Person(0.1, 0.06, 0), Person(0.9, 0.04, 1)), False),  # two of them
        ([*seconds(3, Person(0.5, 0.2, 0)), *seconds(7)], False),  # mostly something else
        ([], False),
    ],
)
def test_only_a_clip_of_people_is_followed(samples: list[list[Person]], followed: bool) -> None:
    assert shows_people(samples) is followed


# --- What it's planned from -------------------------------------------------------------------


def test_cuts_are_found_and_motion_flashes_and_noise_arent() -> None:
    rng = np.random.default_rng(1)
    scenes = [rng.integers(0, 255, (36, 64)) for _ in range(3)]
    frames = np.concatenate([np.repeat(s[None], 40, axis=0) for s in scenes])
    noisy = np.clip(frames + rng.normal(0, 4, frames.shape), 0, 255).astype(np.uint8)
    shaky = np.stack([np.roll(scenes[0], k * 3, axis=1) for k in range(60)]).astype(np.uint8)

    assert find_cuts(noisy) == [40, 80]
    assert find_cuts(shaky) == []  # every frame changes as much
    assert find_cuts(noisy[:1]) == []


def test_moments_too_short_to_frame_belong_to_the_shot_before() -> None:
    # A flash between two scenes, then a page that scrolls, then a cut just before the clip ends.
    assert _shots([100, 102, 300, 305, 311, 316, 890], 900) == [
        (0, 100, 102),
        (102, 300, 316),
        (316, 890, 890),
        (890, 900, 900),
    ]
    assert _shots([5], 900) == [(0, 5, 5), (5, 900, 900)]  # the first has none before it


def test_photos_of_people_are_not_people() -> None:
    rng = np.random.default_rng(8)
    page = np.clip(rng.normal(120, 40, (180, 320)), 0, 255)
    photos = [FaceMarks((x, 60, 30, 30), (x + 15.0, 82.0)) for x in range(10, 290, 40)]
    noisy = [
        np.clip(page + rng.normal(0, 1, page.shape), 0, 255).astype(np.uint8) for _ in range(20)
    ]
    alive = [
        np.clip(page + rng.normal(0, 40, page.shape), 0, 255).astype(np.uint8) for _ in range(20)
    ]

    assert not shows_people(_link(noisy, [photos] * 20))
    assert shows_people(_link(alive, [photos] * 20))


def test_a_mouth_that_opens_moves_more_than_one_that_doesnt() -> None:
    def head(mouth: int, at: int = 60) -> np.ndarray:
        rng = np.random.default_rng(2)
        frame = np.full((180, 320), 60, np.uint8)
        frame[50:110, at : at + 60] = 150 + rng.integers(-10, 10, (60, 60))
        frame[92 - mouth : 94 + mouth, at + 20 : at + 40] = 30
        return frame

    def marks(at: int = 60) -> FaceMarks:
        return FaceMarks((at, 50, 60, 60), (at + 30.0, 93.0))

    still = mouth_motion(head(1), head(1), marks(), marks())
    turned = mouth_motion(head(1), head(1, 70), marks(), marks(70))
    talking = mouth_motion(head(1), head(6), marks(), marks())

    assert max(still, turned) < 0.1
    assert talking > 2 * max(still, turned)


# --- From a video to a video ------------------------------------------------------------------

SIZE = (320, 180)


def draw_video(path: Path, scenes: Sequence[tuple[float, int, int | None]]) -> None:
    """`scenes`: how long, how bright the picture is and where the red square's left edge is."""
    frames: list[np.ndarray] = []
    for length_s, level, left in scenes:
        frame = np.full((SIZE[1], SIZE[0], 3), level, np.uint8)
        if left is not None:
            frame[60:100, left : left + 40] = (220, 30, 30)
        frames += [frame] * round(length_s * 30)
    raw = path.with_suffix(".raw")
    np.stack(frames).tofile(raw)
    command = ffmpeg_command(
        *("-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{SIZE[0]}x{SIZE[1]}", "-r", "30"),
        *("-i", raw, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-shortest"),
        *("-c:v", "libx264", "-pix_fmt", "yuv420p", path),
    )
    run_command(command, timeout_s=60)


def red_square(frame: np.ndarray) -> tuple[int, int] | None:
    """Where the red square starts and ends across a BGR `frame`."""
    red = (frame[..., 2].astype(int) - frame[..., 0] > 90).mean(axis=0) > 0.05
    columns = np.flatnonzero(red)
    return None if len(columns) == 0 else (int(columns[0]), int(columns[-1]) + 1)


def find_square(frame: np.ndarray) -> list[FaceMarks]:
    found = red_square(frame)
    if found is None:
        return []
    left, right = found
    box = (left, round(frame.shape[0] / 3), right - left, right - left)
    return [FaceMarks(box, ((left + right) / 2, frame.shape[0] / 2))]


@pytest.mark.ffmpeg
def test_the_clip_shows_the_person_in_every_frame_across_cuts(tmp_path: Path) -> None:
    video = tmp_path / "talk.mp4"
    draw_video(video, [(2, 60, 20), (1.7, 150, 250), (2.3, 60, 20)])
    # Starts part-way through the first scene, off a keyframe.
    interval = Interval(0.5, 5.5)

    moves = follow_people(video, interval, SIZE, find_square)

    assert moves is not None
    assert [m.at_s for m in moves] == pytest.approx([0, 1.5, 3.2], abs=0.001)
    out = tmp_path / "clip.mp4"
    export_clip(ExportRequest(video, interval, out, FollowLayout(moves, CenterCrop())))
    raw = run_command(
        ffmpeg_command(
            "-i", out, "-vf", "scale=90:160", "-f", "rawvideo", "-pix_fmt", "bgr24", "-"
        ),
        timeout_s=60,
    ).stdout
    frames = np.frombuffer(raw, np.uint8).reshape(-1, 160, 90, 3)
    assert len(frames) == 150
    for frame in frames:
        square = red_square(frame)
        assert square is not None
        assert square[1] - square[0] >= 33  # whole: 40 px of a 101 px wide crop
        assert square[0] > 0
        assert square[1] < 90


@pytest.mark.ffmpeg
def test_a_flash_between_two_scenes_is_one_jump(tmp_path: Path) -> None:
    video = tmp_path / "flash.mp4"
    draw_video(video, [(2, 60, 20), (0.1, 250, None), (2, 110, 250)])

    moves = follow_people(video, Interval(0, 4.1), SIZE, find_square)

    assert moves is not None
    assert [(m.at_s, m.ease_s) for m in moves] == [(0, 0), (2.1, 0)]


@pytest.mark.ffmpeg
def test_an_eased_move_glides_and_then_stands_still(tmp_path: Path) -> None:
    video = tmp_path / "still.mp4"
    draw_video(video, [(4, 60, 130)])
    layout = FollowLayout((CropMove(0, 0.4), CropMove(1, 0.5, 1.0)), CenterCrop())
    out = tmp_path / "clip.mp4"

    export_clip(ExportRequest(video, Interval(0, 4), out, layout))

    raw = run_command(
        ffmpeg_command(
            "-i", out, "-vf", "scale=202:360", "-f", "rawvideo", "-pix_fmt", "bgr24", "-"
        ),
        timeout_s=60,
    ).stdout
    found = [red_square(f) for f in np.frombuffer(raw, np.uint8).reshape(-1, 360, 202, 3)]
    left = np.array([square[0] for square in found if square is not None])
    assert len(left) == 120
    assert np.ptp(left[:30]) <= 1
    assert np.ptp(left[61:]) <= 1
    assert np.all(np.diff(left[30:61]) <= 1)  # one way only
    assert left[0] - left[-1] == pytest.approx(0.1 * 320 * 2, abs=3)
    assert left[0] - left[45] == pytest.approx(0.05 * 320 * 2, abs=4)  # half-way at half time


@pytest.mark.ffmpeg
def test_a_picture_that_holds_still_doesnt_move_the_cuts_after_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("autoclipper.export.speaker._PHOTO", -1.0)  # the drawn face never moves
    drawn, video = tmp_path / "drawn.mp4", tmp_path / "held.mp4"
    draw_video(drawn, [(13, 60, 20), (7, 150, 250), (4, 60, 20)])
    # As screen and call recordings are stored: no frames while nothing changes, here across the
    # end of the first piece the clip is read in.
    held = "select='not(between(t,13.52,18.48))'"
    run_command(
        ffmpeg_command("-y", "-i", drawn, "-vf", held, "-fps_mode", "vfr", video), timeout_s=60
    )

    moves = follow_people(video, Interval(0, 23.5), SIZE, find_square)

    assert moves is not None
    assert [m.at_s for m in moves] == pytest.approx([0, 13, 20], abs=0.001)


@pytest.mark.ffmpeg
def test_a_clip_that_cuts_every_half_second_renders(tmp_path: Path) -> None:
    video = tmp_path / "still.mp4"
    draw_video(video, [(1, 60, 130)])
    # More moves than FFmpeg reads in one sum; the clip only has to be long enough to start.
    moves = [
        CropMove(0, 0.3),
        *(CropMove(k / 2, 0.7 if k % 2 else 0.3, 0.4) for k in range(1, 180)),
    ]
    out = tmp_path / "clip.mp4"

    export_clip(ExportRequest(video, Interval(0, 1), out, FollowLayout(tuple(moves), CenterCrop())))

    assert out.is_file()


@pytest.mark.ffmpeg
def test_a_video_without_people_or_no_wider_than_the_crop_isnt_followed(tmp_path: Path) -> None:
    video = tmp_path / "game.mp4"
    draw_video(video, [(2, 60, None), (0.5, 60, 100)])

    assert follow_people(video, Interval(0, 2.5), SIZE, find_square) is None
    assert follow_people(video, Interval(0, 2.5), (90, 160), find_square) is None


# --- The layout -------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "moves",
    [
        (),
        (CropMove(1, 0.5),),
        (CropMove(0, 0.5, 1),),
        (CropMove(0, 1.5),),
        (CropMove(0, 0.5), CropMove(2, 0.6, 1), CropMove(2.5, 0.4)),
    ],
)
def test_moves_that_dont_follow_each_other_are_refused(moves: tuple[CropMove, ...]) -> None:
    with pytest.raises(InvalidLayoutError):
        FollowLayout(moves, CenterCrop())


def test_a_plan_moves_with_the_cut_and_keeps_the_crop_in_the_frame() -> None:
    layout = FollowLayout((CropMove(0, 0.0), CropMove(3, 1.0, 0.5)), CenterCrop())

    planned = plan_reframe(layout, 1920, 1080)

    assert planned.crop.x == 0
    assert planned.moves == ((3, 1920 - planned.crop.width, 0.5),)
    assert planned.shifted(0.25).moves[0][0] == 3.25


def test_the_moves_of_a_clip_that_isnt_followed_are_its_parts() -> None:
    timed = TimedLayout((LayoutPart(0, 5, CenterCrop(focus=0.3)), LayoutPart(5, 9, CenterCrop())))

    assert still_moves(CenterCrop()) == (CropMove(0, 0.5),)
    assert still_moves(timed) == (CropMove(0, 0.3), CropMove(5, 0.5))


# --- In a render ------------------------------------------------------------------------------

MOVES = (CropMove(0, 0.3), CropMove(4, 0.7))


@pytest.fixture
def followed(monkeypatch: pytest.MonkeyPatch) -> list[Interval]:
    """Finds no facecam, has the face model, and plans `MOVES`; lists the clips planned."""
    planned: list[Interval] = []

    def detect(*_: object, **__: object) -> FacecamDetection:
        return FacecamDetection("not_found", None, None, 7, 0, "none for the test")

    def follow(_source: Path, interval: Interval, *_: object, **__: object) -> object:
        planned.append(interval)
        return MOVES

    monkeypatch.setattr(clip_module, "detect_facecam", detect)
    monkeypatch.setattr(clip_module, "follow_people", follow)
    monkeypatch.setattr(YuNetFaceDetector, "__post_init__", lambda _self: None)  # no weights
    monkeypatch.setattr(
        clip_module, "default_face_detector", lambda: YuNetFaceDetector(Path("yunet.onnx"))
    )
    monkeypatch.setattr(clip_module, "_frame_size_of", lambda *_: lambda: (1920, 1080))
    return planned


def spec(tmp_path: Path, **changes: object) -> ClipSpec:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    return ClipSpec(source, Interval(10, 40), tmp_path / "out.mp4", layout="stacked", **changes)  # type: ignore[arg-type]


def test_a_clip_without_a_facecam_follows_the_people_and_says_so(
    tmp_path: Path, followed: list[Interval]
) -> None:
    warnings: list[clip_module.LayoutWarning] = []

    layout = resolve_layout(
        spec(tmp_path), facecam_cache=FacecamCache(), on_warning=warnings.append
    )

    assert layout == FollowLayout(MOVES, CenterCrop())
    assert [(w.kind, w.effective_layout) for w in warnings] == [("full_camera", "center_crop")]
    assert "center_crop on the people in it" in warnings[0].message
    assert warnings[0].note == (
        "The camera fills the screen in this clip, so it follows the people in it."
    )


@pytest.mark.parametrize(
    "changes",
    [
        {"crop": (0.1, 0.0, 0.3, 1.0)},
        {"facecam_crop": (0.7, 0.0, 0.3, 0.3)},
        {"layout": "center_crop"},
        {"layout": "fit"},
        {"follow_people": False},
    ],
)
def test_a_crop_set_by_hand_and_the_other_layouts_are_left_alone(
    tmp_path: Path, followed: list[Interval], changes: dict[str, object]
) -> None:
    asked = spec(tmp_path)
    for name, value in changes.items():
        object.__setattr__(asked, name, value)

    layout = resolve_layout(asked, facecam_cache=FacecamCache())

    assert not isinstance(layout, FollowLayout)
    assert followed == []


def test_a_hand_set_crop_is_what_is_shown(tmp_path: Path, followed: list[Interval]) -> None:
    layout = resolve_layout(spec(tmp_path, crop=(0.1, 0.0, 0.3, 1.0)), facecam_cache=FacecamCache())

    assert isinstance(layout, CenterCrop)
    assert layout.crop is not None
    assert (layout.crop.x, layout.crop.width) == (0.1, 0.3)
    assert followed == []


def test_a_clip_that_shows_a_facecam_is_never_followed(
    tmp_path: Path, followed: list[Interval], monkeypatch: pytest.MonkeyPatch
) -> None:
    cam = (0.74, 0.0, 0.26, 0.45)
    found = FacecamDetection("found", cam, (0.83, 0.08, 0.05, 0.09), 7, 7, "found")
    monkeypatch.setattr(clip_module, "detect_facecam", lambda *_, **__: found)

    layout = resolve_layout(spec(tmp_path), facecam_cache=FacecamCache())

    without = resolve_layout(spec(tmp_path, follow_people=False), facecam_cache=FacecamCache())
    assert layout == without
    assert isinstance(layout, StackedLayout)
    assert followed == []


def test_following_that_fails_keeps_the_usual_framing_and_is_tried_again(
    tmp_path: Path, followed: list[Interval], monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = FacecamCache()
    working = clip_module.follow_people

    def broken(*_: object, **__: object) -> None:
        raise RuntimeError("out of memory")

    monkeypatch.setattr(clip_module, "follow_people", broken)
    assert resolve_layout(spec(tmp_path), facecam_cache=cache) == CenterCrop()

    monkeypatch.setattr(clip_module, "follow_people", working)
    assert isinstance(resolve_layout(spec(tmp_path), facecam_cache=cache), FollowLayout)


def test_without_the_face_model_the_clip_keeps_the_usual_framing(
    tmp_path: Path, followed: list[Interval], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(clip_module, "default_face_detector", lambda: lambda _frame: [])

    assert resolve_layout(spec(tmp_path), facecam_cache=FacecamCache()) == CenterCrop()
    assert followed == []


@pytest.mark.parametrize("found", [MOVES, None])
def test_the_moves_are_worked_out_once_even_after_a_restart(
    tmp_path: Path,
    followed: list[Interval],
    monkeypatch: pytest.MonkeyPatch,
    found: tuple[CropMove, ...] | None,
) -> None:
    calls: list[int] = []

    def follow(*_: object, **__: object) -> tuple[CropMove, ...] | None:
        calls.append(1)
        return found

    monkeypatch.setattr(clip_module, "follow_people", follow)
    asked = spec(tmp_path)
    kept, reopened = (FacecamCache(tmp_path / "cache") for _ in range(2))

    layouts = [resolve_layout(asked, facecam_cache=cache) for cache in (kept, kept, reopened)]

    assert len(calls) == 1
    assert layouts[0] == layouts[1] == layouts[2]
    assert isinstance(layouts[0], FollowLayout) is (found is not None)


def test_a_broken_kept_path_is_worked_out_again(tmp_path: Path, followed: list[Interval]) -> None:
    folder = tmp_path / "cache"
    resolve_layout(spec(tmp_path), facecam_cache=FacecamCache(folder))
    [kept] = folder.glob("*.follow.json")
    for broken in ("{", json.dumps({"moves": 3}), json.dumps({"moves": [[1, 2, 3, 4]]})):
        kept.write_text(broken, encoding="utf-8")
        framing = frame_clip(
            tmp_path / "vod.mp4",
            Interval(10, 40),
            frame_size=lambda: (1920, 1080),
            cache=FacecamCache(folder),
        )
        assert framing.follow == FollowLayout(MOVES, CenterCrop())
    assert len(followed) == 4


def test_kept_paths_are_pruned_with_the_rest_of_the_cache(tmp_path: Path) -> None:
    cache = FacecamCache(tmp_path, max_disk_entries=2, prune_every=1)

    for n in range(5):
        cache.moves(f"{n:032x}", lambda: MOVES)

    assert len(list(tmp_path.iterdir())) == 2
