"""Chat replay ingestion: run TwitchDownloaderCLI, then parse its JSON into pseudonymized messages.

The JSON layout was read from TwitchDownloader's source at release tag ``1.56.5`` (commit
``f8335ca``), which writes chat format version 1.4.0. docs/data/data-sources.md §2 lists every
field this module reads, with links to the source. Other format versions are rejected with
`ChatDownloadError` rather than guessed at.

Each ``chatdownload`` run is bounded (#89): one that exceeds its limit (`chat_download_timeout_s`)
is killed, and `download_chat` raises `ChatDownloadError` so ingest records a failed step instead
of hanging.

Progress (#333): given an ``on_progress`` callback, `run_command` reads the tool's stdout while it
runs and reports the percentage of its ``[STATUS] - Downloading N%`` status line, which the tool
rewrites in place with a carriage return. Only that number is read, and a run that prints none
reports nothing. Without a callback the tool runs exactly as before #333.

Privacy (docs/data/data-governance.md §2): the output never contains a commenter's user ID, login
or display name. Each message's author becomes ``user_hash``, the salted HMAC of the commenter's
stable Twitch user ID (``commenter._id``). Message text is redacted in three steps:

1. Gift-sub notices that name another viewer ("gifted a Tier 1 sub to <name>!", "gifted 3
   months of Tier 1 to <name>.", "the Gift Sub they got from <name>!", "Gift Subs to <name>'s
   gift!") have that name replaced with ``user``.
2. Every ``@`` followed by one or more characters that are neither whitespace nor ASCII
   punctuation (``_`` excepted) becomes ``@user``. This covers Twitch logins (letters, digits,
   ``_``, any case) and localized display names, wherever the ``@`` appears: inside an e-mail
   address (``name@example.com`` becomes ``name@user.com``) or a URL (``site.tv/@name``) too.
   Over-redacting is preferred to leaking a login typed without a space.
3. Any run of word characters (Unicode letters, digits, ``_`` and combining marks) that equals
   the login or display name of any commenter in the file becomes ``user``. The comparison
   ignores case and Unicode normalization form (canonical caseless matching), so ``JOSÉ`` with a
   precomposed or a combining accent both match ``josé``. This removes names typed without ``@``
   and the author's own name at the start of subscription notices.

Names typed without ``@`` by people who never chat in the VOD, and names glued to other letters
(e.g. CJK text without spaces), can still remain; these are limits of the text-redaction rules.
The parser returns messages in memory. The ingest command (`autoclipper.ingest.vod`) saves the
pseudonymized table under ``data/interim/chat/`` for feature recomputation; this module doesn't
write parsed rows.

Logs and exception messages carry counts, reasons, IDs of videos and version numbers, never chat
content or tool output (which may contain chat content).
"""

import codecs
import contextlib
import json
import logging
import math
import os
import re
import shutil
import subprocess
import threading
import time
import unicodedata
from collections import Counter
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, replace
from itertools import groupby
from pathlib import Path
from types import MappingProxyType
from typing import IO, Final, Literal, Protocol, TypeGuard

from pydantic import SecretStr

from autoclipper.disk_space import check_free_space
from autoclipper.fsutil import retry_windows_lock
from autoclipper.privacy import pseudonymize
from autoclipper.processes import ProcessTree, run_captured

log = logging.getLogger(__name__)

TOOL_NAME: Final = "TwitchDownloaderCLI"
"""Name of the TwitchDownloader command-line binary, looked up on ``PATH``."""

PINNED_TOOL_VERSION: Final = "1.56.6"
"""The TwitchDownloaderCLI release whose source this parser was checked against."""

SUPPORTED_FORMAT_VERSIONS: Final = frozenset({"1.4.0"})
"""Chat JSON ``FileInfo.Version`` values this parser accepts (1.56.5 and 1.56.6 write 1.4.0)."""

_SETUP_DOCS: Final = "docs/development/setup.md"
_RELEASES_URL: Final = "https://github.com/lay295/TwitchDownloader/releases"
_SUBSCRIBER_BADGES: Final = frozenset({"subscriber", "founder"})
_MODERATOR_BADGE: Final = "moderator"

# The banner TwitchDownloaderCLI prints first on stdout: "TwitchDownloaderCLI 1.56.5 Copyright ...".
# Release builds strip the "+<git hash>" suffix; debug builds keep it.
_BANNER_VERSION = re.compile(rf"\b{TOOL_NAME} (\d+\.\d+\.\d+)(?:\+[0-9a-f]+)?\b")
_VIDEO_ID = re.compile(r"[0-9]+")
# A login or localized display name: characters other than whitespace and ASCII punctuation;
# "_" (0x5F) stays allowed.
_NAME = r"[^\s!-/:-@\[-^`{-~]+"
_MENTION = re.compile("@" + _NAME)
_WORD = re.compile(r"\w+")
# Viewer names in gift-sub notices, as TwitchDownloader's own tests show them
# (TwitchDownloaderCore.Tests/ToolTests/HighlightIconsTests.cs at 1.56.5), plus Twitch's
# multi-month gift notice ("<gifter> gifted 3 months of Tier 1 to <name>. ...").
_GIFT_NOTICE_NAME = re.compile(
    rf"(?<=\bsub to ){_NAME}(?=!)"
    rf"|(?<=\bthey got from ){_NAME}(?=!| to )"
    rf"|(?<=\bGift Subs to ){_NAME}(?='s gift!)"
    rf"|(?<=\bmonths of Tier \d to ){_NAME}(?=\.)"
    rf"|(?<=\bmonth of Tier \d to ){_NAME}(?=\.)"
)


class ChatDownloadError(Exception):
    """Downloading or parsing a chat replay failed, or the file is not in the expected format.

    Messages never contain chat content, usernames or the tool's output.
    """


@dataclass(frozen=True, slots=True)
class ChatMessage:
    """One chat message, shaped like a row of the ``chat_messages`` table.

    See docs/architecture/data-model.md § ``chat_messages``. The parser returns these records
    for the ingest command (#34) to serialize to the pseudonymized message table.

    Attributes:
        video_id: The Twitch video ID the chat belongs to.
        offset_s: Seconds from VOD start (TwitchDownloader's ``content_offset_seconds``).
        user_hash: `autoclipper.privacy.pseudonymize` of the commenter's Twitch user ID.
        text: The message with mentions and known names redacted (see the module docstring).
        emote_ids: Native Twitch emote IDs, one entry per occurrence, in message order.
        n_emotes: ``len(emote_ids)`` plus third-party (BTTV/FFZ/7TV) emotes, which are only
            counted when the file embeds the third-party emote list (`ChatReplay`).
        is_subscriber: True if the badges include ``subscriber`` or ``founder``; None if the
            message has no badge list.
        is_moderator: True if the badges include ``moderator`` (not ``broadcaster``); None if the
            message has no badge list.
        bits: TwitchDownloader's ``bits_spent``, or 0 if the field is absent. TwitchDownloader
            fills it from the first cheer in the message text, so later cheers are not added.
        source: ``"replay"`` for chat from TwitchDownloader; ``"live"`` is reserved for live chat.
    """

    video_id: str
    offset_s: float
    user_hash: str
    text: str
    emote_ids: tuple[str, ...]
    n_emotes: int
    is_subscriber: bool | None
    is_moderator: bool | None
    bits: int
    source: Literal["replay", "live"]


@dataclass(frozen=True, slots=True)
class ChatReplay:
    """The parsed chat of one VOD.

    Attributes:
        video_id: The Twitch video ID.
        messages: The well-formed messages, in file order (TwitchDownloader sorts by offset).
        malformed_reasons: How many comments were skipped, per reason (e.g. ``bad_offset``).
        format_version: The file's ``FileInfo.Version``, e.g. ``"1.4.0"``.
        third_party_emotes_detectable: Whether the file embeds the channel's third-party emote
            list (TwitchDownloaderCLI ``--embed-images``). If False, ``n_emotes`` counts native
            emotes only.
        tool_version: The TwitchDownloaderCLI version that wrote the file, or None if the file was
            parsed without running the tool.
    """

    video_id: str
    messages: tuple[ChatMessage, ...]
    malformed_reasons: Mapping[str, int]
    format_version: str
    third_party_emotes_detectable: bool
    tool_version: str | None = None

    @property
    def n_malformed(self) -> int:
        """Number of comments skipped because they were malformed."""
        return sum(self.malformed_reasons.values())


@dataclass(frozen=True, slots=True)
class CommandResult:
    """Exit code and decoded output of an external command."""

    returncode: int
    stdout: str
    stderr: str


class CommandRunner(Protocol):
    """Runs a ``chatdownload`` command and returns its result, whatever the exit code.

    `run_command` is the real implementation: it ends the child after `timeout_s` seconds and
    raises `subprocess.TimeoutExpired`, which `download_chat` turns into the timeout message. A
    fake runner in a test only needs to record the command and return a `CommandResult`, or
    raise `TimeoutExpired` to play a stalled tool. It may ignore `on_progress`.
    """

    def __call__(
        self,
        args: Sequence[str],
        /,
        *,
        timeout_s: float | None,
        on_progress: Callable[[float], None] | None,
    ) -> CommandResult:
        """Run `args`, ending the child when it runs longer than `timeout_s` seconds.

        `on_progress`, when given, is called with the fraction of the download done (0-1)
        while the tool runs, as the tool reports it.
        """
        ...


_DOWNLOAD_STATUS = re.compile(r"\[STATUS\] - Downloading (\d{1,3})%\s*")
"""The status line ``chatdownload`` rewrites while it fetches the comments (1.56.6:
``CliTaskProgress`` with the template ``Downloading {0}%``; trailing spaces blank out a longer
previous line). Other status lines (``Backfilling Commenter Info N%``, ``Writing Output File``)
don't match."""

_SEGMENT_MAX_CHARS: Final = 4096
"""An unfinished output segment longer than this is not a status line and isn't kept."""

READER_JOIN_TIMEOUT_S: Final = 5.0
"""How long `run_command` waits for its output readers after the tool exits or is killed.

A reader still blocked after that (a pipe some other process holds open) is left behind, so it
can never hang the job; the readers are daemon threads."""


class _DownloadProgress:
    """Reads the tool's stdout as it arrives and reports its download percentage (#333).

    Only `_DOWNLOAD_STATUS` lines are read, and only their number, clamped to 0-100. A report
    never goes below the last one, and an exception from the callback is logged once and stops
    the reports, never the download.
    """

    def __init__(self, on_progress: Callable[[float], None]) -> None:
        self._on_progress: Callable[[float], None] | None = on_progress
        self._segment = ""
        self._last_percent = -1

    def feed(self, text: str) -> None:
        """Take the next decoded piece of stdout."""
        *finished, self._segment = re.split(r"[\r\n]", self._segment + text)
        for segment in finished:
            self._report(segment)
        if len(self._segment) > _SEGMENT_MAX_CHARS:
            self._segment = ""
        else:
            # The tool writes "\r" before the next update, not after this one: a line that
            # already ends in "%" is complete.
            self._report(self._segment)

    def _report(self, segment: str) -> None:
        found = _DOWNLOAD_STATUS.fullmatch(segment)
        if found is None or self._on_progress is None:
            return
        percent = min(max(int(found.group(1)), 0), 100)
        if percent <= self._last_percent:
            return
        self._last_percent = percent
        try:
            self._on_progress(percent / 100)
        except Exception:
            log.warning("chat download progress report failed; no further reports", exc_info=True)
            self._on_progress = None


def _read_stdout(stream: IO[bytes], parts: list[str], progress: _DownloadProgress) -> None:
    """Read `stream` to its end into `parts` as UTF-8 (errors replaced), feeding `progress`."""
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    # Each reader closes its own pipe: closing it from another thread while it reads can block.
    with stream:
        try:
            while chunk := os.read(stream.fileno(), 65536):
                text = decoder.decode(chunk)
                parts.append(text)
                progress.feed(text)
        except OSError:  # the pipe broke; what was read is kept
            pass
    tail = decoder.decode(b"", final=True)
    parts.append(tail)
    progress.feed(tail)


def _drain(stream: IO[bytes], parts: list[bytes]) -> None:
    """Read `stream` to its end into `parts`, so the tool never blocks on a full pipe."""
    with stream:
        try:
            while chunk := os.read(stream.fileno(), 65536):
                parts.append(chunk)
        except OSError:
            pass


def _run_reading_progress(
    args: Sequence[str], *, timeout_s: float | None, on_progress: Callable[[float], None]
) -> CommandResult:
    """`run_command` with `on_progress`: the tool's stdout is read while it runs (#333)."""
    process = subprocess.Popen(
        list(args),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        bufsize=0,
    )
    tree = ProcessTree(process)
    stdout, stderr = process.stdout, process.stderr
    assert stdout is not None
    assert stderr is not None
    out: list[str] = []
    err: list[bytes] = []
    readers = (
        threading.Thread(
            target=_read_stdout,
            args=(stdout, out, _DownloadProgress(on_progress)),
            name="chatdownload-stdout",
            daemon=True,
        ),
        threading.Thread(
            target=_drain, args=(stderr, err), name="chatdownload-stderr", daemon=True
        ),
    )
    for reader in readers:
        reader.start()
    try:
        returncode = process.wait(timeout=timeout_s)
    except BaseException:
        # A timeout, or an interrupt such as Ctrl+C: end the tool and whatever it started.
        tree.kill()
        with contextlib.suppress(subprocess.TimeoutExpired):
            process.wait(timeout=READER_JOIN_TIMEOUT_S)
        _finish_readers(readers)
        raise
    finally:
        tree.close()
    _finish_readers(readers)
    return CommandResult(returncode, "".join(out), b"".join(err).decode("utf-8", errors="replace"))


def _finish_readers(readers: Sequence[threading.Thread]) -> None:
    """Wait up to `READER_JOIN_TIMEOUT_S` in all for `readers` to reach the end of the output.

    A reader still blocked after that is left to end (and close its pipe) on its own.
    """
    deadline = time.monotonic() + READER_JOIN_TIMEOUT_S
    for reader in readers:
        reader.join(timeout=max(deadline - time.monotonic(), 0.0))
    if any(reader.is_alive() for reader in readers):
        log.warning(
            "chat download output still open %g s after the tool ended; not waiting for it",
            READER_JOIN_TIMEOUT_S,
        )


def run_command(
    args: Sequence[str],
    *,
    timeout_s: float | None = None,
    on_progress: Callable[[float], None] | None = None,
) -> CommandResult:
    """Run ``args`` without a shell and with no stdin, and capture its output.

    A run longer than ``timeout_s`` seconds is ended: the child and everything it started are
    killed (`autoclipper.processes`), then `subprocess.TimeoutExpired` is raised. An interrupt
    (Ctrl+C) kills them too.

    With `on_progress`, stdout is read while the tool runs and `on_progress` is called with each
    new ``Downloading N%`` as N/100 (`_DownloadProgress`); output without such lines reports
    nothing. Either way the whole output is returned once the tool exits, decoded as UTF-8 with
    errors replaced.

    Raises:
        OSError: The program could not be started.
        subprocess.TimeoutExpired: The command ran longer than ``timeout_s`` seconds.
    """
    if on_progress is not None:
        return _run_reading_progress(args, timeout_s=timeout_s, on_progress=on_progress)
    completed = run_captured(args, timeout_s=timeout_s)
    return CommandResult(completed.returncode, _text(completed.stdout), _text(completed.stderr))


def _text(output: bytes) -> str:
    text = output.decode("utf-8", errors="replace")
    return text.replace("\r\n", "\n").replace("\r", "\n")


CHAT_DOWNLOAD_THREADS: Final = 1
"""``chatdownload --threads``: one sequential pass. The default 4 parallel chunks lose most of a
busy VOD's chat without reporting an error (#240). One thread is bound by the message count: about
256 messages per second (38,897 in 152 s on the demo VOD)."""

CHAT_TIMEOUT_BASE_S: Final = 15 * 60.0
"""How long one chatdownload may run before scaling (even a short VOD's chat takes minutes)."""

CHAT_TIMEOUT_PER_VOD_HOUR_S: Final = 15 * 60.0
"""Additional seconds allowed per hour of VOD (#240). One thread runs at about 256 messages per
second, so a busy 100k-messages-an-hour chat needs about 6.5 minutes per VOD-hour; 15 leaves
more than twice that, and a 12-hour subathon gets 3 h 15 min."""

CHAT_TIMEOUT_UNKNOWN_VOD_S: Final = 4 * 60 * 60.0
"""The bound when the VOD's length is unknown (its metadata step failed): four hours."""

CHAT_BYTES_PER_VOD_HOUR: Final = 50 * 1024 * 1024
"""Estimated raw JSON plus pseudonymized Parquet per VOD-hour, for the free-space check."""

CHAT_RETRY_DELAYS_S: tuple[float, ...] = (2.0, 5.0)
"""Seconds to wait before each new try of a ``chatdownload`` that failed quickly (three tries in
all). Read at call time."""

RETRY_WITHIN_S: Final = 60.0
"""Only a try that failed within this many seconds is tried again.

A crash at the tool's first step (its video query: Twitch answering with empty data made it
exit with an unhandled exception for a while, for VODs that exist) ends within seconds, so
trying again costs little. A run that fails later, or times out, has already spent most of the
stage: trying it in full again could triple the stage, so it fails at once. The tool's output
can't be read (it can contain chat), so a quick refusal is tried again too: two short tries."""


def wait_or_stop(seconds: float, stop: threading.Event | None) -> bool:
    """Wait `seconds` before the next try; True, at once, when `stop` is set.

    `stop` is set when the server is stopping, so no further try starts.
    """
    if stop is None:
        time.sleep(seconds)
        return False
    return stop.wait(seconds)


_wait = wait_or_stop
"""How the downloads here wait between tries; tests replace it so they don't wait."""

_monotonic = time.monotonic
"""The clock a try is timed with (`RETRY_WITHIN_S`); tests replace it."""


def chat_download_timeout_s(vod_duration_s: float | None) -> float:
    """How long one ``chatdownload`` may run (#89): generous, and scaled to the VOD's length.

    Real chat downloads take minutes; the bound exists so a tool that stops making progress
    fails its step (recorded, like any tool failure) instead of hanging ingest forever.
    """
    if vod_duration_s is None:
        return CHAT_TIMEOUT_UNKNOWN_VOD_S
    return CHAT_TIMEOUT_BASE_S + CHAT_TIMEOUT_PER_VOD_HOUR_S * vod_duration_s / 3600.0


def chat_download_estimate_bytes(vod_duration_s: float | None) -> int:
    """Estimated room one chat download needs; None assumes one VOD-hour, the least it assumes."""
    hours = max(1.0, (vod_duration_s or 0.0) / 3600.0)
    return math.ceil(hours * CHAT_BYTES_PER_VOD_HOUR)


def find_twitchdownloader(binary: str | Path | None = None) -> Path:
    """Return the path of the TwitchDownloaderCLI executable.

    Args:
        binary: A path to the executable, or a command name to look up on ``PATH``. None uses
            AutoClipper's tool discovery order (``AUTOCLIPPER_TWITCH_DOWNLOADER_PATH`` ->
            managed tools folder -> ``PATH``).

    Raises:
        ChatDownloadError: No such executable was found. The message says how to install it.
    """
    if binary is None or binary == TOOL_NAME:
        from autoclipper.tools.discovery import ConfiguredToolError, resolve_tool

        try:
            resolved = resolve_tool("twitch_downloader")
        except ConfiguredToolError as exc:
            raise ChatDownloadError(str(exc)) from None
        if resolved is None:
            raise ChatDownloadError(
                f"{TOOL_NAME} was not found on PATH or in AutoClipper's managed tools folder. "
                f"Download release {PINNED_TOOL_VERSION} from {_RELEASES_URL} and put it on "
                f"PATH, or set AUTOCLIPPER_TWITCH_DOWNLOADER_PATH (see {_SETUP_DOCS})."
            )
        return resolved.path

    found = shutil.which(binary)
    if found is None:
        raise ChatDownloadError(
            f"{TOOL_NAME} was not found at {binary}. Download release {PINNED_TOOL_VERSION} from "
            f"{_RELEASES_URL} and put it on PATH, or pass its path (see {_SETUP_DOCS})."
        )
    return Path(found)


def remove_raw_chat(path: Path) -> bool:
    """Delete a raw chat file (it holds usernames); whether it is gone.

    Windows won't delete a file another program (an antivirus scanner) has open, so this waits
    a moment for it. A file that stays is logged, never raised: it mustn't cost the user a chat
    replay that downloaded fine, and the video's next analysis deletes it.
    """
    try:
        retry_windows_lock(lambda: path.unlink(missing_ok=True))
    except OSError as exc:
        log.warning("raw chat file not deleted path=%s error=%s", path, exc.strerror)
        return False
    return True


def build_chatdownload_command(
    binary: Path, video_id: str, output_path: Path, *, embed_images: bool = False
) -> list[str]:
    """Return the TwitchDownloaderCLI ``chatdownload`` argument list for one VOD's chat as JSON.

    ``--threads 1`` (`CHAT_DOWNLOAD_THREADS`) downloads the replay in one pass: with the tool's
    default of 4 parallel chunks, 1.56.5 silently returned about an eighth of the demo VOD's
    chat, with half-hour holes and exit code 0 (#240). ``--collision Overwrite`` keeps the tool
    from prompting when ``output_path`` exists (stdin is closed). ``--embed-images`` also embeds
    the BTTV/FFZ/7TV emote lists, which makes third-party emotes countable, at the cost of
    downloading every emote image into the file.

    Raises:
        ValueError: ``video_id`` is not all digits, or ``output_path`` does not end in ``.json``
            (the tool picks its output format from the extension).
    """
    _check_video_id(video_id)
    _check_output_path(output_path)
    command = [str(binary), "chatdownload", "--id", video_id, "--output", str(output_path)]
    command += ["--threads", str(CHAT_DOWNLOAD_THREADS), "--collision", "Overwrite"]
    if embed_images:
        command.append("--embed-images")
    return command


def download_chat(
    video_id: str,
    raw_path: Path,
    *,
    salt: SecretStr,
    binary: str | Path | None = None,
    runner: CommandRunner = run_command,
    timeout_s: float | None = CHAT_TIMEOUT_UNKNOWN_VOD_S,
    embed_images: bool = False,
    keep_raw: bool = False,
    stop: threading.Event | None = None,
    on_progress: Callable[[float], None] | None = None,
    duration_s: float | None = None,
) -> ChatReplay:
    """Download a VOD's chat replay with TwitchDownloaderCLI and parse it.

    The raw file holds usernames. It is deleted after a successful parse unless ``keep_raw`` is
    set (docs/data/data-governance.md §2), and kept if parsing fails so it can be inspected.

    Before running the tool, checks that the drive holding `raw_path` has room for the estimated
    replay plus a safety margin (`autoclipper.disk_space.InsufficientDiskSpaceError`).

    Args:
        video_id: The Twitch video ID (digits only).
        raw_path: Where the tool writes the raw JSON, e.g. ``<data_dir>/raw/chat/<video_id>.json``.
            Its directory is created if needed; an existing file is deleted first.
        salt: The HMAC key for ``user_hash`` (``get_settings().require_chat_hash_salt()``).
        binary: The TwitchDownloaderCLI executable; see `find_twitchdownloader`.
        runner: Runs the command; the default starts a subprocess.
        timeout_s: How long the tool may run; None leaves it unbounded (a caller's explicit
            choice). No entry point is unbounded by default: the default is the four-hour cap
            (`CHAT_TIMEOUT_UNKNOWN_VOD_S`), and `ingest_vod` passes `chat_download_timeout_s`
            of the VOD's length (#89).
        embed_images: Pass ``--embed-images`` so third-party emotes can be counted.
        keep_raw: Keep the raw file after a successful parse.
        stop: Set when the caller is shutting down: no further try starts (`wait_or_stop`).
        on_progress: Called with the fraction of the comments downloaded (0-1) while the tool
            runs, as it reports it (#333); passed to `runner`. Each try starts again from 0.
            None runs the tool as before #333, reporting nothing.
        duration_s: The VOD's length in seconds, for the free-space estimate; None assumes at
            least one VOD-hour.

    A run that exits with an error within `RETRY_WITHIN_S` is tried again after
    `CHAT_RETRY_DELAYS_S`, unless `stop` is set while it waits; each try is logged (exit code
    and duration only).

    Returns:
        The parsed chat, with ``tool_version`` read from the tool's startup banner.

    Raises:
        ValueError: ``video_id``, ``raw_path`` or ``salt`` is invalid. Nothing is run.
        InsufficientDiskSpaceError: The drive hasn't room for the replay.
        ChatDownloadError: The tool is missing, fails on every try, runs longer than
            `timeout_s` (it is killed and a partial raw file is deleted), does not report its
            version or writes no file, or the file is not a chat replay this parser supports.
    """
    _check_video_id(video_id)
    _check_output_path(raw_path)
    _check_salt(salt)
    command = build_chatdownload_command(
        find_twitchdownloader(binary), video_id, raw_path, embed_images=embed_images
    )
    check_free_space(
        raw_path.parent,
        chat_download_estimate_bytes(duration_s),
        what="download the chat replay",
    )
    raw_path.parent.mkdir(parents=True, exist_ok=True)
    # The file read below must be this run's: an old one would pass for a new download when the
    # tool writes nothing.
    if not remove_raw_chat(raw_path):
        raise ChatDownloadError(
            f"another program has the old chat file open, so a new one can't replace it: {raw_path}"
        )
    delays = CHAT_RETRY_DELAYS_S
    result = CommandResult(1, "", "")
    for attempt in range(1, len(delays) + 2):
        log.info("downloading chat replay video_id=%s try=%d", video_id, attempt)
        started = _monotonic()
        try:
            result = runner(command, timeout_s=timeout_s, on_progress=on_progress)
        except subprocess.TimeoutExpired as exc:
            # A partial raw file holds usernames and is worthless: never keep it (#89). A run
            # that took its whole limit isn't tried again: that could take hours.
            remove_raw_chat(raw_path)
            raise ChatDownloadError(
                f"{TOOL_NAME} chatdownload timed out after {exc.timeout:g} s and was killed for "
                f"video_id={video_id}."
            ) from None
        except OSError as exc:
            raise ChatDownloadError(f"could not start {command[0]}: {exc.strerror}") from None
        if result.returncode == 0:
            break
        # A quick crash (`RETRY_WITHIN_S`) may pass in a moment; a late failure fails at once.
        remove_raw_chat(raw_path)
        took_s = _monotonic() - started
        retry = attempt <= len(delays) and took_s <= RETRY_WITHIN_S
        log.warning(
            "chat download try %d failed video_id=%s exit_code=%d after_s=%.0f%s",
            attempt,
            video_id,
            result.returncode,
            took_s,
            f"; trying again in {delays[attempt - 1]:g} s" if retry else "",
        )
        if retry and _wait(delays[attempt - 1], stop):
            log.info("chat download not tried again: stopping video_id=%s", video_id)
            retry = False
        if not retry:
            raise ChatDownloadError(
                f"{TOOL_NAME} chatdownload failed for video_id={video_id} with exit code "
                f"{result.returncode} (try {attempt}). Its output is not shown because it "
                f"can contain chat content; run the command by hand to see it."
            )
    match = _BANNER_VERSION.search(result.stdout)
    if match is None:
        raise ChatDownloadError(
            f"{TOOL_NAME} did not print its version banner ({TOOL_NAME} <version>) on stdout, "
            f"so the download can't be traced to a tool version. Raw file, if any: {raw_path}"
        )
    tool_version = match.group(1)
    if tool_version != PINNED_TOOL_VERSION:
        log.warning(
            "untested tool version tool=%s tool_version=%s pinned_version=%s",
            TOOL_NAME,
            tool_version,
            PINNED_TOOL_VERSION,
        )
    if not raw_path.is_file():
        raise ChatDownloadError(f"{TOOL_NAME} exited successfully but wrote no file at {raw_path}")
    try:
        data = retry_windows_lock(raw_path.read_bytes)  # a scanner may hold the new file a moment
        replay = parse_chat_json(data, video_id=video_id, salt=salt)
    except ChatDownloadError as exc:
        exc.add_note(
            f"The raw file was kept at {raw_path}; it holds usernames, delete it after use."
        )
        raise
    if not keep_raw:
        remove_raw_chat(raw_path)
    log.info(
        "downloaded chat replay video_id=%s tool_version=%s raw_kept=%s",
        video_id,
        tool_version,
        keep_raw,
    )
    return replace(replay, tool_version=tool_version)


def parse_chat_json(data: bytes, *, video_id: str, salt: SecretStr) -> ChatReplay:
    """Parse a TwitchDownloader chat JSON file into pseudonymized `ChatMessage` records.

    Comments that don't have the expected shape are skipped, counted per reason and logged by
    count only. A file that isn't a supported chat replay of ``video_id`` raises instead.

    The ``comments`` array is decoded one comment at a time and each comment is reduced to the
    fields a message needs before the next one is read (`_load_json`), so the whole replay is
    never held as one tree of JSON objects (#115). The result is the same as decoding the file
    in one go: the whole file is still read and checked before any message is returned.

    Args:
        data: The file's bytes (UTF-8 JSON, as TwitchDownloaderCLI writes it).
        video_id: The Twitch video ID the file must belong to.
        salt: The HMAC key for ``user_hash``.

    Raises:
        ValueError: ``video_id`` is not all digits, or ``salt`` is blank.
        ChatDownloadError: The data is not JSON, has an unsupported or missing
            ``FileInfo.Version``, belongs to another video, or lacks the ``comments`` list.
    """
    _check_video_id(video_id)
    _check_salt(salt)
    scan = _CommentScan(video_id, salt)
    root = _load_json(data, scan)
    format_version = _format_version(root)
    video = root.get("video")
    if not isinstance(video, dict) or video.get("id") != video_id:
        raise ChatDownloadError(f"the chat file is not the chat of video_id={video_id}")
    if root.get("comments") is not _STREAMED_COMMENTS:
        raise ChatDownloadError("the chat file has no comments list")
    third_party = _third_party_emote_names(root.get("embeddedData"))

    # Redaction needs every commenter's name, and the third-party emote list comes after the
    # comments in the file, so both are applied once the whole file has been read.
    redact = _Redactor(scan.names)
    emote_names = third_party or frozenset()
    pending = scan.comments
    pending.reverse()
    messages: list[ChatMessage] = []
    while pending:  # popped one by one, so each scanned comment is freed once it is converted
        messages.append(pending.pop().to_message(video_id, redact, emote_names))
    malformed = scan.malformed

    if malformed:
        log.warning(
            "skipped malformed chat messages video_id=%s n=%d reasons=%s",
            video_id,
            malformed.total(),
            ",".join(f"{reason}:{n}" for reason, n in sorted(malformed.items())),
        )
    log.info(
        "parsed chat replay video_id=%s n_messages=%d n_malformed=%d format_version=%s "
        "third_party_emotes=%s",
        video_id,
        len(messages),
        malformed.total(),
        format_version,
        third_party is not None,
    )
    return ChatReplay(
        video_id=video_id,
        messages=tuple(messages),
        malformed_reasons=MappingProxyType(dict(sorted(malformed.items()))),
        format_version=format_version,
        third_party_emotes_detectable=third_party is not None,
    )


def redact_mentions(text: str) -> str:
    """Replace every ``@`` mention in ``text`` with ``@user`` (rule 2 in the module docstring)."""
    return _MENTION.sub("@user", text)


class _MalformedCommentError(Exception):
    """A comment is skipped. ``reason`` is a fixed label; the comment's content is never kept."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class _Redactor:
    """Applies the three text-redaction rules from the module docstring."""

    def __init__(self, known_names: Collection[str]) -> None:
        self._known_keys = frozenset(_name_key(name) for name in known_names)

    def __call__(self, text: str) -> str:
        text = _GIFT_NOTICE_NAME.sub("user", text)
        text = redact_mentions(text)
        if text.isascii():  # no combining marks possible: the fast regex path
            return _WORD.sub(lambda match: self._redact_word(match.group()), text)
        return "".join(
            self._redact_word(run) if is_word else run
            for is_word, chars in groupby(text, key=_is_word_char)
            for run in ("".join(chars),)
        )

    def _redact_word(self, word: str) -> str:
        return "user" if _name_key(word) in self._known_keys else word


def _is_word_char(char: str) -> bool:
    """A letter, digit, ``_`` or combining mark (regex word classes leave marks out)."""
    return char == "_" or char.isalnum() or unicodedata.category(char).startswith("M")


def _name_key(name: str) -> str:
    """Unicode canonical caseless form: NFD(casefold(NFD(name)))."""
    return unicodedata.normalize("NFD", unicodedata.normalize("NFD", name).casefold())


def _check_video_id(video_id: str) -> None:
    # The value is not echoed: a wrong argument could be anything, including a username.
    if not _VIDEO_ID.fullmatch(video_id):
        raise ValueError("video_id must be a Twitch video ID made of digits only")


def _check_output_path(output_path: Path) -> None:
    if output_path.suffix.lower() != ".json":
        raise ValueError("output_path must end in .json; the tool picks the format by extension")


def _check_salt(salt: SecretStr) -> None:
    # Checked up front so a bad salt fails before a long download, not on the first message.
    if not salt.get_secret_value().strip():
        raise ValueError("the salt is empty or blank; set AUTOCLIPPER_CHAT_HASH_SALT")


def _load_json(data: bytes, scan: "_CommentScan") -> dict[str, object]:
    """Decode the file's top-level object, handing each element of ``comments`` to `scan`.

    The returned object holds every other member as `json.loads` would decode it, and
    ``comments`` is `_STREAMED_COMMENTS` when it was an array (or the decoded value when it
    wasn't). Errors are the ones `json.loads` gives for the same text, so a file is accepted or
    rejected exactly as before.
    """
    # Errors are raised `from None`: decode and JSON errors keep the whole input on the exception.
    if data[:2] == b"\x1f\x8b":
        raise ChatDownloadError("the chat file is gzip-compressed; download it without compression")
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ChatDownloadError("the chat file is not UTF-8 text") from None
    try:
        root = _decode_root(text, scan)
    except json.JSONDecodeError as exc:
        raise ChatDownloadError(
            f"the chat file is not valid JSON (line {exc.lineno}, column {exc.colno})"
        ) from None
    if root is None:
        raise ChatDownloadError("the chat file is not a JSON object")
    return root


_JSON_DECODER: Final = json.JSONDecoder()
_JSON_WHITESPACE: Final = re.compile(r"[ \t\n\r]*")
_STREAMED_COMMENTS: Final = object()
"""Stands in for the ``comments`` array in `_load_json`'s result: its elements went to the scan."""


def _skip(text: str, pos: int) -> int:
    """The index of the first non-whitespace character at or after ``pos``."""
    match = _JSON_WHITESPACE.match(text, pos)
    return pos if match is None else match.end()


def _decode_root(text: str, scan: "_CommentScan") -> dict[str, object] | None:
    """`_load_json`'s decoder: the top-level object, or None if the text holds another value.

    Mirrors `json.loads` for the top-level object and the ``comments`` array, and uses the
    standard decoder for every value inside them; raises `json.JSONDecodeError` like it does.
    """
    decode = _JSON_DECODER.raw_decode
    end = _skip(text, 0)
    if text[end : end + 1] != "{":
        # Not an object: json.loads tells apart "invalid JSON" and "valid, but not an object".
        json.loads(text)
        return None
    root: dict[str, object] = {}
    end = _skip(text, end + 1)
    if text[end : end + 1] == "}":
        end += 1
    else:
        while True:
            if text[end : end + 1] != '"':
                raise json.JSONDecodeError(
                    "Expecting property name enclosed in double quotes", text, end
                )
            key, end = decode(text, end)
            end = _skip(text, end)
            if text[end : end + 1] != ":":
                raise json.JSONDecodeError("Expecting ':' delimiter", text, end)
            end = _skip(text, end + 1)
            if key == "comments" and text[end : end + 1] == "[":
                scan.reset()  # a repeated key replaces the earlier value, as in json.loads
                end = _decode_comments(text, end + 1, scan)
                root[key] = _STREAMED_COMMENTS
            else:
                root[key], end = decode(text, end)
            end = _skip(text, end)
            delimiter = text[end : end + 1]
            if delimiter == "}":
                end += 1
                break
            if delimiter != ",":
                raise json.JSONDecodeError("Expecting ',' delimiter", text, end)
            end = _skip(text, end + 1)
    end = _skip(text, end)
    if end != len(text):
        raise json.JSONDecodeError("Extra data", text, end)
    return root


def _decode_comments(text: str, end: int, scan: "_CommentScan") -> int:
    """Decode the array elements starting at ``end`` (just past ``[``); return the end index."""
    decode = _JSON_DECODER.raw_decode
    end = _skip(text, end)
    if text[end : end + 1] == "]":
        return end + 1
    while True:
        comment, end = decode(text, end)
        scan.add(comment)
        end = _skip(text, end)
        delimiter = text[end : end + 1]
        if delimiter == "]":
            return end + 1
        if delimiter != ",":
            raise json.JSONDecodeError("Expecting ',' delimiter", text, end)
        end = _skip(text, end + 1)


def _format_version(root: dict[str, object]) -> str:
    file_info = root.get("FileInfo")
    version = file_info.get("Version") if isinstance(file_info, dict) else None
    parts = (
        [version.get(key) for key in ("Major", "Minor", "Patch")]
        if isinstance(version, dict)
        else []
    )
    if len(parts) != 3 or not all(_is_count(part) for part in parts):
        raise ChatDownloadError(
            "the file has no valid FileInfo.Version, so it is not a TwitchDownloader chat replay"
        )
    format_version = ".".join(str(part) for part in parts)
    if format_version not in SUPPORTED_FORMAT_VERSIONS:
        raise ChatDownloadError(
            f"unsupported chat file format version {format_version}; this parser supports "
            f"{', '.join(sorted(SUPPORTED_FORMAT_VERSIONS))} (TwitchDownloaderCLI "
            f"{PINNED_TOOL_VERSION})"
        )
    return format_version


def _third_party_emote_names(embedded: object) -> frozenset[str] | None:
    """Names of the embedded BTTV/FFZ/7TV emotes, or None if the file embeds none."""
    if embedded is None:
        return None
    entries = embedded.get("thirdParty") if isinstance(embedded, dict) else None
    if not isinstance(entries, list):
        raise ChatDownloadError("the chat file's embeddedData has no thirdParty list")
    names = [entry.get("name") if isinstance(entry, dict) else None for entry in entries]
    if not all(isinstance(name, str) and name for name in names):
        raise ChatDownloadError("the chat file's embeddedData.thirdParty has an emote without name")
    return frozenset(name for name in names if isinstance(name, str))


def _is_name(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and bool(value.strip())


class _CommentScan:
    """Reduces each decoded comment to what its message needs, as `_load_json` streams them.

    Each well-formed comment becomes a `_ScannedComment`; every commenter's names are collected
    on the way, malformed comments included.
    """

    def __init__(self, video_id: str, salt: SecretStr) -> None:
        self._video_id = video_id
        self._salt = salt
        self._hashes: dict[str, str] = {}  # user ID -> user_hash, so each ID is hashed once
        self.reset()

    def reset(self) -> None:
        """Forget the comments seen so far (the file repeats its ``comments`` key)."""
        self.comments: list[_ScannedComment] = []
        self.names: set[str] = set()  # logins and display names, malformed comments included
        self.malformed: Counter[str] = Counter()

    def add(self, comment: object) -> None:
        """Take one decoded element of the ``comments`` array."""
        commenter = comment.get("commenter") if isinstance(comment, dict) else None
        if isinstance(commenter, dict):
            for key in ("name", "display_name"):
                value = commenter.get(key)
                if _is_name(value):
                    self.names.add(value.strip())
        try:
            self.comments.append(_scan_comment(comment, self._video_id, self._salt, self._hashes))
        except _MalformedCommentError as exc:
            self.malformed[exc.reason] += 1


@dataclass(frozen=True, slots=True)
class _ScannedComment:
    """A well-formed comment, before redaction and third-party emote counting.

    Both need the whole file: redaction needs every commenter's name, and the third-party emote
    list (``embeddedData``) comes after the comments.

    Attributes:
        plain_text: The text of the fragments that aren't native emotes, joined by spaces; the
            third-party emote names are counted in it.
    """

    offset_s: float
    user_hash: str
    body: str
    emote_ids: tuple[str, ...]
    plain_text: str
    is_subscriber: bool | None
    is_moderator: bool | None
    bits: int

    def to_message(
        self, video_id: str, redact: _Redactor, third_party: frozenset[str]
    ) -> ChatMessage:
        n_third_party = (
            sum(token in third_party for token in self.plain_text.split()) if third_party else 0
        )
        return ChatMessage(
            video_id=video_id,
            offset_s=self.offset_s,
            user_hash=self.user_hash,
            text=redact(self.body),
            emote_ids=self.emote_ids,
            n_emotes=len(self.emote_ids) + n_third_party,
            is_subscriber=self.is_subscriber,
            is_moderator=self.is_moderator,
            bits=self.bits,
            source="replay",
        )


def _scan_comment(
    comment: object, video_id: str, salt: SecretStr, hashes: dict[str, str]
) -> _ScannedComment:
    if not isinstance(comment, dict):
        raise _MalformedCommentError("not_an_object")
    if comment.get("content_id") != video_id:
        raise _MalformedCommentError("wrong_video")
    offset = comment.get("content_offset_seconds")
    if not isinstance(offset, int | float) or isinstance(offset, bool):
        raise _MalformedCommentError("bad_offset")
    try:
        offset_s = float(offset)
    except OverflowError:  # an integer too large for a float
        raise _MalformedCommentError("bad_offset") from None
    if not math.isfinite(offset_s) or offset_s < 0:
        raise _MalformedCommentError("bad_offset")
    commenter = comment.get("commenter")
    user_id = commenter.get("_id") if isinstance(commenter, dict) else None
    if not isinstance(user_id, str) or not user_id.strip():
        raise _MalformedCommentError("bad_commenter")
    # Without its login and display name the author's name can't be redacted from the text
    # (rule 3), so such a comment is skipped rather than kept with a name in it.
    if not isinstance(commenter, dict) or not all(
        _is_name(commenter.get(key)) for key in ("name", "display_name")
    ):
        raise _MalformedCommentError("bad_commenter")
    message = comment.get("message")
    body = message.get("body") if isinstance(message, dict) else None
    if not isinstance(message, dict) or not isinstance(body, str):
        raise _MalformedCommentError("bad_message")
    bits = message.get("bits_spent", 0)
    if not _is_count(bits):
        raise _MalformedCommentError("bad_bits")
    emote_ids, plain_text = _emotes(message.get("fragments"))
    is_subscriber, is_moderator = _badge_flags(message.get("user_badges"))

    if user_id not in hashes:
        hashes[user_id] = pseudonymize(user_id, salt)
    return _ScannedComment(
        offset_s=offset_s,
        user_hash=hashes[user_id],
        body=body,
        emote_ids=emote_ids,
        # A message without emotes has one fragment equal to its body: keep one string, not two.
        plain_text=body if plain_text == body else plain_text,
        is_subscriber=is_subscriber,
        is_moderator=is_moderator,
        bits=bits,
    )


def _emotes(fragments: object) -> tuple[tuple[str, ...], str]:
    """Native emote IDs, and the text of the other fragments joined by spaces.

    Splitting that text on whitespace gives the same tokens as splitting each fragment.
    """
    if not isinstance(fragments, list):
        raise _MalformedCommentError("bad_fragments")
    emote_ids: list[str] = []
    texts: list[str] = []
    for fragment in fragments:
        if not isinstance(fragment, dict):
            raise _MalformedCommentError("bad_fragments")
        text, emoticon = fragment.get("text"), fragment.get("emoticon")
        if not isinstance(text, str):
            raise _MalformedCommentError("bad_fragments")
        if emoticon is None:
            texts.append(text)
            continue
        emote_id = emoticon.get("emoticon_id") if isinstance(emoticon, dict) else None
        if not isinstance(emote_id, str) or not emote_id:
            raise _MalformedCommentError("bad_fragments")
        emote_ids.append(emote_id)
    return tuple(emote_ids), texts[0] if len(texts) == 1 else " ".join(texts)


def _badge_flags(badges: object) -> tuple[bool | None, bool | None]:
    """``(is_subscriber, is_moderator)`` from the badge list; unknown without one."""
    if badges is None:
        return None, None
    if not isinstance(badges, list):
        raise _MalformedCommentError("bad_badges")
    badge_ids = [badge.get("_id") if isinstance(badge, dict) else None for badge in badges]
    if not all(isinstance(badge_id, str) for badge_id in badge_ids):
        raise _MalformedCommentError("bad_badges")
    return bool(_SUBSCRIBER_BADGES.intersection(badge_ids)), _MODERATOR_BADGE in badge_ids


def _is_count(value: object) -> TypeGuard[int]:
    """True for a non-negative JSON integer (``bool`` is excluded: it subclasses ``int``)."""
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0
