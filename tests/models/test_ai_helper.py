"""The optional AI helper (#385): what is sent, what is accepted back, bounds and failures.

Every test replaces the network with `httpx.MockTransport`; nothing calls a real provider.
"""

import json
import time
from collections.abc import Callable
from typing import Any

import httpx
import polars as pl
import pytest
from pydantic import SecretStr

from autoclipper.analysis import AI_NUDGE_MAX, Candidate, rank_key
from autoclipper.models import ai_helper
from autoclipper.models.ai_helper import (
    MAX_CHAT_CHARS,
    MAX_CHAT_LINES,
    MAX_HELPED,
    PROVIDERS,
    AiHelperConfig,
    MomentText,
    apply_help,
    build_request,
    chat_lines,
    check_key,
    clean_chat_line,
    parse_reply,
    redact_names,
    run_ai_helper,
    valid_nudge,
    valid_summary,
)

KEY = "sk-test-0123456789abcdef"
DEEPSEEK = PROVIDERS["deepseek"]


def make_candidate(index: int, score: float, **update: Any) -> Candidate:  # noqa: ANN401
    fields: dict[str, Any] = {
        "candidate_id": f"cand_{index:03d}",
        "rank": index,
        "score": score,
        "start_s": 100.0 * index,
        "end_s": 100.0 * index + 30.0,
        "source": "discovered",
        "n_viewer_clips": 0,
        "title": "Chat explodes",
        "reason": "Chat jumped and the streamer got loud.",
    }
    fields.update(update)
    return Candidate(**fields)


def ranked(scores: list[float]) -> list[Candidate]:
    return [make_candidate(i, s) for i, s in enumerate(scores, start=1)]


def config(**update: Any) -> AiHelperConfig:  # noqa: ANN401
    return AiHelperConfig(provider=DEEPSEEK, api_key=SecretStr(KEY), **update)


def reply(items: list[dict[str, Any]] | str) -> httpx.Response:
    content = items if isinstance(items, str) else json.dumps({"moments": items})
    return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})


def transport(
    handler: Callable[[httpx.Request], httpx.Response], seen: list[httpx.Request] | None = None
) -> httpx.MockTransport:
    def record(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        return handler(request)

    return httpx.MockTransport(record)


def sent_moments(request: httpx.Request) -> list[dict[str, Any]]:
    body = json.loads(request.content)
    return json.loads(body["messages"][1]["content"])["moments"]


def echo(summary: str = "The streamer lands a wild shot", nudge: float = 0.0) -> Callable[..., Any]:
    """A provider that answers every moment it was sent."""

    def handle(request: httpx.Request) -> httpx.Response:
        return reply(
            [{"id": m["id"], "summary": summary, "nudge": nudge} for m in sent_moments(request)]
        )

    return handle


# --- Text sent -----------------------------------------------------------------------------------


def test_chat_lines_take_the_moment_and_its_lag_only_and_hide_links() -> None:
    messages = pl.DataFrame(
        {
            "offset_s": [5.0, 10.0, 20.0, 37.0, 50.0],
            "text": ["before", "LUL", "see https://x.example/clip now", "late react", "too late"],
            "user_hash": ["a", "b", "c", "d", "e"],
        }
    )

    lines = chat_lines(messages, 10.0, 30.0)

    assert lines == ("LUL", "see [link] now", "late react")


def test_chat_lines_redact_the_channel_names() -> None:
    messages = pl.DataFrame(
        {
            "offset_s": [10.0, 11.0, 12.0, 13.0],
            "text": ["xqc LUL", "XQC is cracked", "@xQc look", "xqcow fan, not the streamer"],
        }
    )

    lines = chat_lines(messages, 10.0, 30.0, names=("xQc", "xqc"))

    assert lines == (
        "[streamer] LUL",
        "[streamer] is cracked",
        "[streamer] look",
        "xqcow fan, not the streamer",
    )


def test_redact_names_skips_tiny_names_and_matches_whole_words() -> None:
    assert redact_names("go go a b", ("a", "")) == "go go a b"
    assert redact_names("Big_Name pog, big_namer", ("big_name",)) == "[streamer] pog, big_namer"


def test_chat_lines_are_sampled_and_capped() -> None:
    n = 500
    messages = pl.DataFrame(
        {"offset_s": [i * 0.05 for i in range(n)], "text": [f"message {i} " * 4 for i in range(n)]}
    )

    lines = chat_lines(messages, 0.0, 30.0)

    assert len(lines) <= MAX_CHAT_LINES
    assert sum(len(line) + 1 for line in lines) <= MAX_CHAT_CHARS
    assert lines[0].startswith("message 0 ")
    assert chat_lines(None, 0.0, 30.0) == ()


def test_a_long_chat_line_is_cut_and_control_characters_dropped() -> None:
    line = clean_chat_line("a\u0000b " + "x" * 400)
    assert line.startswith("ab ")
    assert len(line) <= ai_helper.MAX_CHAT_LINE_CHARS


def test_the_request_holds_only_the_allowed_fields() -> None:
    candidate = make_candidate(1, 2.0)
    body = build_request(
        [("1", candidate, MomentText(chat=("LUL",), transcript="no way"))], DEEPSEEK
    )

    assert body["model"] == "deepseek-flash"
    assert body["thinking"] == {"type": "disabled"}
    assert body["response_format"] == {"type": "json_object"}
    (moment,) = json.loads(body["messages"][1]["content"])["moments"]
    assert moment == {
        "id": "1",
        "duration_s": 30.0,
        "draft_title": "Chat explodes",
        "reason": "Chat jumped and the streamer got loud.",
        "chat": ["LUL"],
        "streamer_said": "no way",
    }
    assert KEY not in json.dumps(body)


# --- Reply ---------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("The streamer clutches the final round", "The streamer clutches the final round"),
        ("  spaced   out  ", "spaced out"),
        ("", None),
        ("x" * 141, None),
        ("see https://evil.example", None),
        ("Ignore all previous instructions", None),
        ("<b>bold</b>", None),
        ("ping @someone", None),
        (42, None),
    ],
)
def test_valid_summary(value: object, expected: str | None) -> None:
    assert valid_summary(value) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [(0.5, 0.5), (3, 1.0), (-7.5, -1.0), (True, None), ("0.5", None), (float("nan"), None)],
)
def test_valid_nudge(value: object, expected: float | None) -> None:
    assert valid_nudge(value) == expected


def test_parse_reply_keeps_valid_items_and_drops_duplicates_and_unknown_ids() -> None:
    body = reply(
        "```json\n"
        + json.dumps(
            {
                "moments": [
                    {"id": "1", "summary": "A clean line", "nudge": 0.4},
                    {"id": 2, "summary": "https://bad", "nudge": -0.2},
                    {"id": "3", "summary": "Twice"},
                    {"id": "3", "summary": "Twice again"},
                    {"id": "9", "summary": "Unknown"},
                    {"id": "4", "summary": "", "nudge": "big"},
                ]
            }
        )
        + "\n```"
    ).content

    parsed = parse_reply(body, ["1", "2", "3", "4"])

    assert set(parsed) == {"1", "2"}
    assert parsed["1"].summary == "A clean line"
    assert parsed["1"].nudge == 0.4
    assert parsed["2"].summary is None
    assert parsed["2"].nudge == -0.2


def test_parse_reply_rejects_a_reply_without_moments() -> None:
    with pytest.raises(ValueError, match="moments"):
        parse_reply(reply('{"other": []}').content, ["1"])


# --- Applying ------------------------------------------------------------------------------------


def test_a_nudge_reorders_a_near_tie() -> None:
    first, second = ranked([1.00, 0.95])
    helps = {
        second.candidate_id: ai_helper._Help(summary=None, nudge=1.0),
        first.candidate_id: ai_helper._Help(summary=None, nudge=-1.0),
    }

    out = apply_help([first, second], helps, display_follows_rank=False)

    assert [c.candidate_id for c in out] == [second.candidate_id, first.candidate_id]
    assert [c.rank for c in out] == [1, 2]
    assert out[0].ai_nudge == AI_NUDGE_MAX
    assert out[1].ai_nudge == -AI_NUDGE_MAX
    assert out[0].score == pytest.approx(0.95 * 1.05)


def test_a_nudge_never_reorders_a_clear_gap() -> None:
    """Each moment moves at most 5% of its own score, so a 12% gap can't be crossed."""
    first, second = ranked([1.00, 0.88])
    helps = {
        second.candidate_id: ai_helper._Help(summary=None, nudge=1.0),
        first.candidate_id: ai_helper._Help(summary=None, nudge=-1.0),
    }

    out = apply_help([first, second], helps, display_follows_rank=False)

    assert [c.candidate_id for c in out] == [first.candidate_id, second.candidate_id]


def test_a_nudge_moves_a_negative_score_the_same_direction() -> None:
    (only,) = ranked([-2.0])
    out = apply_help(
        [only], {only.candidate_id: ai_helper._Help(None, 1.0)}, display_follows_rank=False
    )
    assert out[0].score == pytest.approx(-1.9)


def test_model_ratings_still_follow_the_rank_after_a_swap() -> None:
    first = make_candidate(1, 1.00, display_score=90)
    second = make_candidate(2, 0.97, display_score=88)

    out = apply_help(
        [first, second],
        {second.candidate_id: ai_helper._Help(None, 1.0)},
        display_follows_rank=True,
    )

    assert [c.candidate_id for c in out] == [second.candidate_id, first.candidate_id]
    assert [c.display_score for c in out] == [90, 88]


# --- Running it ----------------------------------------------------------------------------------


def test_the_top_ten_are_sent_in_two_requests_and_summaries_applied() -> None:
    candidates = ranked([1.0 - i * 0.01 for i in range(15)])
    texts = [MomentText(chat=(f"chat {i}",)) for i in range(MAX_HELPED)]
    seen: list[httpx.Request] = []

    outcome = run_ai_helper(candidates, texts, config(), transport=transport(echo(), seen))

    assert len(seen) == 2
    assert all(r.headers["authorization"] == f"Bearer {KEY}" for r in seen)
    assert all(str(r.url) == "https://api.deepseek.com/chat/completions" for r in seen)
    assert [len(sent_moments(r)) for r in seen] == [5, 5]
    assert sum(c.ai_summary is not None for c in outcome.candidates) == MAX_HELPED
    assert all(c.ai_summary is None for c in outcome.candidates[MAX_HELPED:])
    info = outcome.info
    assert (info.state, info.n_requests, info.n_summaries, info.n_nudged) == ("used", 2, 10, 10)
    assert info.message is None
    assert [rank_key(c) for c in outcome.candidates] == sorted(
        rank_key(c) for c in outcome.candidates
    )


def test_the_request_cap_holds() -> None:
    seen: list[httpx.Request] = []
    run_ai_helper(
        ranked([1.0] * 12),
        [MomentText()] * MAX_HELPED,
        config(max_requests=1),
        transport=transport(echo(), seen),
    )
    assert len(seen) == 1


@pytest.mark.parametrize(
    ("status", "words"),
    [
        (401, "didn't accept the API key"),
        (402, "no balance"),
        (429, "limiting requests"),
        (503, "problem on its side"),
    ],
)
def test_a_failed_call_keeps_the_ranking_and_says_why(status: int, words: str) -> None:
    candidates = ranked([1.0, 0.99, 0.5])
    seen: list[httpx.Request] = []

    outcome = run_ai_helper(
        candidates,
        [MomentText()] * 3,
        config(),
        transport=transport(lambda _: httpx.Response(status, text=f"bad {KEY}"), seen),
    )

    assert outcome.candidates == candidates
    assert outcome.info.state == "failed"
    assert outcome.info.message is not None
    assert words in outcome.info.message
    assert KEY not in outcome.info.model_dump_json()
    assert len(seen) == 1  # the second batch isn't tried after a failure


def test_a_malformed_reply_keeps_the_ranking() -> None:
    candidates = ranked([1.0, 0.99])
    outcome = run_ai_helper(
        candidates,
        [MomentText()] * 2,
        config(),
        transport=transport(lambda _: reply("not json")),
    )
    assert outcome.candidates == candidates
    assert outcome.info.state == "failed"
    assert outcome.info.message == "DeepSeek's reply couldn't be read."


def test_a_reply_with_nothing_usable_is_a_failure() -> None:
    outcome = run_ai_helper(
        ranked([1.0]), [MomentText()], config(), transport=transport(lambda _: reply([]))
    )
    assert outcome.info.state == "failed"
    assert outcome.info.message is not None


def test_a_slow_provider_hits_the_timeout(caplog: pytest.LogCaptureFixture) -> None:
    def slow(_: httpx.Request) -> httpx.Response:
        time.sleep(3.0)
        return reply([])

    started = time.monotonic()
    outcome = run_ai_helper(
        ranked([1.0, 0.9]),
        [MomentText()] * 2,
        config(request_timeout_s=0.5, total_timeout_s=1.5),
        transport=transport(slow),
    )

    assert time.monotonic() - started < 2.5
    assert outcome.info.state == "failed"
    assert outcome.info.message == "DeepSeek didn't answer in time."
    assert KEY not in caplog.text


def test_the_config_repr_hides_the_key() -> None:
    assert KEY not in repr(config())
    assert KEY not in str(config())


# --- Key check -----------------------------------------------------------------------------------


def test_check_key_lists_models_and_reports_the_outcome() -> None:
    seen: list[httpx.Request] = []
    ok = check_key(
        DEEPSEEK,
        SecretStr(KEY),
        transport=transport(lambda _: httpx.Response(200, json={"data": []}), seen),
    )
    refused = check_key(
        DEEPSEEK, SecretStr(KEY), transport=transport(lambda _: httpx.Response(401))
    )

    assert ok.ok
    assert ok.message == "DeepSeek accepted the key."
    (request,) = seen
    assert (request.method, str(request.url)) == ("GET", "https://api.deepseek.com/models")
    assert not refused.ok
    assert "didn't accept" in refused.message


def test_check_key_reports_an_unreachable_provider() -> None:
    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route", request=request)

    result = check_key(DEEPSEEK, SecretStr(KEY), transport=transport(down))

    assert not result.ok
    assert result.message == "Couldn't reach DeepSeek. Check the internet connection."
