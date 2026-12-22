"""YouTube live chat replay: yt-dlp's ``live_chat`` subtitle to pseudonymized chat rows.

YouTube live-stream replays (and only those) can carry a chat replay. yt-dlp downloads it as
the ``live_chat`` subtitle: a JSON-lines file whose lines hold ``replayChatItemAction``
entries, each with ``videoOffsetTimeMsec`` and a list of actions. The chat items we read are
``liveChatTextMessageRenderer`` (a normal message), ``liveChatPaidMessageRenderer`` (a Super
Chat) and ``liveChatMembershipItemRenderer`` (a membership notice). Other actions and
renderers (tickers, banners, deletions, stickers, gift announcements) are skipped and counted
in the log, never treated as malformed messages.

Privacy follows the Twitch chat parser (``autoclipper.ingest.chat``): each author's stable
``authorExternalChannelId`` becomes ``user_hash`` through `autoclipper.privacy.pseudonymize`,
and message text goes through the same `_Redactor` rules (``@`` mentions become ``@user``,
known author names and gift-sub notice names become ``user``). The raw JSON-lines file holds
usernames; `download_youtube_live_chat` deletes it after parsing and on every failure.

Text and emoji runs: text runs are joined as they are. A standard Unicode emoji run becomes
its emoji character(s) in ``text`` (``emojiId`` holds the character itself or its hex code,
else the shortcut is used). A
custom channel emoji run becomes its shortcut text (``:name:``) and is counted in
``emote_ids`` / ``n_emotes``, like a native Twitch emote. Like Twitch, where cheers and
sub/gift notices are ordinary chat messages, paid messages and membership notices are
messages too; ``bits`` is 0 (YouTube has no Twitch bits) and membership rows have
``is_subscriber`` True. Badges map Member to ``is_subscriber`` and Moderator to
``is_moderator``.

Offsets are float seconds from the video's start (``videoOffsetTimeMsec`` / 1000).
"""

import contextlib
import io
import json
import logging
import math
import re
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from types import MappingProxyType
from typing import BinaryIO, Final

from pydantic import SecretStr

from autoclipper.fsutil import retry_windows_lock
from autoclipper.ingest.chat import (
    ChatDownloadError,
    ChatMessage,
    ChatReplay,
    _check_salt,
    _name_key,
    _Redactor,
)
from autoclipper.ingest.media import (
    NETWORK_RETRIES,
    release_failed_download,
    video_path_key,
    vod_url,
)
from autoclipper.ingest.youtube import read_youtube_live_status, youtube_id
from autoclipper.privacy import pseudonymize

log = logging.getLogger(__name__)

LIVE_CHAT_FORMAT_VERSION: Final = "youtube-live-chat-v1"
"""The ``format_version`` recorded on parsed YouTube live chat replays."""

_RAW_SUFFIX: Final = ".live_chat.json"
"""yt-dlp's subtitle file suffix for the ``live_chat`` language (``<stem>.live_chat.json``)."""

_RENDERERS: Final[tuple[tuple[str, str], ...]] = (
    ("liveChatTextMessageRenderer", "text"),
    ("liveChatPaidMessageRenderer", "paid"),
    ("liveChatMembershipItemRenderer", "membership"),
)
_SKIPPED_ACTIONS: Final = (
    "addLiveChatTickerItemAction",
    "addBannerToLiveChatCommand",
    "removeChatItemAction",
    "markChatItemAsDeletedAction",
)
_UNICODE_EMOJI_ID: Final = re.compile(r"[0-9a-fA-F]{1,6}(?:-[0-9a-fA-F]{1,6})*")
# YouTube handles may hold dots and dashes, which Twitch names can't: "@john.smith-99".
_HANDLE_CHAR: Final = r"[^\s!-/:-@\[-^`{-~]"
_HANDLE: Final = re.compile(rf"{_HANDLE_CHAR}+(?:[.\-]+{_HANDLE_CHAR}+)*")
_AT_HANDLE: Final = re.compile("@" + _HANDLE.pattern)
_OFFSET_NUMBER: Final = re.compile(r"[+-]?[0-9]+(?:\.[0-9]+)?")

type LiveChatFetcher = Callable[[str, Path], bool]
"""Downloads the video's live chat replay to ``raw_path``; returns False when it has none.

The real implementation is `fetch_youtube_live_chat`; tests pass a fake that writes a fixture
or returns False.
"""


def youtube_live_chat_raw_path(data_dir: Path, video_id: str) -> Path:
    """``<data_dir>/raw/chat/<key>.live_chat.json``: the raw replay, deleted after parsing."""
    return data_dir / "raw" / "chat" / f"{video_path_key(video_id)}{_RAW_SUFFIX}"


CHAT_RECHECK_AFTER: Final = timedelta(hours=1)
"""How long a saved "no chat replay" answer is trusted: YouTube can take a while to publish a
stream's chat after it ends, so an analysis after this asks again (the media is kept)."""


def chat_recheck_due(
    data_dir: Path, video_id: str, *, answered_at: datetime, now: datetime
) -> bool:
    """Whether to ask YouTube again for a video that had no chat replay at `answered_at`.

    Never for a video YouTube says wasn't a live stream: only streams have a chat replay.
    """
    if now - answered_at < CHAT_RECHECK_AFTER:
        return False
    return read_youtube_live_status(data_dir, video_id) != "not_live"


def remove_youtube_live_chat_files(raw_path: Path) -> None:
    """Remove `raw_path` and every yt-dlp temp file for the ``live_chat`` subtitle.

    yt-dlp can leave ``<stem>.part``, ``.ytdl`` or fragment files next to the final path, and
    all of them can hold raw chat (usernames included). Best effort: a file another process
    holds open is ignored rather than masking the caller's outcome.
    """
    parent = raw_path.parent
    if parent.is_dir():
        for candidate in parent.glob(f"{raw_path.stem}*"):
            with contextlib.suppress(OSError):
                candidate.unlink(missing_ok=True)
    with contextlib.suppress(OSError):
        raw_path.unlink(missing_ok=True)


def youtube_live_chat_ytdlp_options(video_id: str, raw_path: Path) -> dict[str, object]:
    """The yt-dlp options fetching a YouTube video's ``live_chat`` subtitle only.

    The CLI equivalent is ``yt-dlp --skip-download --write-subs --sub-langs live_chat
    --sub-format json``: the video itself isn't downloaded again. yt-dlp writes the subtitle
    next to ``raw_path`` as ``<stem>.live_chat.json``; `raw_path` must have that name.
    """
    youtube_id(video_id)
    name = raw_path.name
    if not name.endswith(_RAW_SUFFIX) or name == _RAW_SUFFIX:
        raise ValueError(f"raw_path must end in {_RAW_SUFFIX}")
    stem = name.removesuffix(_RAW_SUFFIX)
    from autoclipper.ingest.media import _YtDlpLogger, youtube_ytdlp_options

    return {
        "skip_download": True,
        "writesubtitles": True,
        "subtitleslangs": ["live_chat"],
        "subtitlesformat": "json",
        "nopart": True,
        "noplaylist": True,
        "noprogress": True,
        "color": "never",
        "retries": NETWORK_RETRIES,
        "fragment_retries": NETWORK_RETRIES,
        "external_downloader": {"default": "native"},
        "fixup": "never",
        "paths": {"home": str(raw_path.parent)},
        "outtmpl": {"default": f"{stem}.%(ext)s"},
        "logger": _YtDlpLogger(),
        **youtube_ytdlp_options(),
    }


def fetch_youtube_live_chat(video_id: str, raw_path: Path) -> bool:
    """Download a YouTube video's live chat replay with yt-dlp; False when it has none.

    The real `LiveChatFetcher`. yt-dlp writes the subtitle only when the page lists a
    ``live_chat`` replay; a video without one (an ordinary upload, or a stream with chat
    turned off) finishes without writing a file and returns False. Errors propagate to the
    ingest step, which records them as a failed chat step.
    """
    youtube_id(video_id)
    options = youtube_live_chat_ytdlp_options(video_id, raw_path)
    raw_path.parent.mkdir(parents=True, exist_ok=True)
    remove_youtube_live_chat_files(raw_path)
    import yt_dlp  # Deferred: importing yt-dlp takes about a second.

    try:
        # The ignore: Pyright's bundled yt-dlp stubs type params as a TypedDict
        # (see media._extract).
        with yt_dlp.YoutubeDL(options) as ydl:  # pyright: ignore[reportArgumentType]
            ydl.extract_info(vod_url(video_id), download=True)
    except BaseException as exc:
        # yt-dlp raises with the chat file still open, and Windows won't delete an open file.
        release_failed_download(exc, raw_path.parent, raw_path.name.removesuffix(_RAW_SUFFIX))
        remove_youtube_live_chat_files(raw_path)
        raise
    if not raw_path.is_file():
        remove_youtube_live_chat_files(raw_path)
        return False
    return True


def probe_youtube_live_chat(
    video_id: str, raw_path: Path, *, fetcher: LiveChatFetcher | None = None
) -> bool:
    """Whether the video has a live chat replay; deletes the raw file either way."""
    fetch = fetch_youtube_live_chat if fetcher is None else fetcher
    try:
        youtube_id(video_id)
        return bool(fetch(video_id, raw_path)) and raw_path.is_file()
    finally:
        remove_youtube_live_chat_files(raw_path)


def download_youtube_live_chat(
    video_id: str,
    raw_path: Path,
    *,
    salt: SecretStr,
    fetcher: LiveChatFetcher | None = None,
) -> ChatReplay | None:
    """Fetch and parse a YouTube video's live chat replay; None when the video has none.

    The raw file holds usernames and is deleted after parsing and on every failure, together
    with any yt-dlp temp files (``.part`` and the like).

    Raises:
        ValueError: ``video_id`` isn't a YouTube video ID, or ``salt`` is blank.
        ChatDownloadError: The replay file is gzip-compressed or can't be read.
    """
    fetch = fetch_youtube_live_chat if fetcher is None else fetcher
    try:
        youtube_id(video_id)
        _check_salt(salt)
        found = fetch(video_id, raw_path)
        if not found or not raw_path.is_file():
            return None
        return parse_youtube_live_chat_file(raw_path, video_id=video_id, salt=salt)
    finally:
        remove_youtube_live_chat_files(raw_path)


def parse_youtube_live_chat(data: bytes, *, video_id: str, salt: SecretStr) -> ChatReplay:
    """Parse a YouTube live chat JSON-lines replay into pseudonymized `ChatMessage` records.

    Malformed lines (bad JSON, invalid UTF-8, too deeply nested), actions and items are
    skipped and counted per reason; good lines around them are kept. Logs carry counts and
    line numbers only, never raw chat content.

    Raises:
        ValueError: ``video_id`` isn't a YouTube video ID, or ``salt`` is blank.
        ChatDownloadError: The data is gzip-compressed.
    """
    youtube_id(video_id)
    _check_salt(salt)
    return _parse_stream(io.BytesIO(data), video_id=video_id, salt=salt)


def parse_youtube_live_chat_file(path: Path, *, video_id: str, salt: SecretStr) -> ChatReplay:
    """Parse a YouTube live chat JSON-lines file from disk, one line at a time.

    Raises:
        ValueError: ``video_id`` isn't a YouTube video ID, or ``salt`` is blank.
        ChatDownloadError: The file is gzip-compressed or can't be read.
    """
    youtube_id(video_id)
    _check_salt(salt)
    try:
        with retry_windows_lock(lambda: path.open("rb")) as stream:
            return _parse_stream(stream, video_id=video_id, salt=salt)
    except OSError as exc:
        raise ChatDownloadError(
            f"couldn't read the live chat replay file: {exc.strerror or type(exc).__name__}"
        ) from None


def _parse_stream(stream: BinaryIO, *, video_id: str, salt: SecretStr) -> ChatReplay:
    """Parse JSON lines from `stream` one line at a time."""
    scan = _LiveChatScan(video_id, salt)
    first = True
    for line_no, raw_line in enumerate(stream, start=1):
        if first:
            first = False
            if raw_line[:2] == b"\x1f\x8b":
                raise ChatDownloadError(
                    "the live chat file is gzip-compressed; yt-dlp writes plain JSON lines"
                )
        scan.add_raw_line(raw_line, line_no)
    return scan.replay()


class _MalformedItemError(Exception):
    """One chat item is skipped. ``reason`` is a fixed label; its content is never kept."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True, slots=True)
class _ScannedItem:
    """A well-formed chat item before text redaction."""

    item_id: str | None
    offset_s: float
    user_hash: str
    body: str
    emote_ids: tuple[str, ...]
    is_subscriber: bool | None
    is_moderator: bool | None


class _LiveChatScan:
    """Collects items, author names and malformed counts from a JSON-lines replay."""

    def __init__(self, video_id: str, salt: SecretStr) -> None:
        self._video_id = video_id
        self._salt = salt
        self._hashes: dict[str, str] = {}
        self._seen_ids: set[str] = set()
        self._deleted_ids: set[str] = set()
        self._deleted_authors: set[str] = set()
        self.items: list[_ScannedItem] = []
        self.names: set[str] = set()
        self.malformed: Counter[str] = Counter()
        self.skipped: Counter[str] = Counter()

    def add_raw_line(self, raw_line: bytes, line_no: int) -> None:
        try:
            text = raw_line.decode("utf-8-sig")
        except UnicodeDecodeError:
            self._skip_line("bad_encoding", line_no)
            return
        self.add_line(text, line_no=line_no)

    def add_line(self, line: str, *, line_no: int = 0) -> None:
        stripped = line.strip()
        if not stripped:
            return
        try:
            decoded: object = json.loads(stripped)
        except (json.JSONDecodeError, RecursionError):
            self._skip_line("bad_json", line_no)
            return
        if not isinstance(decoded, Mapping):
            self._skip_line("not_an_object", line_no)
            return
        replay = decoded.get("replayChatItemAction")
        if not isinstance(replay, Mapping):
            self._skip_line("bad_action", line_no)
            return
        raw_offset = replay.get("videoOffsetTimeMsec")
        if raw_offset is None:
            raw_offset = decoded.get("videoOffsetTimeMsec")
        offset_s = _offset_s(raw_offset)
        if offset_s is None:
            self._skip_line("bad_offset", line_no)
            return
        actions = replay.get("actions")
        if not isinstance(actions, list):
            self._skip_line("bad_action", line_no)
            return
        for action in actions:
            if not isinstance(action, Mapping):
                self._skip_line("bad_action", line_no)
                continue
            if self._handle_deletion(action):
                continue
            add = action.get("addChatItemAction")
            if not isinstance(add, Mapping):
                self.skipped[_skipped_kind(action)] += 1
                continue
            item = add.get("item")
            if not isinstance(item, Mapping):
                self._skip_line("bad_message", line_no)
                continue
            renderer = _renderer_of(item)
            if renderer is None:
                if "liveChatPaidStickerRenderer" in item:
                    self.skipped["sticker"] += 1
                else:
                    self.skipped["other_renderer"] += 1
                continue
            kind, data = renderer
            for name in _author_names(data):
                self.names.add(name)
            if offset_s <= 0 and _before_start(data):
                self.skipped["before_start"] += 1
                continue
            try:
                scanned = self._scan_item(data, kind, offset_s)
            except _MalformedItemError as exc:
                self.malformed[exc.reason] += 1
                log.debug(
                    "skipped live chat item video_id=%s line=%d reason=%s",
                    self._video_id,
                    line_no,
                    exc.reason,
                )
                continue
            if scanned.item_id is not None and scanned.item_id in self._deleted_ids:
                self.skipped["deleted"] += 1
                continue
            if scanned.user_hash in self._deleted_authors:
                self.skipped["deleted"] += 1
                continue
            if scanned.item_id is not None:
                if scanned.item_id in self._seen_ids:
                    self.skipped["duplicate"] += 1
                    continue
                self._seen_ids.add(scanned.item_id)
            self.items.append(scanned)

    def _handle_deletion(self, action: Mapping[str, object]) -> bool:
        """Record a deletion action; True when `action` is one.

        The replay can mark one item deleted (``markChatItemAsDeletedAction`` or
        ``removeChatItemAction`` with a ``targetItemId``) or every item by one author
        (``markChatItemsByAuthorAsDeletedAction``). Deleted items are dropped at the end,
        including ones deleted after they were added and ones added again after deletion.
        """
        for key in ("removeChatItemAction", "markChatItemAsDeletedAction"):
            if key not in action:
                continue
            payload = action.get(key)
            target = payload.get("targetItemId") if isinstance(payload, Mapping) else None
            if isinstance(target, str) and target.strip():
                self._deleted_ids.add(target.strip())
            self.skipped[key] += 1
            return True
        if "markChatItemsByAuthorAsDeletedAction" in action:
            payload = action.get("markChatItemsByAuthorAsDeletedAction")
            channel_id = payload.get("externalChannelId") if isinstance(payload, Mapping) else None
            if isinstance(channel_id, str) and channel_id.strip():
                if channel_id not in self._hashes:
                    self._hashes[channel_id] = pseudonymize(channel_id, self._salt)
                self._deleted_authors.add(self._hashes[channel_id])
            self.skipped["markChatItemsByAuthorAsDeletedAction"] += 1
            return True
        return False

    def _skip_line(self, reason: str, line_no: int) -> None:
        self.malformed[reason] += 1
        log.debug(
            "skipped live chat line video_id=%s line=%d reason=%s",
            self._video_id,
            line_no,
            reason,
        )

    def _scan_item(
        self, renderer: Mapping[str, object], kind: str, offset_s: float
    ) -> _ScannedItem:
        channel_id = renderer.get("authorExternalChannelId")
        if not isinstance(channel_id, str) or not channel_id.strip():
            raise _MalformedItemError("bad_commenter")
        # Without the author's name, the name can't be redacted from the text (rule 3), so
        # the item is skipped rather than kept with a name in it.
        if _text_value(renderer.get("authorName")) is None:
            raise _MalformedItemError("bad_commenter")
        message = renderer.get("message")
        runs: object = message.get("runs") if isinstance(message, Mapping) else None
        if kind == "membership" and not isinstance(runs, list):
            header = renderer.get("headerSubtext")
            runs = header.get("runs") if isinstance(header, Mapping) else None
        if not isinstance(runs, list):
            raise _MalformedItemError("bad_message")
        body, emote_ids = _runs(runs)
        is_subscriber, is_moderator = _badge_flags(renderer.get("authorBadges"))
        if kind == "membership":
            is_subscriber = True
        if channel_id not in self._hashes:
            self._hashes[channel_id] = pseudonymize(channel_id, self._salt)
        raw_id = renderer.get("id")
        item_id = raw_id.strip() if isinstance(raw_id, str) and raw_id.strip() else None
        return _ScannedItem(
            item_id=item_id,
            offset_s=offset_s,
            user_hash=self._hashes[channel_id],
            body=body,
            emote_ids=emote_ids,
            is_subscriber=is_subscriber,
            is_moderator=is_moderator,
        )

    def replay(self) -> ChatReplay:
        redact = _Redactor(self.names)
        dotted = frozenset(_name_key(n) for n in self.names if "." in n or "-" in n)
        visible = [
            item
            for item in self.items
            if not (
                (item.item_id is not None and item.item_id in self._deleted_ids)
                or item.user_hash in self._deleted_authors
            )
        ]
        messages = tuple(
            ChatMessage(
                video_id=self._video_id,
                offset_s=item.offset_s,
                user_hash=item.user_hash,
                text=redact(_hide_handles(item.body, dotted)),
                emote_ids=item.emote_ids,
                n_emotes=len(item.emote_ids),
                is_subscriber=item.is_subscriber,
                is_moderator=item.is_moderator,
                bits=0,
                source="replay",
            )
            for item in visible
        )
        if self.malformed:
            log.warning(
                "skipped malformed live chat items video_id=%s n=%d reasons=%s",
                self._video_id,
                sum(self.malformed.values()),
                ",".join(f"{reason}:{n}" for reason, n in sorted(self.malformed.items())),
            )
        if self.skipped:
            log.info(
                "skipped non-message live chat actions video_id=%s n=%d kinds=%s",
                self._video_id,
                sum(self.skipped.values()),
                ",".join(f"{kind}:{n}" for kind, n in sorted(self.skipped.items())),
            )
        log.info(
            "parsed youtube live chat video_id=%s n_messages=%d n_malformed=%d format_version=%s",
            self._video_id,
            len(messages),
            sum(self.malformed.values()),
            LIVE_CHAT_FORMAT_VERSION,
        )
        return ChatReplay(
            video_id=self._video_id,
            messages=messages,
            malformed_reasons=MappingProxyType(dict(sorted(self.malformed.items()))),
            format_version=LIVE_CHAT_FORMAT_VERSION,
            third_party_emotes_detectable=False,
        )


def _renderer_of(item: Mapping[str, object]) -> tuple[str, Mapping[str, object]] | None:
    for key, kind in _RENDERERS:
        data = item.get(key)
        if isinstance(data, Mapping):
            return kind, data
    return None


def _skipped_kind(action: Mapping[str, object]) -> str:
    for key in _SKIPPED_ACTIONS:
        if key in action:
            return key
    return "other_action"


def _offset_s(value: object) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, str):
        text = value.strip()
        if _OFFSET_NUMBER.fullmatch(text) is None:
            return None
        try:
            millis = float(text)
        except (ValueError, OverflowError):
            return None
    elif isinstance(value, int | float):
        try:
            millis = float(value)
        except OverflowError:
            return None
    else:
        return None
    if not math.isfinite(millis) or millis < 0:
        return None
    seconds = millis / 1000.0
    return seconds if math.isfinite(seconds) else None


def _text_value(value: object) -> str | None:
    """Text of a YouTube ``simpleText`` or ``runs`` value, stripped; None when empty.

    Non-text runs (emoji, unknown keys) are read when they can be, else skipped, so an odd
    run doesn't discard the readable part of an author name.
    """
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    if isinstance(value, Mapping):
        simple = value.get("simpleText")
        if isinstance(simple, str):
            stripped = simple.strip()
            return stripped or None
        runs = value.get("runs")
        if isinstance(runs, Sequence) and not isinstance(runs, str | bytes):
            parts: list[str] = []
            for run in runs:
                if not isinstance(run, Mapping):
                    continue
                text = run.get("text")
                if isinstance(text, str):
                    parts.append(text)
                    continue
                if "emoji" in run:
                    try:
                        emoji_text, _ = _emoji_run(run["emoji"])
                    except _MalformedItemError:
                        continue
                    parts.append(emoji_text)
            if parts:
                joined = "".join(parts).strip()
                return joined or None
    return None


def _author_names(renderer: Mapping[str, object]) -> tuple[str, ...]:
    names: list[str] = []
    name = _text_value(renderer.get("authorName"))
    if name is not None:
        names.append(name)
        without_at = name.lstrip("@").strip()
        if without_at and without_at != name:
            names.append(without_at)
    author_name = renderer.get("authorName")
    if isinstance(author_name, Mapping):
        runs = author_name.get("runs")
        if isinstance(runs, Sequence) and not isinstance(runs, str | bytes):
            for run in runs:
                if not isinstance(run, Mapping):
                    continue
                piece = run.get("text")
                if not isinstance(piece, str):
                    continue
                piece = piece.strip()
                if not piece:
                    continue
                names.append(piece)
                stripped = piece.lstrip("@").strip()
                if stripped and stripped != piece:
                    names.append(stripped)
    return tuple(dict.fromkeys(names))


def _before_start(renderer: Mapping[str, object]) -> bool:
    """Whether a message was sent in the waiting room, before the stream began.

    YouTube gives every one of those the offset 0 and shows its real time as negative
    ("-8:31"). Counted at 0:00 they'd look like a burst of chat at the start of the video.
    """
    shown = _text_value(renderer.get("timestampText"))
    return shown is not None and shown.lstrip().startswith(("-", "\u2212"))


def _hide_handles(text: str, dotted_names: frozenset[str]) -> str:
    """Replace whole handles that hold dots or dashes, which the shared redactor would split."""
    text = _AT_HANDLE.sub("@user", text)
    if not dotted_names:
        return text
    return _HANDLE.sub(
        lambda match: "user" if _name_key(match.group()) in dotted_names else match.group(), text
    )


def _runs(runs: list[object]) -> tuple[str, tuple[str, ...]]:
    texts: list[str] = []
    emote_ids: list[str] = []
    for run in runs:
        if not isinstance(run, Mapping):
            continue
        if "text" in run:
            text = run["text"]
            if isinstance(text, str):
                texts.append(text)
            continue
        if "emoji" in run:
            try:
                text, emote_id = _emoji_run(run["emoji"])
            except _MalformedItemError:
                continue
            texts.append(text)
            if emote_id is not None:
                emote_ids.append(emote_id)
            continue
    return "".join(texts), tuple(emote_ids)


def _emoji_run(emoji: object) -> tuple[str, str | None]:
    if not isinstance(emoji, Mapping):
        raise _MalformedItemError("bad_message")
    emoji_id = emoji.get("emojiId")
    if not isinstance(emoji_id, str) or not emoji_id:
        emoji_id = None
    shortcuts = emoji.get("shortcuts")
    shortcut = (
        next((s for s in shortcuts if isinstance(s, str) and s), None)
        if isinstance(shortcuts, list)
        else None
    )
    is_custom = emoji.get("isCustomEmoji")
    if emoji_id is not None and is_custom is not True and not emoji_id.isascii():
        return emoji_id, None  # what YouTube sends today: the emoji character itself
    unicode_id = emoji_id is not None and _UNICODE_EMOJI_ID.fullmatch(emoji_id) is not None
    custom = is_custom is True or (is_custom is not False and not unicode_id)
    if custom:
        emote_id = emoji_id or shortcut
        if emote_id is None:
            raise _MalformedItemError("bad_message")
        return shortcut or emoji_id or "", emote_id
    text = _decode_unicode_emoji_id(emoji_id) if unicode_id and emoji_id else None
    if text is None and shortcut is not None:
        text = shortcut.strip(":")
    if not text:
        raise _MalformedItemError("bad_message")
    return text, None


def _decode_unicode_emoji_id(emoji_id: str) -> str | None:
    try:
        chars = [chr(int(part, 16)) for part in emoji_id.split("-")]
    except (ValueError, OverflowError):
        return None
    if any(0xD800 <= ord(char) <= 0xDFFF for char in chars):
        return None
    return "".join(chars)


def _badge_flags(badges: object) -> tuple[bool | None, bool | None]:
    """``(is_subscriber, is_moderator)`` from YouTube badges; unknown without a badge list.

    Odd badge entries (not an object, no string tooltip) are skipped; they never drop the
    message. A non-list value counts as no badge list.
    """
    if not isinstance(badges, list):
        return None, None
    tooltips: list[str] = []
    for badge in badges:
        if not isinstance(badge, Mapping):
            continue
        inner = badge.get("liveChatAuthorBadgeRenderer")
        if not isinstance(inner, Mapping):
            inner = badge
        tooltip = inner.get("tooltip")
        if isinstance(tooltip, str):
            tooltips.append(tooltip)
    return (
        any(tooltip.startswith("Member") for tooltip in tooltips),
        any(tooltip == "Moderator" for tooltip in tooltips),
    )


__all__ = [
    "LIVE_CHAT_FORMAT_VERSION",
    "ChatDownloadError",
    "LiveChatFetcher",
    "download_youtube_live_chat",
    "fetch_youtube_live_chat",
    "parse_youtube_live_chat",
    "parse_youtube_live_chat_file",
    "probe_youtube_live_chat",
    "remove_youtube_live_chat_files",
    "youtube_live_chat_raw_path",
    "youtube_live_chat_ytdlp_options",
]
