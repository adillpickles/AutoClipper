"""Export a source interval as a vertical 1080x1920 H.264/AAC MP4.

`export_clip` is the entry point: it probes the source, plans the cut (`autoclipper.export.cut`)
and the layout (`autoclipper.export.reframe`), runs one FFmpeg command built by
`build_export_command`, checks the result with `probe`, and only then moves it to the requested
path. Every FFmpeg call goes through `autoclipper.ffmpeg`, so tests can pass a fake runner.

Encoding decisions (docs/architecture/overview.md §4.6):

- **Accurate cut.** ``-ss`` is an input option, so FFmpeg jumps near the start instead of
  decoding the VOD from the beginning. It seeks to just before the last video keyframe at or
  before the start (`autoclipper.export.seek`), so decoding always begins at a frame that can be
  decoded, whatever the container (MPEG-TS has no index) and however far apart the keyframes
  are. The filters then shift time so that the start is 0 and drop everything before it, so a
  user-trimmed start between keyframes is respected. ``-t`` is an output option, so the clip
  lasts exactly the interval.
- **Constant frame rate.** The ``fps`` filter resamples to `EncodeSettings.frame_rate` (30 by
  default) before the trim, on a grid of output frames that starts exactly at the start. Output
  frame 0 therefore shows the source frame on screen at the start, even when the source has
  fewer frames per second than the output. ``fps`` never invents frames before the first decoded
  one, so a decode that begins after the start shows up in the output check instead.
- **Timeline.** Times are seconds on the timeline analysis uses: the one FFmpeg reads when the
  audio is normalized (`autoclipper.ingest.media`). FFmpeg reads the source with the same
  `TIMELINE_OPTIONS`, and a source whose timestamps restart is cut from a corrected copy of the
  part around the interval (`autoclipper.export.timeline`), so second t of the analysis audio is
  second t of the export. Gaps in the audio's timestamps become silence.
- **Media bounds.** The interval is clamped to the span that the video stream and the audio
  stream used both cover, measured from their last packets (`probe_stream_ends`), not from
  metadata durations, which are missing (MKV) or estimated (MPEG-TS): at the end of a VOD the
  audio often stops a fraction of a second before the video, and the clip then ends with the
  audio (`CutPlan.clamped_end`) instead of failing.
- **Coverage.** The output and each of its streams must start at 0 and last the planned interval
  within `EncodeSettings.duration_tolerance_s` (one output frame plus one AAC frame);
  `export_clip` fails if not, for example when decoding didn't start at the requested frame.
- **Audio.** The first audio stream is encoded as stereo AAC. A source without audio gets a
  silent AAC track, so every export has the same H.264/AAC shape; `ExportResult.silent_audio`
  says so.
- **Atomic output.** FFmpeg writes a hidden temporary file next to the output; it is moved to
  the output path only after the encode succeeded and the probe matched. A failed or interrupted
  export leaves no file at the output path (and no temporary file, unless the process was killed).
  Without ``overwrite``, the move never replaces a file, even one created during the encode.
"""

import contextlib
import logging
import math
import os
import re
import tempfile
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path

from autoclipper.disk_space import check_free_space
from autoclipper.export.cut import (
    MIN_CLIP_DURATION_S,
    ContextPadding,
    CutPlan,
    Interval,
    IntervalTooShortError,
    plan_cut,
)
from autoclipper.export.errors import ExportError
from autoclipper.export.reframe import (
    OUTPUT_HEIGHT,
    OUTPUT_WIDTH,
    AnyReframePlan,
    CenterCrop,
    FitReframePlan,
    FollowReframePlan,
    Layout,
    ReframePlan,
    StackedReframePlan,
    TimedReframePlan,
    plan_reframe,
)
from autoclipper.export.seek import (
    StreamTimes,
    covered_span,
    find_keyframe,
    probe_media_and_times,
    probe_stream_ends,
    seek_point,
)
from autoclipper.export.timeline import file_key, timeline_window
from autoclipper.ffmpeg import (
    TIMELINE_AUDIO_FILTER,
    TIMELINE_OPTIONS,
    AudioStream,
    FFmpegCommand,
    FFmpegOutputError,
    MediaInfo,
    Runner,
    VideoStream,
    ffmpeg_command,
    run_command,
)
from autoclipper.fsutil import replace_with_retry, retry_windows_lock

log = logging.getLogger(__name__)

# Codec names as `probe` reports them for a finished export.
OUTPUT_VIDEO_CODEC = "h264"
OUTPUT_AUDIO_CODEC = "aac"

# Encode timeout: a fixed allowance plus this many seconds per second of output. Generous on
# purpose: encode speed depends on the CPU, the preset and the source resolution.
ENCODE_TIMEOUT_BASE_S = 120.0
ENCODE_TIMEOUT_PER_OUTPUT_S = 10.0

# Free-space estimate before rendering: 1080x1920 H.264/AAC at up to about 12 Mbit/s.
OUTPUT_BYTES_PER_S_ESTIMATE = 1_500_000


# How often `run_encode` looks at how far an encode is: as often as FFmpeg writes it.
ENCODE_REPORT_EVERY_S = 0.5

ENCODE_SLOTS = threading.BoundedSemaphore(max(1, (os.cpu_count() or 1) // 16))
"""How many clips this process encodes at once: one, and one more per 16 further CPU threads.

One x264 encode already keeps a CPU of up to 16 threads busy, so two at once finish no sooner and
hold twice the memory (about 1 GB each at 16 threads). Render workers (`autoclipper.api.service`)
that wait here have their framing and captions done, so the next encode starts at once."""


def check_export_space(output: Path, duration_s: float) -> None:
    """Check the drive holding `output` has room for an export of `duration_s` seconds."""
    check_free_space(
        output.parent,
        math.ceil(max(duration_s, 0.0) * OUTPUT_BYTES_PER_S_ESTIMATE),
        what="render this clip",
    )


# Samples per AAC frame; the audio track's length is a multiple of this.
_AAC_FRAME_SAMPLES = 1024

_X264_PRESETS = frozenset(
    {
        "ultrafast",
        "superfast",
        "veryfast",
        "faster",
        "fast",
        "medium",
        "slow",
        "slower",
        "veryslow",
    }
)


class UnsupportedSourceError(ExportError):
    """The source can't be exported: it has no video stream, or it is the output file."""


@dataclass(frozen=True, slots=True)
class EncodeSettings:
    """How the output is encoded. The defaults suit short social clips on a CPU.

    Attributes:
        frame_rate: Constant output frame rate, in frames per second (1-120).
        preset: libx264 speed/size trade-off, ``"ultrafast"`` to ``"veryslow"``.
        crf: libx264 constant rate factor, 0-51; lower is higher quality and larger.
        audio_bitrate_kbps: AAC bitrate in kbit/s.
        audio_sample_rate_hz: AAC sample rate in Hz.

    Raises:
        ValueError: A value is out of range.
    """

    frame_rate: int = 30
    preset: str = "veryfast"
    crf: int = 20
    audio_bitrate_kbps: int = 160
    audio_sample_rate_hz: int = 48_000

    def __post_init__(self) -> None:
        if not 1 <= self.frame_rate <= 120:
            raise ValueError(f"frame_rate must be 1-120, got {self.frame_rate!r}")
        if self.preset not in _X264_PRESETS:
            raise ValueError(f"preset must be one of {sorted(_X264_PRESETS)}, got {self.preset!r}")
        if not 0 <= self.crf <= 51:
            raise ValueError(f"crf must be 0-51, got {self.crf!r}")
        if self.audio_bitrate_kbps <= 0 or self.audio_sample_rate_hz <= 0:
            raise ValueError("audio bitrate and sample rate must be positive")

    @property
    def duration_tolerance_s(self) -> float:
        """How far the output duration may differ from the planned interval, in seconds.

        One output frame plus one AAC frame: the video track ends on a frame boundary and the
        audio track on an AAC frame boundary.
        """
        return 1 / self.frame_rate + _AAC_FRAME_SAMPLES / self.audio_sample_rate_hz


@dataclass(frozen=True, slots=True)
class ExportRequest:
    """What to export.

    Attributes:
        source: The source media file; it must start at VOD offset 0.
        interval: The trimmed interval in source time (seconds from VOD start). Used as given:
            no chat-lag shift is applied (docs/data/labeling.md §5).
        output: Where to write the MP4. Its directory is created if needed.
        layout: Which part of the frame to show (default `CenterCrop`).
        padding: Context added around `interval` before clamping to the media (default none).
        overwrite: Replace an existing file at `output`. Without it, an existing file is an
            error, also one that another process creates while the export runs.
    """

    source: Path
    interval: Interval
    output: Path
    layout: Layout = field(default_factory=CenterCrop)
    padding: ContextPadding = field(default_factory=ContextPadding)
    overwrite: bool = False


@dataclass(frozen=True, slots=True)
class ExportResult:
    """A finished export. Size, codecs and duration are read back from the output file.

    Attributes:
        output: The MP4 that was written.
        cut: The requested interval, the padding, and the actual (padded, clamped) interval.
        layout: The layout used.
        reframe: The pixel geometry used for the layout.
        duration_s: The output's duration, in seconds, from `probe`.
        width: Output frame width in pixels.
        height: Output frame height in pixels.
        video_codec: Output video codec name (``"h264"``).
        audio_codec: Output audio codec name (``"aac"``).
        silent_audio: True when the source had no audio and a silent track was added.
    """

    output: Path
    cut: CutPlan
    layout: Layout
    reframe: AnyReframePlan
    duration_s: float
    width: int
    height: int
    video_codec: str
    audio_codec: str
    silent_audio: bool

    @property
    def start_s(self) -> float:
        """Source time (seconds from VOD start) of the output's first frame."""
        return self.cut.actual.start_s

    @property
    def end_s(self) -> float:
        """Source time (seconds from VOD start) where the output ends."""
        return self.cut.actual.end_s


def encode_timeout_s(duration_s: float) -> float:
    """The default FFmpeg timeout for an export of `duration_s` seconds."""
    return ENCODE_TIMEOUT_BASE_S + ENCODE_TIMEOUT_PER_OUTPUT_S * duration_s


def build_export_command(
    source: Path,
    interval: Interval,
    video: VideoStream,
    audio: AudioStream | None,
    reframe: AnyReframePlan,
    output: Path,
    *,
    seek_s: float,
    settings: EncodeSettings | None = None,
    video_filters: Sequence[str] = (),
    audio_filters: Sequence[str] = (),
) -> FFmpegCommand:
    """Build the FFmpeg command that cuts, reframes and encodes one interval.

    Args:
        source: The source media file.
        interval: The actual interval to export, in source seconds (already padded and clamped).
        video: The source video stream to use.
        audio: The source audio stream to use, or None to add a silent track.
        reframe: The layout geometry for `video`'s frame size.
        output: The file FFmpeg writes (an MP4, whatever its extension). Overwritten if it
            exists.
        seek_s: Where FFmpeg seeks before decoding: at or before the last video keyframe at or
            before `interval.start_s` (`autoclipper.export.seek.seek_point`). Everything between
            it and the start is decoded and dropped.
        settings: Encoder settings; defaults to `EncodeSettings()`.
        video_filters: Extra FFmpeg filters applied to the reframed frame before encoding,
            e.g. burned-in subtitles. Each entry is one complete filter, escaped as FFmpeg's
            filtergraph syntax requires. Their timestamps are clip time: 0 is `interval.start_s`.
        audio_filters: Extra FFmpeg filters applied to the audio once its timeline is the clip's,
            with the same clip-time timestamps (the highlights video fades each segment's sound
            in and out this way).

    Returns:
        The command; nothing runs until it is passed to `run_command`.

    Raises:
        ValueError: `seek_s` is negative or after `interval.start_s`.
    """
    if not 0.0 <= seek_s <= interval.start_s:
        raise ValueError(f"seek_s must be in 0-{interval.start_s:g} s, got {seek_s!r}")
    encode = EncodeSettings() if settings is None else settings
    # Seek to `seek_s`, where the decoded timestamps restart at 0. The filters shift time back by
    # `skip` seconds of preroll, so the start is 0, and drop what comes before it. The video is
    # resampled before it is trimmed: output frame 0 then repeats the source frame on screen at
    # the start (its timestamp is just below 0), which a trim first would have dropped.
    skip = _seconds(interval.start_s - seek_s)
    pre_filters = (
        f"setpts=PTS-{skip}/TB",
        # round=up puts a source frame at clip time p in output slot ceil(p * fps), so output frame
        # n shows the last source frame at or before n / fps: the frame on screen then. With
        # round=down a frame just after the start would already fill slot 0, and the video would
        # run up to one output frame ahead of the audio.
        f"fps=fps={encode.frame_rate}:round=up",
        "trim=start=0",
    )
    post_filters = (*video_filters, "format=yuv420p")
    audio_chain = (
        # Gaps in the audio's timestamps become silence (and so does missing audio at the start),
        # as when the audio is normalized for analysis, so the clip's audio keeps its timeline
        # in every player instead of relying on each one to honour the gap.
        TIMELINE_AUDIO_FILTER,
        f"atrim=start={skip}",
        f"asetpts=PTS-{skip}/TB",
        *audio_filters,
    )
    inputs: list[str | Path] = [
        # Use the stored frame size, which is what `probe` reports and `reframe` is based on.
        "-noautorotate",
        # Read the timeline as analysis does (no joining of long forward gaps).
        *TIMELINE_OPTIONS,
        "-accurate_seek",
        "-ss",
        _seconds(seek_s),
        "-i",
        source,
    ]
    audio_map = f"0:{audio.index}" if audio is not None else "1:a:0"
    if audio is None:
        silence = f"anullsrc=channel_layout=stereo:sample_rate={encode.audio_sample_rate_hz}"
        inputs += ["-f", "lavfi", "-i", silence]
    if isinstance(reframe, StackedReframePlan | FitReframePlan | TimedReframePlan):
        if isinstance(reframe, TimedReframePlan):
            graph = reframe.filter_complex(
                f"0:{video.index}",
                pre_filters,
                post_filters,
                "ac_vout",
                frame_rate=encode.frame_rate,
            )
        else:
            graph = reframe.filter_complex(f"0:{video.index}", pre_filters, post_filters, "ac_vout")
        video_args: tuple[str, ...] = (
            "-filter_complex",
            graph,
            "-map",
            "[ac_vout]",
            "-map",
            audio_map,
        )
    else:
        assert isinstance(reframe, ReframePlan | FollowReframePlan)
        filters = (*pre_filters, *reframe.filters(), *post_filters)
        video_args = (
            "-map",
            f"0:{video.index}",
            "-map",
            audio_map,
            "-filter:v",
            ",".join(filters),
        )
    return ffmpeg_command(
        "-y",
        *inputs,
        "-t",
        _seconds(interval.duration_s),
        *video_args,
        "-filter:a",
        ",".join(audio_chain),
        "-c:v",
        "libx264",
        "-preset",
        encode.preset,
        "-crf",
        str(encode.crf),
        "-c:a",
        "aac",
        "-b:a",
        f"{encode.audio_bitrate_kbps}k",
        "-ar",
        str(encode.audio_sample_rate_hz),
        "-ac",
        "2",
        # Source titles and chapters are not carried over into a shareable clip.
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        output,
    )


def run_encode(
    command: FFmpegCommand,
    duration_s: float,
    *,
    timeout_s: float,
    runner: Runner | None = None,
    on_fraction: Callable[[float], None] | None = None,
) -> None:
    """Run an encode in one of the `ENCODE_SLOTS`, reporting how much of it is done.

    FFmpeg writes how far it is to a small file twice a second, which a thread here follows. So
    any `runner` works, and what FFmpeg prints stays free for its error messages.

    Args:
        command: The encode, from `build_export_command`.
        duration_s: How long its output will be.
        timeout_s: Seconds the encode may take.
        runner: Executes FFmpeg.
        on_fraction: Called with the share of the output written so far (0-1, never lower than
            before), from another thread until the encode ends.
    """
    if on_fraction is None:
        with ENCODE_SLOTS:
            run_command(command, timeout_s=timeout_s, runner=runner)
        return
    with tempfile.TemporaryDirectory(prefix="autoclipper-encode-") as folder:
        report = Path(folder) / "progress.txt"
        program, *arguments = command.args
        followed = FFmpegCommand((program, "-progress", str(report), *arguments))
        ended = threading.Event()

        def follow() -> None:
            highest = 0.0
            while not ended.wait(ENCODE_REPORT_EVERY_S):
                fraction = min(1.0, _encoded_s(report) / duration_s)
                if fraction > highest:
                    highest = fraction
                    on_fraction(fraction)

        with ENCODE_SLOTS:
            follower = threading.Thread(target=follow, name="encode-progress", daemon=True)
            follower.start()
            try:
                run_command(followed, timeout_s=timeout_s, runner=runner)
            finally:
                ended.set()
                follower.join()
        on_fraction(1.0)


def _encoded_s(report: Path) -> float:
    """Seconds of output so far, from FFmpeg's ``-progress`` file; 0 while it doesn't say."""
    try:
        with report.open("rb") as file:
            file.seek(max(0, report.stat().st_size - 2048))
            found = re.findall(rb"^out_time_us=(\d+)\r?$", file.read(), re.MULTILINE)
    except OSError:
        return 0.0
    return int(found[-1]) / 1e6 if found else 0.0


def _same_file(source: Path, output: Path) -> bool:
    """Whether `source` and `output` are one file, even under another letter case."""
    if source.exists() and output.exists():
        try:
            return os.path.samefile(source, output)  # noqa: PTH121 - task-specified identity check
        except OSError:
            pass
    return os.path.normcase(os.path.realpath(source)) == os.path.normcase(os.path.realpath(output))


def export_clip(
    request: ExportRequest,
    *,
    settings: EncodeSettings | None = None,
    video_filters: Sequence[str] = (),
    filters_for_cut: Callable[[Interval, AnyReframePlan], Sequence[str]] | None = None,
    runner: Runner | None = None,
    timeout_s: float | None = None,
    on_fraction: Callable[[float], None] | None = None,
) -> ExportResult:
    """Cut `request.interval` from the source and write it as a 1080x1920 H.264/AAC MP4.

    Args:
        request: Source, interval, padding, layout and output path.
        settings: Encoder settings; defaults to `EncodeSettings()`.
        video_filters: Extra filters on the reframed frame (see `build_export_command`).
        filters_for_cut: Called with the actual interval once it is planned (after padding and
            clamping) and the reframe plan; returns more filters for the reframed frame, applied
            after `video_filters`. Captions use it to time their lines to the real clip start,
            and to place them by the layout's panes.
        runner: Executes FFmpeg and FFprobe. Defaults to `run_subprocess`; tests pass a fake.
        timeout_s: Seconds the encode may take; defaults to `encode_timeout_s` of the clip.
        on_fraction: Called with the share of the clip encoded so far (`run_encode`).

    Returns:
        The output path, the actual interval, and what `probe` reads from the output.

    Raises:
        FileNotFoundError: The source file doesn't exist.
        FileExistsError: `request.output` exists and `request.overwrite` is False.
        UnsupportedSourceError: The source has no video stream, or is the output path.
        InsufficientDiskSpaceError: The drive holding `request.output` hasn't room for the clip.
        IntervalTooShortError: Too little of the interval lies inside the media, that is,
            inside the span that the video and the audio stream used both cover.
        KeyframeNotFoundError: The video has no keyframe at or before the start.
        InvalidLayoutError: The layout's region is too small for the source.
        FFmpegError: FFmpeg or FFprobe failed (`FFmpegExitError`, `FFmpegTimeoutError`, ...),
            or the output didn't match (`FFmpegOutputError`). The output path is left as it was.
        ExportError: The output can't be moved into place without replacing (see
            `ExportRequest.overwrite`) because its file system has no hard links.
    """
    output = request.output.absolute()
    if output.exists() and not request.overwrite:
        raise FileExistsError(f"export output already exists (pass overwrite): {output}")
    if _same_file(request.source.absolute(), output):
        raise UnsupportedSourceError(f"the output path is the source file: {output}")
    if not request.source.is_file():
        raise FileNotFoundError(f"media file not found: {request.source}")
    check_export_space(output, request.interval.duration_s)
    # Probe the source once for both reset-timeline detection and cut planning, binding the probe
    # to the file version read so a concurrent replacement is never cached or reused.
    key_before = file_key(request.source)
    source_probed = probe_media_and_times(request.source, runner=runner)
    probed_info = source_probed[0] if file_key(request.source) == key_before else None
    # Times are on the timeline analysis uses. For a source whose timestamps restart, the cut
    # comes from a corrected copy of the part around the interval (`autoclipper.export.timeline`).
    span = Interval(
        max(0.0, request.interval.start_s - request.padding.before_s),
        request.interval.end_s + request.padding.after_s,
    )
    with timeline_window(
        request.source,
        span,
        runner=runner,
        info=probed_info,
        info_key=key_before if probed_info is not None else None,
    ) as window:
        if window.offset_s == 0.0 and window.path == request.source:
            reusable = (
                source_probed
                if probed_info is not None and file_key(request.source) == key_before
                else None
            )
            return _export(
                request,
                settings=settings,
                video_filters=video_filters,
                filters_for_cut=filters_for_cut,
                runner=runner,
                timeout_s=timeout_s,
                on_fraction=on_fraction,
                probed=reusable,
            )
        local = replace(request, source=window.path, interval=window.local(request.interval))

        def local_filters(actual: Interval, plan: AnyReframePlan) -> Sequence[str]:
            assert filters_for_cut is not None
            return filters_for_cut(window.corrected(actual), plan)

        try:
            result = _export(
                local,
                settings=settings,
                video_filters=video_filters,
                filters_for_cut=None if filters_for_cut is None else local_filters,
                runner=runner,
                timeout_s=timeout_s,
                on_fraction=on_fraction,
                probed=None,
            )
        except IntervalTooShortError as exc:
            # The message would quote the temporary copy's own times; use the caller's.
            interval = request.interval
            raise IntervalTooShortError(
                f"the interval {interval.start_s:g}-{interval.end_s:g} s leaves too little inside "
                "the media: the video ends before it, or less than "
                f"{MIN_CLIP_DURATION_S:g} s of it is left"
            ) from exc
    cut = replace(
        result.cut, requested=request.interval, actual=window.corrected(result.cut.actual)
    )
    return replace(result, cut=cut)


def _export(
    request: ExportRequest,
    *,
    settings: EncodeSettings | None,
    video_filters: Sequence[str],
    filters_for_cut: Callable[[Interval, AnyReframePlan], Sequence[str]] | None,
    runner: Runner | None,
    timeout_s: float | None,
    on_fraction: Callable[[float], None] | None,
    probed: tuple[MediaInfo, StreamTimes] | None,
) -> ExportResult:
    """`export_clip` for a source whose own times are the analysis timeline."""
    encode = EncodeSettings() if settings is None else settings
    output = request.output.absolute()
    info, source_times = (
        probe_media_and_times(request.source, runner=runner) if probed is None else probed
    )
    video, audio = _pick_streams(info)
    used_streams = [video.index] if audio is None else [video.index, audio.index]
    stream_ends_s = probe_stream_ends(
        request.source,
        used_streams,
        container_start_s=source_times.container_start_s,
        duration_hint_s=info.duration_s,
        runner=runner,
    )
    media_start_s, media_end_s = covered_span(
        source_times, used_streams, info.duration_s, stream_ends_s
    )
    if media_end_s <= media_start_s:
        raise UnsupportedSourceError(
            f"the video and audio streams of {request.source} don't overlap in time"
        )
    cut = plan_cut(
        request.interval, media_end_s, media_start_s=media_start_s, padding=request.padding
    )
    reframe = plan_reframe(request.layout, video.width, video.height)
    if isinstance(reframe, TimedReframePlan | FollowReframePlan):
        # Parts and moves are timed from the requested start; the filters run in the cut's time.
        reframe = reframe.shifted(request.interval.start_s - cut.actual.start_s)
    extra_filters = (
        list(video_filters)
        if filters_for_cut is None
        else [*video_filters, *filters_for_cut(cut.actual, reframe)]
    )
    keyframe_s = find_keyframe(
        request.source,
        video.index,
        cut.actual.start_s,
        container_start_s=source_times.container_start_s,
        runner=runner,
    )
    log.info(
        "export start source=%s start_s=%.3f end_s=%.3f keyframe_s=%.3f layout=%s silent_audio=%s",
        request.source,
        cut.actual.start_s,
        cut.actual.end_s,
        keyframe_s,
        request.layout.name,
        audio is None,
    )

    output.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(
        prefix=f".{output.stem}.", suffix=".partial", dir=output.parent
    )
    os.close(fd)
    temp = Path(temp_name)
    try:
        command = build_export_command(
            request.source,
            cut.actual,
            video,
            audio,
            reframe,
            temp,
            # The keyframe can lie just after the start when the video begins after it.
            seek_s=min(seek_point(keyframe_s), cut.actual.start_s),
            settings=encode,
            video_filters=extra_filters,
        )
        limit_s = encode_timeout_s(cut.actual.duration_s) if timeout_s is None else timeout_s
        run_encode(
            command,
            cut.actual.duration_s,
            timeout_s=limit_s,
            runner=runner,
            on_fraction=on_fraction,
        )
        out_info, out_times = probe_media_and_times(temp, runner=runner)
        result = _check_output(out_info, out_times, cut, encode)
        publish_output(temp, output, overwrite=request.overwrite)
    except BaseException:
        # Keep the original error even if the temporary file can't be removed.
        with contextlib.suppress(OSError):
            temp.unlink(missing_ok=True)
        raise

    log.info("export done output=%s duration_s=%.3f", output, result.duration_s)
    return ExportResult(
        output=output,
        cut=cut,
        layout=request.layout,
        reframe=reframe,
        duration_s=result.duration_s,
        width=result.width,
        height=result.height,
        video_codec=result.video_codec,
        audio_codec=result.audio_codec,
        silent_audio=audio is None,
    )


def publish_output(temp: Path, output: Path, *, overwrite: bool) -> None:
    """Move the finished export to `output`; replace an existing file only with `overwrite`.

    The last step of an export: `temp` is a finished, checked file on the same file system.
    Without ``overwrite`` the move never replaces a file, even one created during the
    export.
    """
    if overwrite:
        replace_with_retry(temp, output)
        return
    try:
        _move_without_replacing(temp, output)
    except FileExistsError:
        raise FileExistsError(
            f"export output appeared during the export and was kept (pass overwrite): {output}"
        ) from None


def _move_without_replacing(temp: Path, output: Path) -> None:
    """Move `temp` to `output` atomically, or raise FileExistsError if `output` exists."""
    try:
        # A hard link is created atomically and fails if `output` exists, even if another
        # process created it after the check at the start of the export.
        os.link(temp, output)
    except FileExistsError:
        raise
    except OSError as exc:
        if os.name != "nt":
            raise ExportError(
                f"can't move the export to {output} without risking replacing a file: the file "
                f"system has no hard links ({exc}); pass overwrite to replace instead"
            ) from exc
        # FAT and exFAT drives have no hard links. On Windows a rename never replaces an
        # existing file either: it raises FileExistsError.
        retry_windows_lock(lambda: temp.rename(output))
        return
    try:
        temp.unlink()
    except OSError as exc:
        log.warning("export could not remove temporary file path=%s error=%s", temp, exc)


def _seconds(value: float) -> str:
    # Microsecond precision, FFmpeg's internal time base; never scientific notation.
    return f"{value:.6f}"


def _pick_streams(info: MediaInfo) -> tuple[VideoStream, AudioStream | None]:
    if not info.video_streams:
        raise UnsupportedSourceError(f"the source has no video stream: {info.path}")
    audio = info.audio_streams[0] if info.audio_streams else None
    return info.video_streams[0], audio


@dataclass(frozen=True, slots=True)
class _OutputCheck:
    duration_s: float
    width: int
    height: int
    video_codec: str
    audio_codec: str


def _check_output(
    info: MediaInfo, times: StreamTimes, cut: CutPlan, settings: EncodeSettings
) -> _OutputCheck:
    """Confirm the encoded file is what an export promises, or raise FFmpegOutputError."""
    problems: list[str] = []
    videos, audios = info.video_streams, info.audio_streams
    if len(videos) != 1 or len(audios) != 1 or len(info.streams) != 2:
        problems.append(
            f"expected 1 video and 1 audio stream, got {len(videos)} video, {len(audios)} audio "
            f"and {len(info.streams) - len(videos) - len(audios)} other"
        )
    if videos:
        v = videos[0]
        if v.codec_name != OUTPUT_VIDEO_CODEC or (v.width, v.height) != (
            OUTPUT_WIDTH,
            OUTPUT_HEIGHT,
        ):
            problems.append(f"video is {v.codec_name} {v.width}x{v.height}")
    if audios and audios[0].codec_name != OUTPUT_AUDIO_CODEC:
        problems.append(f"audio is {audios[0].codec_name}")
    expected_s = cut.actual.duration_s
    if abs(info.duration_s - expected_s) > settings.duration_tolerance_s:
        problems.append(
            f"duration is {info.duration_s:.3f} s, expected {expected_s:.3f} s "
            f"(tolerance {settings.duration_tolerance_s:.3f} s)"
        )
    tolerance_s = settings.duration_tolerance_s
    for span in times.streams:
        if span.start_s is None or span.duration_s is None:
            problems.append(f"{span.codec_type} stream {span.index} has no start or duration")
            continue
        end_s = span.start_s + span.duration_s
        if span.start_s > tolerance_s or abs(end_s - expected_s) > tolerance_s:
            # A stream that starts late or ends early: the source stream ends inside the
            # interval, or decoding didn't start at the requested frame.
            problems.append(
                f"{span.codec_type} covers {span.start_s:.3f}-{end_s:.3f} s of the "
                f"0-{expected_s:.3f} s clip"
            )
    if problems:
        raise FFmpegOutputError(
            f"the export doesn't match a {OUTPUT_WIDTH}x{OUTPUT_HEIGHT} {OUTPUT_VIDEO_CODEC}/"
            f"{OUTPUT_AUDIO_CODEC} clip: {'; '.join(problems)}"
        )
    return _OutputCheck(
        duration_s=info.duration_s,
        width=videos[0].width,
        height=videos[0].height,
        video_codec=videos[0].codec_name,
        audio_codec=audios[0].codec_name,
    )
