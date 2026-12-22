"""Edge cases of autoclipper.schemas: parsing, validators and timeline helpers."""

import pytest
from pydantic import ValidationError

from autoclipper.schemas import (
    INVALID_VOD_LINK_MESSAGE,
    YOUTUBE_SHORTS_MESSAGE,
    CaptionOptions,
    CreateExportRequest,
    CreateJobRequest,
    FrameRegion,
    HighlightsSegment,
    JobOptions,
    JobOutputs,
    Profile,
    Rect,
    caption_options_or_none,
    filmstrip_frame_times,
    invalid_vod_message,
    is_youtube_shorts,
    is_youtube_video_id,
    parse_channel,
    parse_vod,
    parse_youtube_channel,
    served_timeline_span,
    timeline_points,
    timeline_step_s,
)

YOUTUBE_ID = "dQw4w9WgXcQ"
YOUTUBE_VIDEO_ID = f"yt-{YOUTUBE_ID}"


# --- Video and channel links ------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        pytest.param("123456789", "123456789", id="bare-twitch-id"),
        pytest.param("  123456789  ", "123456789", id="padded-twitch-id"),
        pytest.param("twitch.tv/videos/123456789", "123456789", id="twitch-no-scheme"),
        pytest.param("https://www.twitch.tv/videos/123456789/", "123456789", id="twitch-www-slash"),
        pytest.param(
            "http://m.twitch.tv/videos/123456789/?t=1#x", "123456789", id="twitch-mobile-query"
        ),
        pytest.param("twitch.tv/videos/123456789?x=1", "123456789", id="twitch-query"),
        pytest.param("HTTPS://TWITCH.TV/videos/987/", "987", id="twitch-uppercase"),
        pytest.param(
            f"https://www.youtube.com/watch?v={YOUTUBE_ID}", YOUTUBE_VIDEO_ID, id="youtube-watch"
        ),
        pytest.param(
            f"https://youtube.com/watch/?v={YOUTUBE_ID}&t=42",
            YOUTUBE_VIDEO_ID,
            id="youtube-watch-query",
        ),
        pytest.param(
            f"http://m.youtube.com/watch?feature=share&v={YOUTUBE_ID}",
            YOUTUBE_VIDEO_ID,
            id="youtube-mobile-watch",
        ),
        pytest.param(
            f"music.youtube.com/watch?v={YOUTUBE_ID}", YOUTUBE_VIDEO_ID, id="youtube-music"
        ),
        pytest.param(f"https://youtu.be/{YOUTUBE_ID}", YOUTUBE_VIDEO_ID, id="youtube-short-url"),
        pytest.param(
            f"youtu.be/{YOUTUBE_ID}/?si=abc#frag",
            YOUTUBE_VIDEO_ID,
            id="youtube-short-url-query",
        ),
        pytest.param(
            f"https://www.youtube.com/live/{YOUTUBE_ID}?feature=share",
            YOUTUBE_VIDEO_ID,
            id="youtube-live",
        ),
        pytest.param(
            f"https://m.youtube.com/live/{YOUTUBE_ID}/", YOUTUBE_VIDEO_ID, id="youtube-mobile-live"
        ),
        pytest.param(YOUTUBE_VIDEO_ID, YOUTUBE_VIDEO_ID, id="youtube-stored-id"),
    ],
)
def test_parse_vod_reads_twitch_and_youtube_links(text: str, expected: str) -> None:
    assert parse_vod(text) == expected


@pytest.mark.parametrize(
    "text",
    [
        "",
        "   ",
        "not a link",
        "abc123",
        "twitch.tv/videos/abc",
        "https://twitch.tv/videos/123/extra",
        "https://example.com/videos/123",
        f"https://www.youtube.com/shorts/{YOUTUBE_ID}",
        f"youtube.com/shorts/{YOUTUBE_ID}?feature=share",
        f"m.youtube.com/shorts/{YOUTUBE_ID}",
        "https://www.youtube.com/watch?v=short",
        f"https://www.youtube.com/watch?v={YOUTUBE_ID}x",
        f"https://youtube.com/embed/{YOUTUBE_ID}",
        "https://www.youtube.com/@SomeChannel",
        f"https://youtubeXcom/watch?v={YOUTUBE_ID}",
        f"https://evil.example/youtu.be/{YOUTUBE_ID}",
        f"{YOUTUBE_VIDEO_ID}x",
        f"YT-{YOUTUBE_ID}",
        f"yt-{YOUTUBE_ID[:10]}",
    ],
)
def test_parse_vod_rejects_other_text(text: str) -> None:
    assert parse_vod(text) is None


def test_is_youtube_video_id_accepts_only_the_prefixed_eleven_character_form() -> None:
    assert is_youtube_video_id(YOUTUBE_VIDEO_ID)
    assert not is_youtube_video_id("123456789")
    assert not is_youtube_video_id("yt-short")
    assert not is_youtube_video_id(f"{YOUTUBE_VIDEO_ID}x")
    assert not is_youtube_video_id(f"YT-{YOUTUBE_ID}")


@pytest.mark.parametrize(
    "text",
    [
        f"https://www.youtube.com/shorts/{YOUTUBE_ID}",
        "youtube.com/shorts/abc",
        "m.youtube.com/shorts/x?feature=share",
        "  HTTPS://YOUTUBE.COM/SHORTS/xyz  ",
    ],
)
def test_is_youtube_shorts_recognizes_shorts_links(text: str) -> None:
    assert is_youtube_shorts(text)


@pytest.mark.parametrize(
    "text",
    [
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "youtube.com/watch?v=abc",
        "not a link",
    ],
)
def test_is_youtube_shorts_rejects_other_links(text: str) -> None:
    assert not is_youtube_shorts(text)


def test_invalid_vod_message_uses_shorts_specific_text_for_shorts_links() -> None:
    assert invalid_vod_message(f"https://youtube.com/shorts/{YOUTUBE_ID}") == YOUTUBE_SHORTS_MESSAGE
    assert invalid_vod_message("https://example.com") == INVALID_VOD_LINK_MESSAGE
    assert invalid_vod_message("not a link") == INVALID_VOD_LINK_MESSAGE


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        pytest.param("user_001", "user_001", id="bare-login"),
        pytest.param("  User_001  ", "user_001", id="padded-login"),
        pytest.param("https://www.twitch.tv/user_001", "user_001", id="twitch-url"),
        pytest.param("http://twitch.tv/User_001/", "user_001", id="twitch-url-slash"),
        pytest.param("twitch.tv/user_001", "user_001", id="twitch-url-no-scheme"),
        pytest.param(
            "m.twitch.tv/User_001/videos?filter=archives&sort=time",
            "user_001",
            id="twitch-url-videos",
        ),
        pytest.param("https://www.twitch.tv/user_001/about#bio", "user_001", id="twitch-about"),
        pytest.param("https://www.twitch.tv/user_001/home", "user_001", id="twitch-home"),
        pytest.param("https://www.twitch.tv/user_001/schedule", "user_001", id="twitch-schedule"),
        pytest.param("https://www.twitch.tv/user_001/clips", "user_001", id="twitch-clips"),
        pytest.param("HTTPS://TWITCH.TV/SomeStreamer", "somestreamer", id="twitch-uppercase"),
    ],
)
def test_parse_channel_accepts_logins_and_urls(raw: str, expected: str) -> None:
    assert parse_channel(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "   ",
        "9000000001",
        "https://www.twitch.tv/videos/9000000001",
        "twitch.tv/videos/9000000001",
        "twitch.tv/videos",
        "https://www.twitch.tv/directory",
        "https://clips.twitch.tv/SomeClipSlug",
        "https://www.twitch.tv/user_001/clip/SomeClipSlug",
        "https://www.youtube.com/@user_001",
        "bad name",
        "user-001",
        "a" * 26,
        "_leading_underscore",
        "twitch.tv/9000000001",
        "https://twitch.tv/",
        "https://twitch.tv/user_001/extra",
        "https://twitch.tv/user_001/videos/9000000001",
        "@",
        # An @handle is a YouTube channel.
        "@user_001",
        "yt:UCMockVideos000000000000",
    ],
)
def test_parse_channel_rejects_invalid_inputs(raw: str) -> None:
    assert parse_channel(raw) is None


def test_parse_channel_rejects_reserved_routes_without_a_scheme() -> None:
    assert parse_channel("directory") is None


# --- Shared model validators and caption options -----------------------------------------------


def test_rect_accepts_a_rectangle_inside_the_frame() -> None:
    rect = Rect(x=0.1, y=0.2, w=0.3, h=0.4)
    edge = Rect(x=0.7, y=0.0, w=0.3, h=0.1)

    assert (rect.x, rect.y, rect.w, rect.h) == (0.1, 0.2, 0.3, 0.4)
    assert edge.x + edge.w == pytest.approx(1.0)


@pytest.mark.parametrize(
    "values",
    [
        pytest.param({"x": 0.8, "y": 0.0, "w": 0.3, "h": 0.1}, id="too-wide"),
        pytest.param({"x": 0.1, "y": 0.8, "w": 0.1, "h": 0.3}, id="too-tall"),
        pytest.param({"x": -0.1, "y": 0.0, "w": 0.3, "h": 0.1}, id="negative-x"),
        pytest.param({"x": 0.0, "y": 0.0, "w": 0.01, "h": 0.1}, id="too-narrow"),
    ],
)
def test_rect_rejects_rectangles_outside_bounds(values: dict[str, float]) -> None:
    with pytest.raises(ValidationError):
        Rect.model_validate(values)


def test_caption_options_defaults_are_the_style_own_look() -> None:
    options = CaptionOptions()
    explicit_none = CaptionOptions(text_color=None)

    assert options.is_default()
    assert explicit_none.is_default()
    assert (options.text_color, options.stroke_color, options.highlight_color) == (
        None,
        None,
        None,
    )
    assert options.placement is None


def test_caption_options_uppercases_valid_hex_colors() -> None:
    options = CaptionOptions(
        text_color="#a1b2c3", stroke_color="#D4E5F6", highlight_color="#000000"
    )

    assert options.text_color == "#A1B2C3"
    assert options.stroke_color == "#D4E5F6"
    assert options.highlight_color == "#000000"
    assert not options.is_default()


@pytest.mark.parametrize("field", ["text_color", "stroke_color", "highlight_color"])
@pytest.mark.parametrize("value", ["#abc", "#gggggg", "blue", "", "#1234567"])
def test_caption_options_rejects_invalid_colors(field: str, value: str) -> None:
    with pytest.raises(ValidationError, match="must be a colour written #RRGGBB"):
        CaptionOptions.model_validate({field: value})


def test_caption_options_legacy_bottom_placement_reads_as_null() -> None:
    legacy = CaptionOptions.model_validate({"placement": "bottom"})
    top = CaptionOptions(placement="top")

    assert legacy.placement is None
    assert legacy.is_default()
    assert top.placement == "top"
    assert not top.is_default()


def test_caption_options_or_none_drops_absent_and_empty_options() -> None:
    custom = CaptionOptions(placement="top")

    assert caption_options_or_none(None) is None
    assert caption_options_or_none(CaptionOptions()) is None
    assert caption_options_or_none(custom) is custom


def test_job_options_validate_finite_ranges_and_caption_options() -> None:
    options = JobOptions(range_start_s=1.5, range_end_s=2.5, caption_options=CaptionOptions())
    empty = JobOptions(range_start_s=None)

    assert options.range_start_s == 1.5
    assert options.range_end_s == 2.5
    assert options.caption_options is None
    assert empty.range_start_s is None


@pytest.mark.parametrize("field", ["range_start_s", "range_end_s"])
@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_job_options_reject_non_finite_ranges(field: str, value: float) -> None:
    with pytest.raises(ValidationError, match="must be a finite number"):
        JobOptions.model_validate({field: value})


def test_create_job_request_options_normalize_open_start_and_round_to_ms() -> None:
    default = CreateJobRequest(vod="123")
    options = CreateJobRequest(vod="123", range_start_s=0.0, range_end_s=10.0004).options()
    rounded = CreateJobRequest(vod="123", range_start_s=1.23456, range_end_s=5.0004).options()

    assert default.options().range_start_s is None
    assert default.options().range_end_s is None
    assert options.range_start_s is None
    assert options.range_end_s == 10.0
    assert rounded.range_start_s == 1.235
    assert rounded.range_end_s == 5.0


def test_create_job_request_options_keep_non_default_values() -> None:
    request = CreateJobRequest(
        vod="123",
        clip_length="short",
        outputs=JobOutputs(clips=False, highlights=True),
        layout="fit",
        caption_style="bold",
        captions=False,
        caption_options=CaptionOptions(text_color="#abcdef"),
    )

    options = request.options()

    assert options.clip_length == "short"
    assert options.outputs == JobOutputs(clips=False, highlights=True)
    assert options.layout == "fit"
    assert options.caption_style == "bold"
    assert options.captions is False
    assert options.caption_options is not None
    assert options.caption_options.text_color == "#ABCDEF"


@pytest.mark.parametrize("field", ["range_start_s", "range_end_s"])
@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_create_job_request_rejects_non_finite_ranges(field: str, value: float) -> None:
    with pytest.raises(ValidationError, match="must be a finite number"):
        CreateJobRequest.model_validate({"vod": "123", field: value})


def test_create_export_request_accepts_finite_times_and_clears_empty_caption_options() -> None:
    request = CreateExportRequest(
        job_id="job-1",
        candidate_id="cand-1",
        start_s=1.5,
        end_s=9.5,
        layout="center_crop",
        captions=True,
    )
    default_options = CreateExportRequest(
        job_id="job-2",
        candidate_id="cand-2",
        start_s=0.0,
        end_s=1.0,
        layout="fit",
        captions=False,
        caption_options=CaptionOptions(),
    )

    assert (request.start_s, request.end_s) == (1.5, 9.5)
    assert request.caption_options is None
    assert default_options.caption_options is None


@pytest.mark.parametrize("field", ["start_s", "end_s"])
@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_create_export_request_rejects_non_finite_times(field: str, value: float) -> None:
    payload: dict[str, object] = {
        "job_id": "job-1",
        "candidate_id": "cand-1",
        "start_s": 0.0,
        "end_s": 1.0,
        "layout": "center_crop",
        "captions": True,
    }
    payload[field] = value

    with pytest.raises(ValidationError, match="must be a finite number"):
        CreateExportRequest.model_validate(payload)


def test_highlights_segment_accepts_finite_times() -> None:
    segment = HighlightsSegment(candidate_id="cand-1", start_s=1.0, end_s=2.0)

    assert (segment.candidate_id, segment.start_s, segment.end_s) == ("cand-1", 1.0, 2.0)


@pytest.mark.parametrize("field", ["start_s", "end_s"])
@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_highlights_segment_rejects_non_finite_times(field: str, value: float) -> None:
    payload: dict[str, object] = {"candidate_id": "cand-1", "start_s": 1.0, "end_s": 2.0}
    payload[field] = value

    with pytest.raises(ValidationError, match="must be a finite number"):
        HighlightsSegment.model_validate(payload)


@pytest.mark.parametrize(
    ("values", "expected"),
    [
        pytest.param((0.1, 0.2, 0.3, 0.4), (0.1, 0.2, 0.3, 0.4), id="inside"),
        pytest.param((-0.2, -0.1, 0.5, 0.8), (0.0, 0.0, 0.3, 0.7), id="clamped-left-top"),
        pytest.param((0.6, 0.7, 0.9, 0.9), (0.6, 0.7, 0.4, 0.3), id="clamped-right-bottom"),
        pytest.param(
            (float("nan"), float("inf"), 0.5, 0.5), (0.0, 0.0, 0.0, 0.0), id="non-finite-origin"
        ),
        pytest.param(
            (0.5, 0.5, float("inf"), float("nan")), (0.5, 0.5, 0.0, 0.0), id="non-finite-size"
        ),
    ],
)
def test_frame_region_clamped_keeps_the_box_inside_the_frame(
    values: tuple[float, float, float, float], expected: tuple[float, float, float, float]
) -> None:
    region = FrameRegion.clamped(*values)

    assert (region.x, region.y, region.w, region.h) == pytest.approx(expected)


# --- Timeline helpers --------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("span", "expected"),
    [
        pytest.param(0.0, 0.1, id="empty"),
        pytest.param(10.0, 0.1, id="short"),
        pytest.param(100.0, 0.1, id="hundred-at-finest"),
        pytest.param(100.1, 0.25, id="just-over-hundred"),
        pytest.param(250.0, 0.25, id="quarter-second-limit"),
        pytest.param(250.1, 0.5, id="half-second"),
        pytest.param(500.0, 0.5, id="half-second-limit"),
        pytest.param(500.1, 1.0, id="one-second"),
        pytest.param(1000.0, 1.0, id="one-second-limit"),
        pytest.param(1500.0, 1.0, id="beyond-1000-points"),
    ],
)
def test_timeline_step_s(span: float, expected: float) -> None:
    assert timeline_step_s(span) == expected


@pytest.mark.parametrize(
    ("span", "step", "expected"),
    [
        pytest.param(0.0, 0.1, 1, id="zero-span"),
        pytest.param(0.3, 0.1, 3, id="float-rounding"),
        pytest.param(10.0, 1.0, 10, id="exact"),
        pytest.param(10.1, 1.0, 11, id="partial"),
        pytest.param(-5.0, 1.0, 1, id="negative-span"),
    ],
)
def test_timeline_points(span: float, step: float, expected: int) -> None:
    assert timeline_points(span, step) == expected


CLIP = {"clip_start_s": 88.0, "clip_end_s": 178.0}


def test_served_timeline_span_returns_short_spans_and_applies_bounds() -> None:
    assert served_timeline_span(88.0, 178.0, bounds=None, **CLIP) == (88.0, 178.0)
    assert served_timeline_span(0.0, 360.0, bounds=None, **CLIP) == (43.0, 223.0)
    assert served_timeline_span(0.0, 360.0, bounds=(88.0, 178.0), **CLIP) == (88.0, 178.0)
    assert served_timeline_span(100.0, 400.0, bounds=(0.0, 360.0), **CLIP) == (100.0, 280.0)


def test_served_timeline_span_centers_or_keeps_the_nearer_edge() -> None:
    early = {"clip_start_s": 0.0, "clip_end_s": 10.0}
    late = {"clip_start_s": 350.0, "clip_end_s": 360.0}

    assert served_timeline_span(0.0, 360.0, bounds=None, **early) == (0.0, 180.0)
    assert served_timeline_span(0.0, 360.0, bounds=None, **late) == (180.0, 360.0)


@pytest.mark.parametrize(
    ("start", "end", "bounds"),
    [
        pytest.param(0.0, 80.0, (88.0, 178.0), id="ends-before-bounds"),
        pytest.param(0.0, 88.0, (88.0, 178.0), id="touches-bound-start"),
        pytest.param(100.0, 200.0, (0.0, 50.0), id="starts-after-bounds"),
    ],
)
def test_served_timeline_span_returns_none_when_it_does_not_overlap_bounds(
    start: float, end: float, bounds: tuple[float, float]
) -> None:
    assert served_timeline_span(start, end, bounds=bounds, **CLIP) is None


def test_filmstrip_frame_times_has_two_to_thirty_tiles() -> None:
    assert filmstrip_frame_times(1.0, 5.0) == (2.0, 4.0)
    assert filmstrip_frame_times(5.0, 5.0) == (5.0, 5.0)

    mid = filmstrip_frame_times(88.0, 178.0)
    assert len(mid) == 23
    assert mid[0] == pytest.approx(88.0 + 90.0 / 23 / 2, abs=0.001)
    assert mid[-1] == pytest.approx(178.0 - 90.0 / 23 / 2, abs=0.001)
    assert all(round(value, 3) == value for value in mid)

    capped = filmstrip_frame_times(0.0, 600.0)
    assert len(capped) == 30
    assert capped[0] == 10.0
    assert capped[-1] == 590.0


def test_profile_trims_its_name_and_clears_empty_caption_options() -> None:
    profile = Profile(profile_id="my_profile", name="  My Profile  ")
    full_name = Profile(profile_id="other", name="x" * 40, caption_options=CaptionOptions())

    assert profile.name == "My Profile"
    assert profile.builtin is False
    assert profile.outputs == JobOutputs(clips=True, highlights=False)
    assert profile.caption_options is None
    assert len(full_name.name) == 40
    assert full_name.caption_options is None


@pytest.mark.parametrize("name", ["", "   ", "x" * 41])
def test_profile_rejects_blank_or_too_long_names(name: str) -> None:
    with pytest.raises(ValidationError, match="must be 1 to 40 characters after trimming"):
        Profile(profile_id="profile", name=name)


CHANNEL_ID = "UCMockVideos000000000000"


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("@Mock_Videos", "@mock_videos"),
        ("  @mock.videos-1  ", "@mock.videos-1"),
        ("https://www.youtube.com/@MockVideos", "@mockvideos"),
        ("youtube.com/@mockvideos/streams?view=0#top", "@mockvideos"),
        ("m.youtube.com/@mockvideos/", "@mockvideos"),
        ("HTTPS://YOUTUBE.COM/@MOCKVIDEOS", "@mockvideos"),
        ("https://www.youtube.com/%40mockvideos", "@mockvideos"),
        ("https://www.youtube.com/@%E6%97%A5%E6%9C%AC", "@\u65e5\u672c"),
        ("@\u65e5\u672c", "@\u65e5\u672c"),
        # Refused as a bare @name, but a full link is clear.
        ("youtube.com/@login", "@login"),
        (f"https://www.youtube.com/channel/{CHANNEL_ID}", f"channel/{CHANNEL_ID}"),
        (f"youtube.com/channel/{CHANNEL_ID}/videos", f"channel/{CHANNEL_ID}"),
        (f"yt:{CHANNEL_ID}", f"channel/{CHANNEL_ID}"),
        ("https://www.youtube.com/c/MockVideos", "c/MockVideos"),
        ("youtube.com/user/MockVideos/featured", "user/MockVideos"),
    ],
)
def test_parse_youtube_channel_accepts_handles_and_links(raw: str, expected: str) -> None:
    assert parse_youtube_channel(raw) == expected
    # Never a Twitch login or a video as well.
    assert parse_channel(raw) is None
    assert parse_vod(raw) is None


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "@",
        "mock_videos",
        "twitch.tv/mock_videos",
        "@login",
        "@Videos",
        "@two words",
        "@a/b",
        "@me@example.com",
        "youtube.com",
        "youtube.com/",
        "youtube.com/@",
        "youtube.com/@a%2Fb",
        "youtube.com/@..%2f..",
        "youtube.com/channel/",
        "youtube.com/channel/UCshort",
        "youtube.com/channel/ucmockvideos000000000000",
        "youtube.com/c/",
        "youtube.com/watch?v=AbCdEfGhIjK",
        "youtube.com/playlist?list=PL123",
        "youtube.com/feed/subscriptions",
        "https://youtu.be/AbCdEfGhIjK",
        "https://youtube.com.example/@mockvideos",
        "https://example.com/youtube.com/@mockvideos",
        "yt:mock_videos",
        "yt:UCshort",
    ],
)
def test_parse_youtube_channel_rejects_everything_else(raw: str) -> None:
    assert parse_youtube_channel(raw) is None
