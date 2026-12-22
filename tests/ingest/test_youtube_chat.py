"""Tests for YouTube live chat replay parsing and fetching (#376 follow-up).

The fixture is hand-written JSON lines with synthetic handles and text only; no network.
"""

import copy
import dataclasses
import json
import logging
from pathlib import Path

import polars as pl
import pytest
from pydantic import SecretStr

from autoclipper.features.chat import Lexicon, compute_chat_features, load_lexicon
from autoclipper.ingest.chat import ChatMessage, ChatReplay
from autoclipper.ingest.youtube_chat import (
    LIVE_CHAT_FORMAT_VERSION,
    ChatDownloadError,
    download_youtube_live_chat,
    fetch_youtube_live_chat,
    parse_youtube_live_chat,
    probe_youtube_live_chat,
    youtube_live_chat_raw_path,
    youtube_live_chat_ytdlp_options,
)
from autoclipper.labels.windows import make_windows
from autoclipper.privacy import pseudonymize

FIXTURE = Path(__file__).parent / "fixtures" / "youtube_live_chat.jsonl"
VIDEO_ID = "yt-AbCdEfGhIjK"
SALT = SecretStr("fake-salt-5b1e")
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"

RAW_IDENTIFIERS = (
    "UCfake000000000000000001",
    "UCfake000000000000000002",
    "UCfake000000000000000003",
    "UCfake000000000000000004",
    "Viewer_One",
    "ChatterTwo",
    "Viewer_Two",
    "NewMember",
)


def fixture_bytes() -> bytes:
    return FIXTURE.read_bytes()


def _message_line(
    item_id: str,
    text: str,
    *,
    offset_ms: str = "1000",
    channel_id: str = "UCfake000000000000000001",
    author: str = "@Viewer_One",
) -> bytes:
    item = {
        "replayChatItemAction": {
            "actions": [
                {
                    "addChatItemAction": {
                        "item": {
                            "liveChatTextMessageRenderer": {
                                "id": item_id,
                                "authorExternalChannelId": channel_id,
                                "authorName": {"simpleText": author},
                                "message": {"runs": [{"text": text}]},
                            }
                        }
                    }
                }
            ],
            "videoOffsetTimeMsec": offset_ms,
        }
    }
    return json.dumps(item).encode("utf-8")


def _action_line(action: dict[str, object], *, offset_ms: str = "2000") -> bytes:
    return json.dumps(
        {
            "replayChatItemAction": {
                "actions": [action],
                "videoOffsetTimeMsec": offset_ms,
            }
        }
    ).encode("utf-8")


def _parse(data: bytes | None = None) -> ChatReplay:
    return parse_youtube_live_chat(
        fixture_bytes() if data is None else data, video_id=VIDEO_ID, salt=SALT
    )


def _hash(channel_id: str) -> str:
    return pseudonymize(channel_id, SALT)


def _assert_no_raw_identifiers(text: str) -> None:
    leaked = [raw for raw in RAW_IDENTIFIERS if raw.casefold() in text.casefold()]
    assert not leaked


def test_parses_live_chat_items_into_chat_messages_rows() -> None:
    replay = _parse()

    def row(offset_s: float, channel_id: str, text: str, **fields: object) -> ChatMessage:
        base = ChatMessage(
            video_id=VIDEO_ID,
            offset_s=offset_s,
            user_hash=_hash(channel_id),
            text=text,
            emote_ids=(),
            n_emotes=0,
            is_subscriber=False,
            is_moderator=False,
            bits=0,
            source="replay",
        )
        return dataclasses.replace(base, **fields)

    assert replay.messages == (
        row(
            1.5,
            "UCfake000000000000000001",
            "hello chat :party-parrot: Kappa",
            emote_ids=("UCfakeemoji/custom1",),
            n_emotes=1,
            is_subscriber=True,
        ),
        row(
            3.25,
            "UCfake000000000000000002",
            "@user welcome! user, look😂",
            is_subscriber=False,
            is_moderator=True,
        ),
        row(
            5.0,
            "UCfake000000000000000003",
            "user here @user",
            is_subscriber=None,
            is_moderator=None,
        ),
        row(
            7.0,
            "UCfake000000000000000001",
            "Great play!",
            is_subscriber=True,
        ),
        row(
            8.5,
            "UCfake000000000000000004",
            "Welcome to the channel! Membership",
            is_subscriber=True,
        ),
    )
    assert replay.video_id == VIDEO_ID
    assert replay.format_version == LIVE_CHAT_FORMAT_VERSION
    assert replay.tool_version is None
    assert not replay.third_party_emotes_detectable
    assert all(type(message.offset_s) is float for message in replay.messages)


def test_skips_non_message_actions_and_counts_malformed_items() -> None:
    replay = _parse()

    assert dict(replay.malformed_reasons) == {
        "bad_action": 1,
        "bad_commenter": 2,
        "bad_json": 1,
        "bad_message": 1,
        "bad_offset": 2,
        "not_an_object": 1,
    }
    assert replay.n_malformed == 8


def test_logs_counts_only_and_never_raw_identifiers(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.DEBUG, logger="autoclipper"):
        replay = _parse()

    _assert_no_raw_identifiers(repr(replay))
    _assert_no_raw_identifiers(caplog.text)
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert warnings == [
        f"skipped malformed live chat items video_id={VIDEO_ID} n=8 reasons=bad_action:1,"
        "bad_commenter:2,bad_json:1,bad_message:1,bad_offset:2,not_an_object:1"
    ]
    infos = [r.getMessage() for r in caplog.records if r.levelno == logging.INFO]
    assert any(
        f"skipped non-message live chat actions video_id={VIDEO_ID} n=2" in line for line in infos
    )


def test_same_author_gets_the_same_hash_and_a_different_salt_changes_it() -> None:
    messages = _parse().messages
    assert messages[0].user_hash == messages[3].user_hash
    assert len({m.user_hash for m in messages}) == 4
    other = parse_youtube_live_chat(fixture_bytes(), video_id=VIDEO_ID, salt=SecretStr("other"))
    assert {m.user_hash for m in other.messages}.isdisjoint({m.user_hash for m in messages})


def test_offsets_accept_millisecond_strings_and_numbers() -> None:
    lines = [
        {"replayChatItemAction": {"actions": [], "videoOffsetTimeMsec": "1500"}},
        {"replayChatItemAction": {"actions": [], "videoOffsetTimeMsec": 2500}},
        {"replayChatItemAction": {"actions": [], "videoOffsetTimeMsec": "0"}},
    ]
    root = [
        {
            "replayChatItemAction": {
                "actions": [
                    {
                        "addChatItemAction": {
                            "item": {
                                "liveChatTextMessageRenderer": {
                                    "authorExternalChannelId": "UCfake000000000000000001",
                                    "authorName": {"simpleText": "@Viewer_One"},
                                    "message": {"runs": [{"text": f"m{i}"}]},
                                }
                            }
                        }
                    }
                ],
                "videoOffsetTimeMsec": line["replayChatItemAction"]["videoOffsetTimeMsec"],
            }
        }
        for i, line in enumerate(lines)
    ]
    data = "\n".join(json.dumps(item) for item in root).encode("utf-8")
    assert [m.offset_s for m in _parse(data).messages] == [1.5, 2.5, 0.0]


@pytest.mark.parametrize("offset", ["abc", "-1", "-0.5", "", True, None, float("nan"), 10**400])
def test_bad_offsets_are_malformed(offset: object) -> None:
    item = json.loads(fixture_bytes().splitlines()[0])
    item["replayChatItemAction"]["videoOffsetTimeMsec"] = offset
    replay = _parse(json.dumps(item).encode("utf-8"))
    assert replay.messages == ()
    assert dict(replay.malformed_reasons) == {"bad_offset": 1}


def test_unicode_and_custom_emoji_runs_are_handled() -> None:
    def render(runs: object) -> ChatMessage:
        item = {
            "replayChatItemAction": {
                "actions": [
                    {
                        "addChatItemAction": {
                            "item": {
                                "liveChatTextMessageRenderer": {
                                    "authorExternalChannelId": "UCfake000000000000000001",
                                    "authorName": {"simpleText": "@Viewer_One"},
                                    "message": {"runs": runs},
                                }
                            }
                        }
                    }
                ],
                "videoOffsetTimeMsec": "1000",
            }
        }
        replay = _parse(json.dumps(item).encode("utf-8"))
        assert len(replay.messages) == 1
        return replay.messages[0]

    unicode_emoji = render(
        [{"emoji": {"emojiId": "1f602-1f602", "shortcuts": [":😂:"], "isCustomEmoji": False}}]
    )
    assert unicode_emoji.text == "😂😂"
    assert unicode_emoji.emote_ids == ()
    assert unicode_emoji.n_emotes == 0

    custom = render(
        [
            {"text": "hi "},
            {
                "emoji": {
                    "emojiId": "UCfakeemoji/custom1",
                    "shortcuts": [":wave:"],
                    "isCustomEmoji": True,
                }
            },
        ]
    )
    assert custom.text == "hi :wave:"
    assert custom.emote_ids == ("UCfakeemoji/custom1",)
    assert custom.n_emotes == 1


def _real_line(
    runs: list[dict[str, object]], *, shown: str = "0:01", offset_ms: str = "1000", item: str = "a"
) -> bytes:
    """A message shaped like the ones real replays hold today (names and text made up)."""
    renderer: dict[str, object] = {
        "id": item,
        "authorExternalChannelId": "UCfake000000000000000009",
        "authorName": {"simpleText": "@john.smith-99"},
        "timestampText": {"simpleText": shown},
        "message": {"runs": runs},
    }
    action = {"addChatItemAction": {"item": {"liveChatTextMessageRenderer": renderer}}}
    line = {"replayChatItemAction": {"actions": [action], "videoOffsetTimeMsec": offset_ms}}
    return json.dumps(line).encode("utf-8")


def test_waiting_room_messages_are_left_out() -> None:
    lines = [
        _real_line([{"text": "first!"}], shown="-8:31", offset_ms="0", item="w1"),
        _real_line([{"text": "hello"}], shown="0:00", offset_ms="0", item="m1"),
        _real_line([{"text": "nice"}], shown="0:05", offset_ms="5000", item="m2"),
    ]
    replay = _parse(b"\n".join(lines))
    assert [m.text for m in replay.messages] == ["hello", "nice"]


def test_handles_with_dots_and_dashes_are_hidden_whole() -> None:
    text = "@john.smith-99 hi, john.smith-99! @someone-else.x well-known v1.2"
    replay = _parse(_real_line([{"text": text}]))
    assert replay.messages[0].text == "@user hi, user! @user well-known v1.2"


def test_an_emoji_id_that_is_the_character_stays_an_emoji() -> None:
    emoji = {"emojiId": "😂", "shortcuts": [":face_with_tears_of_joy:"], "searchTerms": ["face"]}
    message = _parse(_real_line([{"text": "lol "}, {"emoji": emoji}])).messages[0]
    assert message.text == "lol 😂"
    assert message.n_emotes == 0


def test_missing_emoji_data_keeps_the_readable_text() -> None:
    item = {
        "replayChatItemAction": {
            "actions": [
                {
                    "addChatItemAction": {
                        "item": {
                            "liveChatTextMessageRenderer": {
                                "authorExternalChannelId": "UCfake000000000000000001",
                                "authorName": {"simpleText": "@Viewer_One"},
                                "message": {
                                    "runs": [{"text": "hello "}, {"emoji": {}}, {"text": "world"}]
                                },
                            }
                        }
                    }
                }
            ],
            "videoOffsetTimeMsec": "1000",
        }
    }
    replay = _parse(json.dumps(item).encode("utf-8"))
    assert [m.text for m in replay.messages] == ["hello world"]
    assert replay.malformed_reasons == {}


def test_badge_without_tooltip_keeps_message() -> None:
    item = {
        "replayChatItemAction": {
            "actions": [
                {
                    "addChatItemAction": {
                        "item": {
                            "liveChatTextMessageRenderer": {
                                "authorExternalChannelId": "UCfake000000000000000001",
                                "authorName": {"simpleText": "@Viewer_One"},
                                "message": {"runs": [{"text": "still here"}]},
                                "authorBadges": [
                                    {"liveChatAuthorBadgeRenderer": {}},
                                    {"liveChatAuthorBadgeRenderer": {"tooltip": "Moderator"}},
                                ],
                            }
                        }
                    }
                }
            ],
            "videoOffsetTimeMsec": "1000",
        }
    }
    replay = _parse(json.dumps(item).encode("utf-8"))
    assert [m.text for m in replay.messages] == ["still here"]
    assert replay.messages[0].is_moderator is True
    assert replay.messages[0].is_subscriber is False


def test_author_name_with_emoji_run_keeps_message_and_redacts_text() -> None:
    item = {
        "replayChatItemAction": {
            "actions": [
                {
                    "addChatItemAction": {
                        "item": {
                            "liveChatTextMessageRenderer": {
                                "authorExternalChannelId": "UCfake000000000000000001",
                                "authorName": {
                                    "runs": [
                                        {"text": "@Viewer_One"},
                                        {
                                            "emoji": {
                                                "emojiId": "1f602",
                                                "shortcuts": [":😂:"],
                                                "isCustomEmoji": False,
                                            }
                                        },
                                    ]
                                },
                                "message": {"runs": [{"text": "Viewer_One says hi"}]},
                            }
                        }
                    }
                }
            ],
            "videoOffsetTimeMsec": "1000",
        }
    }
    replay = _parse(json.dumps(item).encode("utf-8"))
    assert [m.text for m in replay.messages] == ["user says hi"]
    assert replay.messages[0].is_subscriber is None


def test_unknown_run_key_keeps_the_readable_text() -> None:
    item = {
        "replayChatItemAction": {
            "actions": [
                {
                    "addChatItemAction": {
                        "item": {
                            "liveChatTextMessageRenderer": {
                                "authorExternalChannelId": "UCfake000000000000000001",
                                "authorName": {"simpleText": "@Viewer_One"},
                                "message": {
                                    "runs": [
                                        {"text": "hello "},
                                        {"somethingNew": {"x": 1}},
                                        {"text": "world"},
                                    ]
                                },
                            }
                        }
                    }
                }
            ],
            "videoOffsetTimeMsec": "1000",
        }
    }
    replay = _parse(json.dumps(item).encode("utf-8"))
    assert [m.text for m in replay.messages] == ["hello world"]
    assert replay.malformed_reasons == {}


def test_non_list_badges_keeps_message() -> None:
    item = {
        "replayChatItemAction": {
            "actions": [
                {
                    "addChatItemAction": {
                        "item": {
                            "liveChatTextMessageRenderer": {
                                "authorExternalChannelId": "UCfake000000000000000001",
                                "authorName": {"simpleText": "@Viewer_One"},
                                "message": {"runs": [{"text": "odd badges"}]},
                                "authorBadges": {"tooltip": "Moderator"},
                            }
                        }
                    }
                }
            ],
            "videoOffsetTimeMsec": "1000",
        }
    }
    replay = _parse(json.dumps(item).encode("utf-8"))
    assert [m.text for m in replay.messages] == ["odd badges"]
    assert replay.messages[0].is_moderator is None


def test_gzip_file_is_rejected_cleanly() -> None:
    with pytest.raises(ChatDownloadError) as caught:
        _parse(b"\x1f\x8bnot-json")
    assert caught.value.__cause__ is None
    _assert_no_raw_identifiers(str(caught.value))


def test_duplicate_lines_are_deduplicated() -> None:
    data = b"\n".join(
        [
            _message_line("dup", "hello"),
            _message_line("dup", "hello"),
            _message_line("other", "hello"),
        ]
    )
    replay = _parse(data)
    assert [m.text for m in replay.messages] == ["hello", "hello"]
    assert len({m.user_hash for m in replay.messages}) == 1


def test_deleted_messages_are_dropped() -> None:
    data = b"\n".join(
        [
            _message_line("keep1", "keep one"),
            _message_line("gone1", "deleted by id"),
            _message_line(
                "by_author",
                "author gone",
                channel_id="UCfake000000000000000002",
                author="@ChatterTwo",
            ),
            _message_line("gone2", "removed by id"),
            _message_line("keep2", "keep two", offset_ms="1500"),
            _action_line(
                {"markChatItemAsDeletedAction": {"targetItemId": "gone1"}}, offset_ms="2000"
            ),
            _action_line({"removeChatItemAction": {"targetItemId": "gone2"}}, offset_ms="2100"),
            _action_line(
                {
                    "markChatItemsByAuthorAsDeletedAction": {
                        "externalChannelId": "UCfake000000000000000002"
                    }
                },
                offset_ms="2200",
            ),
            _message_line("gone1", "re-added after delete", offset_ms="2300"),
        ]
    )
    replay = _parse(data)
    assert [m.text for m in replay.messages] == ["keep one", "keep two"]


def test_one_invalid_utf8_byte_keeps_good_lines() -> None:
    data = b"\n".join([_message_line("g1", "before"), b"\xff\xfe", _message_line("g2", "after")])
    replay = _parse(data)
    assert [m.text for m in replay.messages] == ["before", "after"]
    assert dict(replay.malformed_reasons) == {"bad_encoding": 1}


def test_deeply_nested_line_is_skipped_not_crash() -> None:
    deep = b"[" * 10000 + b"]" * 10000
    data = b"\n".join([_message_line("g1", "before"), deep, _message_line("g2", "after")])
    replay = _parse(data)
    assert [m.text for m in replay.messages] == ["before", "after"]
    assert dict(replay.malformed_reasons) == {"bad_json": 1}


def test_skipped_lines_log_debug_without_raw_content(caplog: pytest.LogCaptureFixture) -> None:
    bad = b'{"broken": "SecretUserText"'
    data = b"\n".join([_message_line("g1", "before"), bad, _message_line("g2", "after")])
    with caplog.at_level(logging.DEBUG, logger="autoclipper.ingest.youtube_chat"):
        replay = _parse(data)
    assert [m.text for m in replay.messages] == ["before", "after"]
    assert "SecretUserText" not in caplog.text
    assert any(
        record.levelno == logging.DEBUG
        and "skipped live chat line" in record.getMessage()
        and "bad_json" in record.getMessage()
        for record in caplog.records
    )


def test_a_replay_feeds_the_chat_features() -> None:
    messages = _parse().messages
    frame = pl.DataFrame(
        {
            "video_id": [m.video_id for m in messages],
            "offset_s": [m.offset_s for m in messages],
            "user_hash": [m.user_hash for m in messages],
            "text": [m.text for m in messages],
            "n_emotes": [m.n_emotes for m in messages],
            "bits": [m.bits for m in messages],
        }
    )
    windows = make_windows(VIDEO_ID, 30.0, ())
    lexicon: Lexicon = load_lexicon(LEXICON_PATH)
    features = compute_chat_features(windows, frame, lexicon=lexicon)
    assert features.height == windows.height
    rates = features["chat_msg_rate"].to_list()
    assert sum(rates) > 0
    assert max(rates) > 0


def test_download_parses_and_deletes_the_raw_file(tmp_path: Path) -> None:
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)

    def fetcher(video_id: str, raw_path: Path) -> bool:
        assert video_id == VIDEO_ID
        assert raw_path == raw
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        raw_path.write_bytes(fixture_bytes())
        return True

    replay = download_youtube_live_chat(VIDEO_ID, raw, salt=SALT, fetcher=fetcher)

    assert replay is not None
    assert len(replay.messages) == 5
    assert not raw.exists()


def test_download_streams_the_file_without_read_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)
    data = fixture_bytes()

    def fetcher(_video_id: str, raw_path: Path) -> bool:
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        raw_path.write_bytes(data)
        return True

    def fail_read_bytes(_self: Path) -> bytes:
        raise AssertionError("the replay must be streamed, not read whole")

    monkeypatch.setattr(Path, "read_bytes", fail_read_bytes)
    replay = download_youtube_live_chat(VIDEO_ID, raw, salt=SALT, fetcher=fetcher)
    assert replay is not None
    assert len(replay.messages) == 5
    assert not raw.exists()


def test_download_without_a_replay_returns_none_and_cleans_up(tmp_path: Path) -> None:
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)

    def fetcher(_video_id: str, raw_path: Path) -> bool:
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        raw_path.write_text("partial", encoding="utf-8")
        return False

    assert download_youtube_live_chat(VIDEO_ID, raw, salt=SALT, fetcher=fetcher) is None
    assert not raw.exists()


def test_download_deletes_the_raw_file_when_the_fetcher_fails(tmp_path: Path) -> None:
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)

    def fetcher(_video_id: str, raw_path: Path) -> bool:
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        raw_path.write_bytes(b"partial")
        raise RuntimeError("network failed")

    with pytest.raises(RuntimeError, match="network failed"):
        download_youtube_live_chat(VIDEO_ID, raw, salt=SALT, fetcher=fetcher)
    assert not raw.exists()


def test_part_file_removed_when_fetcher_raises(tmp_path: Path) -> None:
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)
    part = raw.with_name(raw.name + ".part")

    def fetcher(_video_id: str, raw_path: Path) -> bool:
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        part.write_bytes(b"raw usernames")
        raise RuntimeError("network failed")

    with pytest.raises(RuntimeError, match="network failed"):
        download_youtube_live_chat(VIDEO_ID, raw, salt=SALT, fetcher=fetcher)
    assert not raw.exists()
    assert not part.exists()


def test_part_file_removed_on_probe_interrupt(tmp_path: Path) -> None:
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)
    part = raw.with_name(raw.name + ".part")

    def fetcher(_video_id: str, raw_path: Path) -> bool:
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        part.write_bytes(b"raw usernames")
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        probe_youtube_live_chat(VIDEO_ID, raw, fetcher=fetcher)
    assert not raw.exists()
    assert not part.exists()


def test_temp_files_are_removed_on_success_and_parse_error(tmp_path: Path) -> None:
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)
    part = raw.with_name(raw.name + ".part")

    def ok(_video_id: str, raw_path: Path) -> bool:
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        raw_path.write_bytes(fixture_bytes())
        part.write_bytes(b"raw usernames")
        return True

    replay = download_youtube_live_chat(VIDEO_ID, raw, salt=SALT, fetcher=ok)
    assert replay is not None
    assert not raw.exists()
    assert not part.exists()

    def broken(_video_id: str, raw_path: Path) -> bool:
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        raw_path.write_bytes(b"\x1f\x8bgzip data")
        part.write_bytes(b"raw usernames")
        return True

    with pytest.raises(ChatDownloadError):
        download_youtube_live_chat(VIDEO_ID, raw, salt=SALT, fetcher=broken)
    assert not raw.exists()
    assert not part.exists()


def test_preexisting_raw_files_are_removed_when_salt_is_blank(tmp_path: Path) -> None:
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)
    part = raw.with_name(raw.name + ".part")
    raw.parent.mkdir(parents=True, exist_ok=True)
    raw.write_bytes(b"raw usernames")
    part.write_bytes(b"raw usernames")

    with pytest.raises(ValueError, match="salt"):
        download_youtube_live_chat(VIDEO_ID, raw, salt=SecretStr("  "))
    assert not raw.exists()
    assert not part.exists()


def test_download_validates_id_and_salt_before_fetching(tmp_path: Path) -> None:
    asked: list[str] = []

    def fetcher(video_id: str, _raw_path: Path) -> bool:
        asked.append(video_id)
        return False

    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)
    with pytest.raises(ValueError, match="isn't a YouTube video ID"):
        download_youtube_live_chat("123", raw, salt=SALT, fetcher=fetcher)
    with pytest.raises(ValueError, match="salt"):
        download_youtube_live_chat(VIDEO_ID, raw, salt=SecretStr("  "), fetcher=fetcher)
    assert asked == []


def test_probe_reports_whether_a_replay_exists_and_cleans_up(tmp_path: Path) -> None:
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)

    def found(_video_id: str, raw_path: Path) -> bool:
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        raw_path.write_bytes(b"x")
        return True

    assert probe_youtube_live_chat(VIDEO_ID, raw, fetcher=found) is True
    assert not raw.exists()
    assert probe_youtube_live_chat(VIDEO_ID, raw, fetcher=lambda *_: False) is False


def test_raw_paths_keep_case_differing_ids_apart(tmp_path: Path) -> None:
    upper = youtube_live_chat_raw_path(tmp_path, "yt-AbCdEfGhIjK")
    lower = youtube_live_chat_raw_path(tmp_path, "yt-abcdefghijk")
    assert str(upper).lower() != str(lower).lower()
    assert upper.name.endswith(".live_chat.json")
    assert upper.parent == tmp_path / "raw" / "chat"


def test_ytdlp_options_fetch_only_the_live_chat_subtitle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.tools import discovery

    monkeypatch.setenv("AUTOCLIPPER_TOOLS_DIR", str(tmp_path / "tools"))
    monkeypatch.setattr(discovery, "youtube_runtime", lambda settings=None: None)
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)
    options = youtube_live_chat_ytdlp_options(VIDEO_ID, raw)

    assert options["skip_download"] is True
    assert options["nopart"] is True
    assert options["writesubtitles"] is True
    assert options["subtitleslangs"] == ["live_chat"]
    assert options["subtitlesformat"] == "json"
    assert options["paths"] == {"home": str(raw.parent)}
    assert options["outtmpl"] == {"default": f"{raw.name.removesuffix('.live_chat.json')}.%(ext)s"}
    assert options["remote_components"] == ["ejs:github"]
    with pytest.raises(ValueError, match=r"live_chat\.json"):
        youtube_live_chat_ytdlp_options(VIDEO_ID, raw.with_name("x.json"))


def test_fetch_runs_ytdlp_and_reports_whether_it_wrote_the_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import yt_dlp

    calls: list[tuple[str, dict[str, object]]] = []
    write = [True]

    class FakeYoutubeDL:
        def __init__(self, params: dict[str, object]) -> None:
            self.params = params

        def __enter__(self) -> "FakeYoutubeDL":
            return self

        def __exit__(self, *_exc: object) -> None:
            return None

        def extract_info(self, url: str, *, download: bool) -> dict[str, object]:
            assert download is True
            calls.append((url, self.params))
            if write[0]:
                raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)
                raw.write_bytes(fixture_bytes())
            return {}

    monkeypatch.setattr(yt_dlp, "YoutubeDL", FakeYoutubeDL)
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)

    assert fetch_youtube_live_chat(VIDEO_ID, raw) is True
    assert raw.is_file()
    assert calls[0][0] == "https://www.youtube.com/watch?v=AbCdEfGhIjK"
    assert calls[0][1]["subtitleslangs"] == ["live_chat"]

    raw.unlink()
    write[0] = False
    assert fetch_youtube_live_chat(VIDEO_ID, raw) is False


def test_fetch_cleans_temp_files_when_ytdlp_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import yt_dlp

    class FailingYoutubeDL:
        def __init__(self, _params: dict[str, object]) -> None:
            pass

        def __enter__(self) -> "FailingYoutubeDL":
            return self

        def __exit__(self, *_exc: object) -> None:
            return None

        def extract_info(self, _url: str, *, download: bool) -> dict[str, object]:
            assert download is True
            raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)
            raw.with_name(raw.name + ".part").write_bytes(b"raw usernames")
            raise RuntimeError("network failed")

    monkeypatch.setattr(yt_dlp, "YoutubeDL", FailingYoutubeDL)
    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)

    with pytest.raises(RuntimeError, match="network failed"):
        fetch_youtube_live_chat(VIDEO_ID, raw)
    assert not raw.exists()
    assert not raw.with_name(raw.name + ".part").exists()


def test_fetch_deletes_the_chat_file_ytdlp_left_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import yt_dlp

    raw = youtube_live_chat_raw_path(tmp_path, VIDEO_ID)

    class FailingPartway:
        def __init__(self, _params: dict[str, object]) -> None:
            pass

        def __enter__(self) -> "FailingPartway":
            return self

        def __exit__(self, *_exc: object) -> None:
            return None

        def extract_info(self, _url: str, *, download: bool) -> dict[str, object]:
            assert download is True
            # Like yt-dlp: the error keeps this frame, and with it the open file, alive.
            stream = raw.open("wb")
            stream.write(b"raw usernames")
            stream.flush()
            raise RuntimeError("HTTP Error 429")

    monkeypatch.setattr(yt_dlp, "YoutubeDL", FailingPartway)

    with pytest.raises(RuntimeError, match="429"):
        fetch_youtube_live_chat(VIDEO_ID, raw)
    assert not raw.exists()


def test_a_malformed_fixture_line_does_not_stop_the_good_ones() -> None:
    lines = fixture_bytes().splitlines()
    altered = copy.copy(lines)
    altered[0] = b"{broken"
    replay = _parse(b"\n".join(altered))
    assert len(replay.messages) == 4
    assert replay.malformed_reasons["bad_json"] == 2
