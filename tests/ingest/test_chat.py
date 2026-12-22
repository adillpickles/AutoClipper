"""Tests for autoclipper.ingest.chat: TwitchDownloaderCLI wrapper and chat replay parser."""

import contextlib
import copy
import gzip
import io
import json
import logging
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from pydantic import SecretStr

from autoclipper import fsutil
from autoclipper.disk_space import InsufficientDiskSpaceError
from autoclipper.ingest import chat as chat_module
from autoclipper.ingest.chat import (
    CHAT_TIMEOUT_UNKNOWN_VOD_S,
    PINNED_TOOL_VERSION,
    ChatDownloadError,
    ChatMessage,
    ChatReplay,
    CommandResult,
    build_chatdownload_command,
    chat_download_timeout_s,
    download_chat,
    find_twitchdownloader,
    parse_chat_json,
    redact_mentions,
    run_command,
)
from autoclipper.privacy import pseudonymize

FIXTURES = Path(__file__).parent / "fixtures"
VIDEO_ID = "9000000100"
SALT = SecretStr("fake-salt-5b1e")
BANNER = f"TwitchDownloaderCLI {PINNED_TOOL_VERSION} Copyright (c) lay295 and contributors\n"

# Every login, display name and user ID in the fixtures, including ones that only appear inside
# message text (user_005) or in malformed comments (user_007, user_008, user_009).
RAW_IDENTIFIERS = (
    *(f"user_00{n}" for n in range(1, 10)),
    "テスト六",
    *(f"90000000{n:02d}" for n in range(1, 9)),
)


# Any: parsed JSON test data, indexed freely by the tests that mutate it.
def _fixture() -> dict[str, Any]:
    return json.loads((FIXTURES / "chat_replay.json").read_text(encoding="utf-8"))


def _dump(root: object) -> bytes:
    return json.dumps(root, ensure_ascii=False).encode("utf-8")


def _parse(root: object) -> ChatReplay:
    return parse_chat_json(_dump(root), video_id=VIDEO_ID, salt=SALT)


def _hash(user_id: str) -> str:
    return pseudonymize(user_id, SALT)


def _assert_no_raw_identifiers(text: str) -> None:
    leaked = [raw for raw in RAW_IDENTIFIERS if raw.casefold() in text.casefold()]
    assert not leaked


def _assert_clean_error(exc: BaseException) -> None:
    # The message, notes and any chained exception must not carry chat content.
    _assert_no_raw_identifiers(" ".join([str(exc), repr(exc), *getattr(exc, "__notes__", [])]))
    assert exc.__cause__ is None
    assert exc.__context__ is None or exc.__suppress_context__


# --- Parsing -----------------------------------------------------------------------------------


def test_parses_well_formed_comments_into_chat_messages_rows() -> None:
    replay = _parse(_fixture())

    def row(offset_s: float, user_id: str, text: str, **fields: object) -> ChatMessage:
        base = ChatMessage(
            video_id=VIDEO_ID,
            offset_s=offset_s,
            user_hash=_hash(user_id),
            text=text,
            emote_ids=(),
            n_emotes=0,
            is_subscriber=False,
            is_moderator=False,
            bits=0,
            source="replay",
        )
        return replace(base, **fields)

    assert replay.messages == (
        row(
            1.5, "9000000001", "hello chat Kappa", emote_ids=("25",), n_emotes=1, is_subscriber=True
        ),
        row(3.25, "9000000002", "@user welcome! @user, gg", is_moderator=True),
        row(5.0, "9000000003", "Cheer100 nice play OMEGALUL", is_subscriber=True, bits=100),
        row(
            7.0,
            "9000000001",
            "user subscribed at Tier 1. They've subscribed for 3 months! hype",
            is_subscriber=True,
        ),
        row(8.5, "9000000004", "user gifted a Tier 1 sub to user! "),
        row(
            10.0,
            "9000000002",
            "user is right, mail someone@user.com or see example.tv/@user",
            is_moderator=True,
        ),
        row(
            12.0,
            "9000000006",
            "LUL LUL pepeLaugh",
            emote_ids=("425618", "425618"),
            n_emotes=2,
            is_subscriber=None,
            is_moderator=None,
        ),
        row(13.0, "9000000001", "@user こんにちは user", is_subscriber=True),
    )
    assert replay.video_id == VIDEO_ID
    assert replay.format_version == "1.4.0"
    assert replay.tool_version is None
    assert not replay.third_party_emotes_detectable


def test_offsets_are_floats() -> None:
    assert all(type(message.offset_s) is float for message in _parse(_fixture()).messages)


def test_same_commenter_gets_the_same_hash_and_others_differ() -> None:
    hashes = [message.user_hash for message in _parse(_fixture()).messages]

    assert hashes[0] == hashes[3] == hashes[7]
    assert len(set(hashes)) == 5


def test_a_different_salt_gives_different_hashes() -> None:
    other = parse_chat_json(_dump(_fixture()), video_id=VIDEO_ID, salt=SecretStr("other-salt"))

    assert {m.user_hash for m in other.messages}.isdisjoint(
        {m.user_hash for m in _parse(_fixture()).messages}
    )


def test_counts_malformed_comments_per_reason() -> None:
    replay = _parse(_fixture())

    assert dict(replay.malformed_reasons) == {
        "bad_badges": 1,
        "bad_bits": 1,
        "bad_commenter": 1,
        "bad_fragments": 1,
        "bad_message": 1,
        "bad_offset": 1,
        "not_an_object": 1,
        "wrong_video": 1,
    }
    assert replay.n_malformed == 8


@pytest.mark.parametrize("offset", [-1.0, None, True, "1.5", 10**400])
def test_rejects_invalid_offsets(offset: object) -> None:
    root = _fixture()
    root["comments"] = [copy.deepcopy(root["comments"][0])]
    root["comments"][0]["content_offset_seconds"] = offset

    assert dict(_parse(root).malformed_reasons) == {"bad_offset": 1}


def test_missing_bits_field_means_zero_bits() -> None:
    root = _fixture()
    del root["comments"][2]["message"]["bits_spent"]

    assert _parse(root).messages[2].bits == 0


def test_logs_malformed_counts_by_reason(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.DEBUG, logger="autoclipper"):
        _parse(_fixture())

    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert warnings == [
        f"skipped malformed chat messages video_id={VIDEO_ID} n=8 reasons=bad_badges:1,"
        "bad_bits:1,bad_commenter:1,bad_fragments:1,bad_message:1,bad_offset:1,"
        "not_an_object:1,wrong_video:1"
    ]


def test_raw_identities_never_reach_output_or_logs(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.DEBUG):
        replay = _parse(_fixture())

    _assert_no_raw_identifiers(repr(replay))
    _assert_no_raw_identifiers(caplog.text)


def test_counts_third_party_emotes_when_the_file_embeds_them() -> None:
    root = _fixture()
    emote = {"id": "fake-emote", "imageScale": 2, "data": "", "width": 28, "height": 28}
    root["embeddedData"] = {
        "thirdParty": [emote | {"name": "OMEGALUL"}, emote | {"name": "pepeLaugh"}],
        "firstParty": [],
        "twitchBadges": [],
        "twitchBits": [],
    }

    replay = _parse(root)

    assert replay.third_party_emotes_detectable
    assert [m.n_emotes for m in replay.messages] == [1, 0, 1, 0, 0, 0, 3, 0]
    assert replay.messages[6].emote_ids == ("425618", "425618")


# --- Redaction ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("@user_001 hi", "@user hi"),
        ("hi @User_001!", "hi @user!"),
        ("@USER_001's turn", "@user's turn"),
        ("(@user_001) and [@user_002]", "(@user) and [@user]"),
        ("@user_001,@user_002.", "@user,@user."),
        ("@user_001: gg", "@user: gg"),
        ("@user-001", "@user-001"),  # logins have no "-", so the mention ends there
        ("@テスト六さん hi", "@user hi"),
        ("@@user_001", "@@user"),
        ("someone@example.com", "someone@user.com"),
        ("https://example.tv/@user_001/clip", "https://example.tv/@user/clip"),
        ("@ alone and trailing @", "@ alone and trailing @"),
        ("no mention", "no mention"),
    ],
)
def test_redact_mentions(text: str, expected: str) -> None:
    assert redact_mentions(text) == expected


@pytest.mark.parametrize(
    ("display_name", "body"),
    [
        # Arabic with a combining damma (U+064F), which \\w doesn't match.
        (
            "\u0645\u064f\u062e\u062a\u0628\u0631",
            "\u0645\u064f\u062e\u062a\u0628\u0631 subscribed at Tier 1.",
        ),
        # Precomposed name, decomposed and upper-cased in the text.
        ("Jos\u00e9", "JOSE\u0301 subscribed at Tier 1."),
        # Decomposed name, precomposed in the text.
        ("Jose\u0301", "jos\u00e9 subscribed at Tier 1."),
    ],
)
def test_known_names_with_combining_marks_are_redacted(display_name: str, body: str) -> None:
    root = _fixture()
    root["comments"][0]["commenter"]["display_name"] = display_name
    root["comments"][0]["message"]["body"] = body

    assert _parse(root).messages[0].text == "user subscribed at Tier 1."


@pytest.mark.parametrize("field", ["name", "display_name"])
@pytest.mark.parametrize("value", ["absent", None, 42, "", "  "])
def test_comment_whose_author_names_are_unusable_is_skipped(field: str, value: object) -> None:
    root = _fixture()
    comment = root["comments"][0]
    root["comments"] = [comment]
    comment["message"]["body"] = "User_001 subscribed at Tier 1."
    if value == "absent":
        del comment["commenter"][field]
    else:
        comment["commenter"][field] = value

    replay = _parse(root)

    assert replay.messages == ()
    assert replay.malformed_reasons == {"bad_commenter": 1}


def test_known_names_are_redacted_as_whole_words_only() -> None:
    root = _fixture()
    root["comments"][0]["message"]["body"] = "USER_002 and user_0022 and xuser_002 and User_002!"

    assert _parse(root).messages[0].text == "user and user_0022 and xuser_002 and user!"


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ("x gifted a Tier 1 sub to viewer_042! ", "x gifted a Tier 1 sub to user! "),
        ("the Gift Sub they got from viewer_042!", "the Gift Sub they got from user!"),
        (
            "Gift they got from viewer_042 to the community!",
            "Gift they got from user to the community!",
        ),
        ("We added 1 Gift Subs to viewer_042's gift! ", "We added 1 Gift Subs to user's gift! "),
        ("they got from an anonymous user!", "they got from an anonymous user!"),
        (
            "x gifted 3 months of Tier 1 to viewer_042. They've gifted 9 months in the channel!",
            "x gifted 3 months of Tier 1 to user. They've gifted 9 months in the channel!",
        ),
        ("x gifted 1 month of Tier 2 to viewer_042.", "x gifted 1 month of Tier 2 to user."),
        # A localized recipient name with a combining mark (Arabic damma).
        (
            "x gifted a Tier 1 sub to \u0645\u064f\u062e\u062a\u0628\u0631!",
            "x gifted a Tier 1 sub to user!",
        ),
    ],
)
def test_redacts_viewer_names_in_gift_notices(body: str, expected: str) -> None:
    root = _fixture()
    root["comments"][0]["message"]["body"] = body

    assert _parse(root).messages[0].text == expected


# --- File format -------------------------------------------------------------------------------


def _set_version(root: dict[str, Any], version: object) -> None:
    root["FileInfo"]["Version"] = version


FORMAT_ERRORS: dict[str, Callable[[dict[str, Any]], object]] = {
    "older format": lambda root: _set_version(root, {"Major": 1, "Minor": 3, "Patch": 2}),
    "newer format": lambda root: _set_version(root, {"Major": 2, "Minor": 0, "Patch": 0}),
    "text version": lambda root: _set_version(root, {"Major": "1", "Minor": 4, "Patch": 0}),
    "no FileInfo": lambda root: root.pop("FileInfo"),
    "other video": lambda root: root["video"].update(id="9000000999"),
    "no video": lambda root: root.pop("video"),
    "comments not a list": lambda root: root.update(comments={"user_001": "hi"}),
    "bad embeddedData": lambda root: root.update(embeddedData={"thirdParty": [{"id": "1"}]}),
    "embeddedData thirdParty not list": lambda root: root.update(
        embeddedData={"thirdParty": {"id": "1"}}
    ),
}


@pytest.mark.parametrize("mutate", FORMAT_ERRORS.values(), ids=FORMAT_ERRORS.keys())
def test_unexpected_file_format_raises(mutate: Callable[[dict[str, Any]], object]) -> None:
    root = _fixture()
    mutate(root)

    with pytest.raises(ChatDownloadError) as excinfo:
        _parse(root)

    _assert_clean_error(excinfo.value)


@pytest.mark.parametrize(
    "data",
    [
        (FIXTURES / "chat_wrong_format.json").read_bytes(),
        gzip.compress(_dump(_fixture())),
        b"user_001: hello, not json",
        b'{"FileInfo": {"Version": user_001}}',
        "user_001 テスト六".encode("utf-16"),
        b'["user_001"]',
    ],
    ids=["wrong format file", "gzip", "plain text", "broken json", "utf-16", "json array"],
)
def test_data_that_is_not_a_chat_replay_raises(data: bytes) -> None:
    with pytest.raises(ChatDownloadError) as excinfo:
        parse_chat_json(data, video_id=VIDEO_ID, salt=SALT)

    _assert_clean_error(excinfo.value)


def test_accepts_a_utf8_byte_order_mark() -> None:
    data = b"\xef\xbb\xbf" + _dump(_fixture())

    assert len(parse_chat_json(data, video_id=VIDEO_ID, salt=SALT).messages) == 8


# The parser decodes the comments array one comment at a time (#115); these check that it reads
# a file exactly as decoding it whole with json.loads would.


def _with_third_party_emotes(root: dict[str, Any]) -> dict[str, Any]:
    emote = {"id": "fake-emote", "imageScale": 2, "data": "", "width": 28, "height": 28}
    root["embeddedData"] = {"thirdParty": [emote | {"name": "OMEGALUL"}]}
    return root


def _layouts(root: dict[str, Any]) -> dict[str, bytes]:
    """The same JSON object written in different but equivalent ways."""
    first = {key: root[key] for key in ("embeddedData", "comments")}
    return {
        "compact": json.dumps(root, separators=(",", ":"), ensure_ascii=False).encode(),
        "indented": json.dumps(root, indent=2).encode(),
        "tabs and CRLF": json.dumps(root, indent="\t").replace("\n", "\r\n").encode(),
        "padded": b" \n" + json.dumps(root, separators=(" , ", " : ")).encode() + b"\n\n",
        "comments last": _dump({**{k: v for k, v in root.items() if k not in first}, **root}),
        "comments first": _dump({**first, **root}),
    }


def test_every_layout_of_the_same_json_parses_the_same() -> None:
    root = _with_third_party_emotes(_fixture())
    expected = _parse(root)

    for name, data in _layouts(root).items():
        assert parse_chat_json(data, video_id=VIDEO_ID, salt=SALT) == expected, name
    assert expected.messages
    assert expected.n_malformed > 0
    assert sum(m.n_emotes for m in expected.messages) > sum(
        len(m.emote_ids) for m in expected.messages
    )


def test_a_repeated_comments_key_keeps_the_last_list_like_json_loads() -> None:
    root = _fixture()
    first, last = root["comments"][:2], root["comments"][2:5]
    body = _dump({**root, "comments": last})[1:]
    data = b'{"comments": ' + _dump(first) + b", " + body

    replay = parse_chat_json(data, video_id=VIDEO_ID, salt=SALT)

    assert replay == _parse({**root, "comments": last})


def test_empty_comments_list() -> None:
    replay = _parse({**_fixture(), "comments": []})

    assert replay.messages == ()
    assert replay.n_malformed == 0


def _broken(text: str, old: str, new: str) -> str:
    assert old in text
    return text.replace(old, new, 1)


BROKEN_JSON: dict[str, Callable[[str], str]] = {
    "empty": lambda text: "",
    "whitespace only": lambda text: " \n ",
    "truncated in comments": lambda text: text[: text.index('"comments"') + 400],
    "truncated after a comment": lambda text: text[: text.index("}, {", text.index('"comments"'))],
    "missing comma in comments": lambda text: _broken(text, "}, {", "} {"),
    "trailing comma in comments": lambda text: _broken(text, "}], ", "},], "),
    "missing comma after comments": lambda text: _broken(text, "}], ", "}] "),
    "missing colon": lambda text: _broken(text, '"comments": ', '"comments" '),
    "unquoted key": lambda text: _broken(text, '"comments": ', "comments: "),
    "trailing comma in object": lambda text: text[:-1] + ", }",
    "extra data": lambda text: text + ' {"a": 1}',
    "two objects": lambda text: text + text,
    "not closed": lambda text: text[:-1],
}


@pytest.mark.parametrize("breaks", BROKEN_JSON.values(), ids=BROKEN_JSON.keys())
def test_broken_json_is_reported_where_json_loads_reports_it(breaks: Callable[[str], str]) -> None:
    text = breaks(_dump(_fixture()).decode())
    with pytest.raises(json.JSONDecodeError) as expected:
        json.loads(text)

    with pytest.raises(ChatDownloadError) as excinfo:
        parse_chat_json(text.encode(), video_id=VIDEO_ID, salt=SALT)

    position = f"line {expected.value.lineno}, column {expected.value.colno}"
    assert str(excinfo.value) == f"the chat file is not valid JSON ({position})"
    _assert_clean_error(excinfo.value)


@pytest.mark.parametrize("data", [b"null", b'"user_001"', b"[]", b"  42 "])
def test_json_that_is_not_an_object_raises(data: bytes) -> None:
    with pytest.raises(ChatDownloadError, match="not a JSON object") as excinfo:
        parse_chat_json(data, video_id=VIDEO_ID, salt=SALT)

    _assert_clean_error(excinfo.value)


FULL_WIDTH_123 = "".join(chr(0xFF11 + i) for i in range(3))  # "123" in full-width digits


@pytest.mark.parametrize("video_id", ["", "abc", "user_001", "-o", "123 ", FULL_WIDTH_123])
def test_rejects_invalid_video_ids_without_echoing_them(video_id: str) -> None:
    with pytest.raises(ValueError, match="digits only") as excinfo:
        parse_chat_json(_dump(_fixture()), video_id=video_id, salt=SALT)

    assert "user_001" not in str(excinfo.value)


@pytest.mark.parametrize("salt", ["", "   "])
def test_rejects_a_blank_salt(salt: str) -> None:
    with pytest.raises(ValueError, match="AUTOCLIPPER_CHAT_HASH_SALT"):
        parse_chat_json(_dump(_fixture()), video_id=VIDEO_ID, salt=SecretStr(salt))


# --- TwitchDownloaderCLI wrapper ---------------------------------------------------------------


class FakeRunner:
    """Records commands and plays TwitchDownloaderCLI: writes ``payload`` to the --output path."""

    def __init__(
        self, *, payload: bytes | None, returncode: int = 0, stdout: str = BANNER, stderr: str = ""
    ) -> None:
        self.payload = payload
        self.result = CommandResult(returncode, stdout, stderr)
        self.commands: list[list[str]] = []
        self.last_timeout_s: float | None = None

    def __call__(
        self,
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        self.commands.append(list(args))
        self.last_timeout_s = timeout_s
        if self.payload is not None:
            Path(args[args.index("--output") + 1]).write_bytes(self.payload)
        return self.result


@pytest.fixture
def fake_binary(tmp_path: Path) -> Path:
    name = "TwitchDownloaderCLI.exe" if sys.platform == "win32" else "TwitchDownloaderCLI"
    binary = tmp_path / "bin" / name
    binary.parent.mkdir()
    binary.write_bytes(b"")
    binary.chmod(0o755)
    return binary


@pytest.fixture
def raw_path(tmp_path: Path) -> Path:
    return tmp_path / "data" / "raw" / "chat" / f"{VIDEO_ID}.json"


def test_builds_the_chatdownload_command(fake_binary: Path, raw_path: Path) -> None:
    # --threads 1: the tool's default 4 parallel chunks silently lose most of the chat (#240).
    command = build_chatdownload_command(fake_binary, VIDEO_ID, raw_path)

    assert command == [
        str(fake_binary),
        "chatdownload",
        "--id",
        VIDEO_ID,
        "--output",
        str(raw_path),
        "--threads",
        "1",
        "--collision",
        "Overwrite",
    ]


def test_embed_images_adds_the_flag(fake_binary: Path, raw_path: Path) -> None:
    command = build_chatdownload_command(fake_binary, VIDEO_ID, raw_path, embed_images=True)

    assert command[-1] == "--embed-images"


def test_output_must_be_a_json_file(fake_binary: Path, tmp_path: Path) -> None:
    with pytest.raises(ValueError, match=r"\.json"):
        build_chatdownload_command(fake_binary, VIDEO_ID, tmp_path / "chat.txt")


def test_download_chat_stops_before_running_the_tool_without_room(
    fake_binary: Path, raw_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def disk_usage(_path: object) -> SimpleNamespace:
        free = 10 * 1024 * 1024
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    runner = FakeRunner(payload=_dump(_fixture()))

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        download_chat(
            VIDEO_ID,
            raw_path,
            salt=SALT,
            binary=fake_binary,
            runner=runner,
            duration_s=3600.0,
        )

    assert caught.value.message == (
        "Not enough disk space to download the chat replay. It needs about 0.3 GB and "
        "0.0 GB is free. Free some space and try again."
    )
    assert runner.commands == []
    assert not raw_path.parent.exists()


def test_download_chat_runs_with_room_for_its_length(
    fake_binary: Path, raw_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def disk_usage(_path: object) -> SimpleNamespace:
        free = 10 * 1024**3
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    runner = FakeRunner(payload=_dump(_fixture()))

    replay = download_chat(
        VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner, duration_s=3600.0
    )

    assert len(replay.messages) == 8
    assert len(runner.commands) == 1


def test_download_runs_the_tool_parses_and_deletes_the_raw_file(
    fake_binary: Path, raw_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    runner = FakeRunner(payload=_dump(_fixture()), stderr="user_001 User_002 テスト六\n")

    with caplog.at_level(logging.DEBUG):
        replay = download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner)

    assert runner.commands == [build_chatdownload_command(fake_binary, VIDEO_ID, raw_path)]
    assert replay.tool_version == PINNED_TOOL_VERSION
    assert len(replay.messages) == 8
    assert replay.n_malformed == 8
    assert not raw_path.exists()
    _assert_no_raw_identifiers(repr(replay))
    _assert_no_raw_identifiers(caplog.text)


def test_download_keeps_the_raw_file_on_request(fake_binary: Path, raw_path: Path) -> None:
    runner = FakeRunner(payload=_dump(_fixture()))

    download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner, keep_raw=True)

    assert raw_path.is_file()


def test_download_records_and_warns_about_an_untested_tool_version(
    fake_binary: Path, raw_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    # Debug builds keep the "+<git hash>" suffix in the banner.
    runner = FakeRunner(payload=_dump(_fixture()), stdout="TwitchDownloaderCLI 1.57.0+abc123 (c)\n")

    replay = download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner)

    assert replay.tool_version == "1.57.0"
    assert "tool_version=1.57.0 pinned_version=1.56.6" in caplog.text


@pytest.mark.parametrize(
    ("runner", "match"),
    [
        (
            FakeRunner(payload=None, returncode=1, stdout=BANNER + "user_001\n", stderr="user_001"),
            "exit code 1",
        ),
        (FakeRunner(payload=b"{}", stdout="user_001 progress 100%\n"), "version banner"),
        (FakeRunner(payload=None), "wrote no file"),
    ],
    ids=["tool fails", "no version banner", "no output file"],
)
def test_download_failures_raise_without_tool_output(
    fake_binary: Path, raw_path: Path, runner: FakeRunner, match: str
) -> None:
    with pytest.raises(ChatDownloadError, match=match) as excinfo:
        download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner)

    _assert_clean_error(excinfo.value)


class CrashThenWork(FakeRunner):
    """The final QA's tool: crashes (unhandled .NET exception) `crashes` times, then works."""

    def __init__(self, *, crashes: int) -> None:
        super().__init__(payload=_dump(_fixture()))
        self.crashes = crashes

    def __call__(
        self,
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        if self.crashes > 0:
            self.crashes -= 1
            self.commands.append(list(args))
            # A partial file from the crashed run must not survive into the next try.
            Path(args[args.index("--output") + 1]).write_bytes(b'{"partial":')
            return CommandResult(-532462766, BANNER, "Unhandled exception. user_001")
        return super().__call__(args, timeout_s=timeout_s)


def test_a_crashed_download_is_tried_again(
    fake_binary: Path,
    raw_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    waits: list[float] = []
    monkeypatch.setattr(
        "autoclipper.ingest.chat._wait", lambda seconds, stop: bool(waits.append(seconds))
    )
    runner = CrashThenWork(crashes=2)

    with caplog.at_level(logging.WARNING, logger="autoclipper.ingest.chat"):
        replay = download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner)

    assert len(runner.commands) == 3
    assert waits == [2.0, 5.0]
    assert replay.messages
    assert "chat download try 1 failed" in caplog.text
    assert "user_001" not in caplog.text  # the tool's output is never logged


def test_a_download_that_keeps_crashing_fails_after_three_tries(
    fake_binary: Path, raw_path: Path
) -> None:
    runner = CrashThenWork(crashes=10)

    with pytest.raises(ChatDownloadError, match=r"\(try 3\)") as excinfo:
        download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner)

    assert len(runner.commands) == 3
    assert not raw_path.exists()  # a crashed run's partial file (with usernames) is gone
    _assert_clean_error(excinfo.value)


def test_a_timed_out_download_is_not_tried_again(fake_binary: Path, raw_path: Path) -> None:
    calls: list[float | None] = []

    def runner(
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        calls.append(timeout_s)
        raise subprocess.TimeoutExpired(list(args), timeout_s or 0.0)

    with pytest.raises(ChatDownloadError, match="timed out"):
        download_chat(
            VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner, timeout_s=5.0
        )

    assert calls == [5.0]


def test_download_keeps_the_raw_file_when_parsing_fails(fake_binary: Path, raw_path: Path) -> None:
    runner = FakeRunner(payload=(FIXTURES / "chat_wrong_format.json").read_bytes())

    with pytest.raises(ChatDownloadError) as excinfo:
        download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner)

    assert raw_path.is_file()
    assert str(raw_path) in excinfo.value.__notes__[0]
    _assert_clean_error(excinfo.value)


def test_an_old_raw_file_never_passes_for_a_new_download(fake_binary: Path, raw_path: Path) -> None:
    raw_path.parent.mkdir(parents=True)
    raw_path.write_bytes(_dump(_fixture()))

    with pytest.raises(ChatDownloadError, match="wrote no file"):
        download_chat(
            VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=FakeRunner(payload=None)
        )

    assert not raw_path.exists()


def test_a_scanner_reading_the_raw_file_costs_no_chat(
    fake_binary: Path,
    raw_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """An antivirus scanner opens the new raw file: reading it waits a moment, and a file that
    can't be deleted yet is logged, not a failed chat download."""
    monkeypatch.setattr(fsutil, "_RETRIES_LOCKS", True)  # the Windows behaviour, everywhere
    monkeypatch.setattr(fsutil.time, "sleep", lambda _s: None)
    locked = PermissionError(13, "The process cannot access the file")
    real_read, real_unlink = Path.read_bytes, Path.unlink
    refused: list[Path] = []

    def read_refused_once(self: Path) -> bytes:
        if self == raw_path and not refused:
            refused.append(self)
            raise locked
        return real_read(self)

    def unlink_refused(self: Path, missing_ok: bool = False) -> None:
        if self == raw_path and self.exists():
            raise locked
        real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "read_bytes", read_refused_once)
    monkeypatch.setattr(Path, "unlink", unlink_refused)

    replay = download_chat(
        VIDEO_ID,
        raw_path,
        salt=SALT,
        binary=fake_binary,
        runner=FakeRunner(payload=_dump(_fixture())),
    )

    assert replay.messages
    assert refused
    assert any("raw chat file not deleted" in message for message in caplog.messages)


def test_download_reports_a_tool_that_cannot_start(fake_binary: Path, raw_path: Path) -> None:
    def runner(
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        raise PermissionError(13, "Permission denied")

    with pytest.raises(ChatDownloadError, match="could not start"):
        download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner)


def _pid_is_running(pid: int) -> bool:
    """Whether a process with this pid exists, without signaling or killing it."""
    if sys.platform == "win32":
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            return bool(kernel32.GetExitCodeProcess(handle, ctypes.byref(code))) and (
                code.value == 259  # STILL_ACTIVE
            )
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True  # PermissionError: it exists, run by someone else


def test_run_command_ends_a_stalled_child(tmp_path: Path) -> None:
    """A run over its `timeout_s` is killed and waited for (#89): the bound, not the child,
    decides when the call returns."""
    pid_file = tmp_path / "child.pid"
    script = (
        "import os, sys, time, pathlib\n"
        "pathlib.Path(sys.argv[1]).write_text(str(os.getpid()))\n"
        "time.sleep(60)\n"
    )
    started = time.monotonic()

    with pytest.raises(subprocess.TimeoutExpired):
        # Long enough for the child to start and write its number on a busy PC.
        run_command([sys.executable, "-c", script, str(pid_file)], timeout_s=5.0)

    assert time.monotonic() - started < 30.0  # it did not wait out the child's 60 s
    assert not _pid_is_running(int(pid_file.read_text()))  # killed and reaped by then


def test_a_timed_out_download_fails_with_a_clear_message_and_no_raw_file(
    fake_binary: Path, raw_path: Path
) -> None:
    """A stalled tool is reported as a timeout, and the partial raw file it wrote (which holds
    usernames) is deleted (#89)."""

    class Stalled(FakeRunner):
        def __call__(
            self,
            args: Sequence[str],
            *,
            timeout_s: float | None = None,
            on_progress: Callable[[float], None] | None = None,
        ) -> CommandResult:
            super().__call__(args)  # a partial download's leftovers are on disk now
            raise subprocess.TimeoutExpired(list(args), 2.0)

    with pytest.raises(ChatDownloadError, match="timed out after 2 s and was killed") as excinfo:
        download_chat(
            VIDEO_ID,
            raw_path,
            salt=SALT,
            binary=fake_binary,
            runner=Stalled(payload=b"{}"),
            timeout_s=2.0,
        )

    assert f"video_id={VIDEO_ID}" in str(excinfo.value)
    assert not raw_path.exists()
    _assert_clean_error(excinfo.value)


def test_the_bound_scales_with_the_vods_length() -> None:
    """The chatdownload bound is generous, grows with the VOD and falls back when unknown."""
    assert chat_download_timeout_s(None) == CHAT_TIMEOUT_UNKNOWN_VOD_S
    assert chat_download_timeout_s(3600.0) == pytest.approx(1800.0)  # 15 min + 15 min/hour
    assert chat_download_timeout_s(7200.0) == pytest.approx(2700.0)
    # A 12-hour subathon at ~100k messages/hour needs ~78 min at 256 msg/s (#240).
    assert chat_download_timeout_s(12 * 3600.0) == pytest.approx(11700.0)
    assert chat_download_timeout_s(12 * 3600.0) > 12 * 100_000 / 256 * 2


def test_a_download_without_an_explicit_bound_still_gets_one(
    fake_binary: Path, raw_path: Path
) -> None:
    """A direct `download_chat` caller that passes no timeout still runs bounded (#89): the
    default is the four-hour cap, and an explicit timeout is forwarded unchanged."""
    runner = FakeRunner(payload=_dump(_fixture()))

    download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner)
    assert runner.last_timeout_s == CHAT_TIMEOUT_UNKNOWN_VOD_S

    download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner, timeout_s=2.5)
    assert runner.last_timeout_s == 2.5


@pytest.mark.parametrize(
    ("video_id", "salt", "raw_name", "match"),
    [
        ("abc", SALT, "chat.json", "digits only"),
        (VIDEO_ID, SecretStr(" "), "chat.json", "AUTOCLIPPER_CHAT_HASH_SALT"),
        (VIDEO_ID, SALT, "chat.txt", r"\.json"),
    ],
)
def test_download_checks_its_arguments_before_anything_else(
    tmp_path: Path, video_id: str, salt: SecretStr, raw_name: str, match: str
) -> None:
    # The binary doesn't exist either: argument errors are reported first.
    runner = FakeRunner(payload=_dump(_fixture()))
    missing = tmp_path / "missing"

    with pytest.raises(ValueError, match=match):
        download_chat(video_id, tmp_path / raw_name, salt=salt, binary=missing, runner=runner)

    assert runner.commands == []


def test_missing_tool_explains_how_to_install_it(tmp_path: Path, raw_path: Path) -> None:
    runner = FakeRunner(payload=_dump(_fixture()))

    with pytest.raises(ChatDownloadError) as excinfo:
        download_chat(VIDEO_ID, raw_path, salt=SALT, binary=tmp_path / "missing", runner=runner)

    message = str(excinfo.value)
    assert "docs/development/setup.md" in message
    assert "https://github.com/lay295/TwitchDownloader/releases" in message
    assert PINNED_TOOL_VERSION in message
    assert runner.commands == []


def test_finds_the_tool_on_path(fake_binary: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATH", str(fake_binary.parent))

    assert find_twitchdownloader() == fake_binary


def test_missing_tool_on_path_raises(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATH", str(tmp_path))

    with pytest.raises(ChatDownloadError, match="not found on PATH"):
        find_twitchdownloader()


def test_run_command_captures_exit_code_and_output() -> None:
    script = "import sys; print('out'); print('err', file=sys.stderr); sys.exit(3)"

    result = run_command([sys.executable, "-c", script])

    assert result == CommandResult(3, "out\n", "err\n")


def test_a_server_stopping_during_the_wait_starts_no_further_try(
    fake_binary: Path, raw_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The wait between tries ends when the caller's stop is set (the server's `close()`), and
    no further tool run starts: none is left running after the server stopped."""
    from autoclipper.ingest import chat as chat_module

    monkeypatch.setattr(chat_module, "_wait", chat_module.wait_or_stop)  # really wait
    runner = CrashThenWork(crashes=10)
    stop = threading.Event()
    timer = threading.Timer(0.2, stop.set)
    timer.start()
    started = time.monotonic()
    try:
        with pytest.raises(ChatDownloadError, match="try 1"):
            download_chat(
                VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner, stop=stop
            )
    finally:
        timer.cancel()

    assert len(runner.commands) == 1
    assert time.monotonic() - started < 1.5  # not the 2 s wait, let alone another try


class SlowCrash(CrashThenWork):
    """Crashes after running for `took_s` seconds of the module's (fake) clock."""

    def __init__(self, clock: list[float], took_s: float) -> None:
        super().__init__(crashes=10)
        self.clock = clock
        self.took_s = took_s

    def __call__(
        self,
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        self.clock[0] += self.took_s
        return super().__call__(args, timeout_s=timeout_s)


@pytest.mark.parametrize(("took_s", "tries"), [(5.0, 3), (59.0, 3), (61.0, 1), (900.0, 1)])
def test_only_a_quick_failure_is_tried_again(
    fake_binary: Path,
    raw_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    took_s: float,
    tries: int,
) -> None:
    """A crash at the tool's first step costs seconds to try again; one late in a long download
    would cost the whole stage again, so it fails at once (`RETRY_WITHIN_S`)."""
    from autoclipper.ingest import chat as chat_module

    clock = [1000.0]
    monkeypatch.setattr(chat_module, "_monotonic", lambda: clock[0])
    runner = SlowCrash(clock, took_s)

    with pytest.raises(ChatDownloadError, match=f"try {tries}"):
        download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=runner)

    assert len(runner.commands) == tries


# --- Progress while the tool runs (#333) ---------------------------------------------------------

# The tool's piped output as TwitchDownloaderCLI 1.56.6 writes it: the banner, then status lines
# it rewrites in place with "\r", one update split across writes, a lower percentage, the same
# one padded with spaces, an impossible one, then the later steps and a byte that isn't UTF-8.
_STATUS_TOOL = r"""
import pathlib, sys, time
out = sys.stdout.buffer
def write(data):
    out.write(data)
    out.flush()
    time.sleep(0.02)
write(b"TwitchDownloaderCLI 1.56.6 Copyright (c) lay295 and contributors\n\n")
write(b"[STATUS] - Downloading 0%")
write(b"\r[STATUS] - Downloading 5%")
# Only go on once the 5 % has been reported: the report comes while the tool runs, and before
# the "\r" of the next update.
seen = pathlib.Path(sys.argv[1])
deadline = time.monotonic() + 10
while not seen.exists():
    if time.monotonic() > deadline:
        sys.exit(3)
    time.sleep(0.01)
write(b"\r[STATUS] - Downloadi")
write(b"ng 4")
write(b"2%")
write(b"\r[STATUS] - Downloading 30%")
write(b"\r[STATUS] - Downloading 42%   ")
write(b"\r[STATUS] - Downloading 150%")
write(b"\n[STATUS] - Backfilling Commenter Info 50%")
write(b"\r[STATUS] - Backfilling Commenter Info 100%\n")
write(b"[INFO] - \xff\xfe\n")
write(b"[STATUS] - Writing Output File\n")
sys.stderr.write("something on stderr\n")
"""


def test_run_command_reports_the_download_percentage_while_the_tool_runs(tmp_path: Path) -> None:
    """Only ``Downloading N%`` counts, as N/100, clamped, once each and never lower."""
    seen = tmp_path / "seen"
    fractions: list[float] = []

    def on_progress(fraction: float) -> None:
        fractions.append(fraction)
        if fraction >= 0.05:
            seen.touch()

    result = run_command(
        [sys.executable, "-c", _STATUS_TOOL, str(seen)], timeout_s=30.0, on_progress=on_progress
    )

    assert result.returncode == 0
    assert fractions == [0.0, 0.05, 0.42, 1.0]
    assert result.stdout.startswith(BANNER)  # the banner is still there for the version
    assert "�" in result.stdout  # undecodable bytes are replaced, not an error
    assert result.stderr.strip() == "something on stderr"


def test_run_command_without_status_lines_reports_nothing(tmp_path: Path) -> None:
    """Another version or format: the run completes as before and no percentage is reported."""
    script = "import sys; print('TwitchDownloaderCLI 1.99.0'); print('Downloading things...')"
    fractions: list[float] = []

    result = run_command([sys.executable, "-c", script], on_progress=fractions.append)

    assert result.returncode == 0
    assert "TwitchDownloaderCLI 1.99.0" in result.stdout
    assert fractions == []


def test_a_failing_progress_callback_stops_the_reports_not_the_download(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    script = (
        "import sys\n"
        "for n in (1, 2, 3):\n"
        "    sys.stdout.write(f'\\r[STATUS] - Downloading {n}%')\n"
        "    sys.stdout.flush()\n"
    )
    calls: list[float] = []

    def on_progress(fraction: float) -> None:
        calls.append(fraction)
        raise RuntimeError("the job is gone")

    with caplog.at_level(logging.WARNING, logger="autoclipper.ingest.chat"):
        result = run_command([sys.executable, "-c", script], on_progress=on_progress)

    assert result.returncode == 0
    assert calls == [0.01]
    assert [r.getMessage() for r in caplog.records] == [
        "chat download progress report failed; no further reports"
    ]


def test_run_command_with_progress_ends_a_stalled_child(tmp_path: Path) -> None:
    """The timeout still kills the tool when its output is read as it runs (#89, #333)."""
    pid_file = tmp_path / "child.pid"
    script = (
        "import os, sys, time, pathlib\n"
        "pathlib.Path(sys.argv[1]).write_text(str(os.getpid()))\n"
        "sys.stdout.write('[STATUS] - Downloading 3%')\n"
        "sys.stdout.flush()\n"
        "time.sleep(60)\n"
    )
    fractions: list[float] = []
    started = time.monotonic()

    with pytest.raises(subprocess.TimeoutExpired):
        run_command(
            [sys.executable, "-c", script, str(pid_file)],
            timeout_s=5.0,
            on_progress=fractions.append,
        )

    assert time.monotonic() - started < 30.0
    assert not _pid_is_running(int(pid_file.read_text()))
    assert fractions == [0.03]


def test_a_pipe_left_open_cannot_hang_the_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A process the tool started keeps its stdout open after it exits: the readers get
    `READER_JOIN_TIMEOUT_S`, then the run returns anyway."""
    from autoclipper.ingest import chat as chat_module

    monkeypatch.setattr(chat_module, "READER_JOIN_TIMEOUT_S", 0.5)
    pid_file = tmp_path / "grandchild.pid"
    script = (
        "import subprocess, sys, pathlib\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'],"
        " stdout=sys.stdout, stderr=sys.stderr)\n"
        "pathlib.Path(sys.argv[1]).write_text(str(child.pid))\n"
        "print('TwitchDownloaderCLI 1.56.6', flush=True)\n"
    )
    started = time.monotonic()
    try:
        result = run_command(
            [sys.executable, "-c", script, str(pid_file)],
            timeout_s=30.0,
            on_progress=lambda fraction: None,
        )
    finally:
        if pid_file.exists():
            with contextlib.suppress(OSError):
                os.kill(int(pid_file.read_text()), signal.SIGTERM)

    assert time.monotonic() - started < 10.0
    assert result.returncode == 0
    assert "TwitchDownloaderCLI 1.56.6" in result.stdout


def _python_tool(script: str, *extra: str) -> Callable[..., CommandResult]:
    """A runner that runs `script` with Python in place of the tool, with the tool's arguments
    after `extra`, through the real `run_command`."""

    def runner(
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        command = [sys.executable, "-c", script, *extra, *args[1:]]
        return run_command(command, timeout_s=timeout_s, on_progress=on_progress)

    return runner


def test_download_chat_reports_progress_and_parses_as_before(
    fake_binary: Path, raw_path: Path, tmp_path: Path
) -> None:
    payload = tmp_path / "payload.json"
    payload.write_bytes(_dump(_fixture()))
    script = (
        "import shutil, sys\n"
        "out = sys.argv[sys.argv.index('--output') + 1]\n"
        "sys.stdout.write('TwitchDownloaderCLI 1.56.6 Copyright\\n\\n')\n"
        "for n in (0, 50, 100):\n"
        "    sys.stdout.write(f'\\r[STATUS] - Downloading {n}%')\n"
        "    sys.stdout.flush()\n"
        "shutil.copyfile(sys.argv[1], out)\n"
        "sys.stdout.write('\\n[STATUS] - Writing Output File\\n')\n"
    )
    fractions: list[float] = []

    replay = download_chat(
        VIDEO_ID,
        raw_path,
        salt=SALT,
        binary=fake_binary,
        runner=_python_tool(script, str(payload)),
        on_progress=fractions.append,
    )

    assert fractions == [0.0, 0.5, 1.0]
    assert replay.tool_version == PINNED_TOOL_VERSION
    assert replay.messages
    assert not raw_path.exists()


def test_a_timed_out_download_with_progress_deletes_its_partial_file(
    fake_binary: Path, raw_path: Path
) -> None:
    """Timeout, kill and the partial-file cleanup are unchanged when progress is read."""
    script = (
        "import pathlib, sys, time\n"
        "out = pathlib.Path(sys.argv[sys.argv.index('--output') + 1])\n"
        "out.write_text('{\"partial\": ')\n"
        "sys.stdout.write('TwitchDownloaderCLI 1.56.6\\n[STATUS] - Downloading 7%')\n"
        "sys.stdout.flush()\n"
        "time.sleep(60)\n"
    )
    fractions: list[float] = []

    with pytest.raises(ChatDownloadError, match="timed out after 5 s and was killed"):
        download_chat(
            VIDEO_ID,
            raw_path,
            salt=SALT,
            binary=fake_binary,
            runner=_python_tool(script),
            timeout_s=5.0,
            on_progress=fractions.append,
        )

    assert fractions == [0.07]
    assert not raw_path.exists()


def test_download_chat_without_progress_runs_the_tool_as_before(
    fake_binary: Path, raw_path: Path
) -> None:
    """None, the kill switch's value, reaches the runner: `run_command` then uses
    ``subprocess.run`` as before #333."""
    runner = FakeRunner(payload=_dump(_fixture()))
    seen: list[object] = []
    original = runner.__call__

    def recording(
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        seen.append(on_progress)
        return original(args, timeout_s=timeout_s)

    download_chat(VIDEO_ID, raw_path, salt=SALT, binary=fake_binary, runner=recording)

    assert seen == [None]


# --- Coverage edge cases -------------------------------------------------------------------------


def test_progress_drops_an_unterminated_segment_that_gets_too_long() -> None:
    fractions: list[float] = []
    progress = chat_module._DownloadProgress(fractions.append)  # pyright: ignore[reportPrivateUsage]

    progress.feed("[STATUS] - Downloading 10%" + "x" * 5000)
    assert fractions == []
    progress.feed("\r[STATUS] - Downloading 20%")
    assert fractions == [0.2]


def test_stdout_readers_keep_what_they_read_when_the_pipe_breaks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def reads_then_breaks(*chunks: bytes) -> Callable[..., bytes]:
        pending = list(chunks)

        def broken_read(_fd: int, _size: int) -> bytes:
            if not pending:
                raise OSError("pipe broke")
            return pending.pop(0)

        return broken_read

    class FakeStream(io.BytesIO):
        def fileno(self) -> int:
            return 0

    monkeypatch.setattr(chat_module.os, "read", reads_then_breaks(b"TwitchDownloaderCLI 1.56.6"))
    parts: list[str] = []
    fractions: list[float] = []
    progress = chat_module._DownloadProgress(fractions.append)  # pyright: ignore[reportPrivateUsage]

    chat_module._read_stdout(FakeStream(), parts, progress)  # pyright: ignore[reportPrivateUsage]

    assert "".join(parts) == "TwitchDownloaderCLI 1.56.6"
    assert fractions == []

    monkeypatch.setattr(chat_module.os, "read", reads_then_breaks(b"partial"))
    chunks: list[bytes] = []
    chat_module._drain(FakeStream(), chunks)  # pyright: ignore[reportPrivateUsage]

    assert chunks == [b"partial"]


def test_wait_or_stop_without_a_stop_event_sleeps(monkeypatch: pytest.MonkeyPatch) -> None:
    slept: list[float] = []
    monkeypatch.setattr(chat_module.time, "sleep", slept.append)

    assert chat_module.wait_or_stop(1.5, None) is False

    assert slept == [1.5]


def test_find_twitchdownloader_reports_a_bad_configured_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from autoclipper.tools import discovery

    def raise_configured(tool: str, **_kwargs: object) -> object:
        assert tool == "twitch_downloader"
        raise discovery.ConfiguredToolError(
            "twitch_downloader",
            "AUTOCLIPPER_TWITCH_DOWNLOADER_PATH",
            Path("configured-path"),
            reason="is not executable",
        )

    monkeypatch.setattr(discovery, "resolve_tool", raise_configured)

    with pytest.raises(ChatDownloadError) as caught:
        find_twitchdownloader()

    assert "AUTOCLIPPER_TWITCH_DOWNLOADER_PATH" in str(caught.value)
    assert "is not executable" in str(caught.value)
    assert caught.value.__cause__ is None


def test_an_empty_json_object_is_not_a_chat_replay() -> None:
    with pytest.raises(ChatDownloadError, match=r"FileInfo\.Version"):
        parse_chat_json(b"{}", video_id=VIDEO_ID, salt=SALT)


def test_missing_comma_between_comments_is_reported_as_broken_json() -> None:
    root = _fixture()
    root["comments"] = [{"content_id": VIDEO_ID}, {"content_id": VIDEO_ID}]
    text = _dump(root).decode()
    start = text.index('"comments"')
    assert "}, {" in text[start:]
    broken = text[:start] + text[start:].replace("}, {", "} {", 1)

    with pytest.raises(ChatDownloadError, match="not valid JSON"):
        parse_chat_json(broken.encode(), video_id=VIDEO_ID, salt=SALT)


@pytest.mark.parametrize(
    ("field", "value", "reason"),
    [
        ("fragments", "not a list", "bad_fragments"),
        ("fragments", [{"text": "ok", "emoticon": None}, "oops"], "bad_fragments"),
        ("fragments", [{"text": 7, "emoticon": None}], "bad_fragments"),
        ("user_badges", "subscriber", "bad_badges"),
    ],
    ids=[
        "fragments-not-list",
        "fragment-not-object",
        "fragment-text-not-string",
        "badges-not-list",
    ],
)
def test_more_malformed_message_shapes_are_counted(field: str, value: object, reason: str) -> None:
    root = _fixture()
    root["comments"] = [copy.deepcopy(root["comments"][0])]
    root["comments"][0]["message"][field] = value

    replay = _parse(root)

    assert replay.messages == ()
    assert dict(replay.malformed_reasons) == {reason: 1}
