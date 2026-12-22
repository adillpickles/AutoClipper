"""Edge cases of `autoclipper.models.ai_helper`: edge paths and fallbacks."""

import json
from typing import Any

import httpx
import polars as pl
import pytest
from pydantic import SecretStr

from autoclipper.analysis import Candidate
from autoclipper.models import ai_helper
from autoclipper.models.ai_helper import (
    MAX_CHAT_CHARS,
    MAX_CHAT_LINES,
    PROVIDERS,
    AiHelperConfig,
    MomentText,
    apply_help,
    build_request,
    chat_lines,
    clean_transcript,
    parse_reply,
    run_ai_helper,
    user_message,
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
    }
    fields.update(update)
    return Candidate(**fields)


def config(**update: Any) -> AiHelperConfig:  # noqa: ANN401
    return AiHelperConfig(provider=DEEPSEEK, api_key=SecretStr(KEY), **update)


def reply_with_content(content: object) -> bytes:
    body = {"choices": [{"message": {"content": content}}]}
    return json.dumps(body).encode()


def test_chat_lines_stop_at_the_total_character_cap_and_filter_bad_lines() -> None:
    rows = 30
    messages = pl.DataFrame(
        {
            "offset_s": [float(i) for i in range(rows)],
            "text": ["x" * 110 for _ in range(rows)],
        }
    )

    lines = chat_lines(messages, 0.0, 40.0)

    assert len(lines) < MAX_CHAT_LINES
    assert sum(len(line) + 1 for line in lines) <= MAX_CHAT_CHARS
    # The next line would have crossed the cap, so the loop broke instead of truncating it.
    assert sum(len(line) + 1 for line in lines) + len(lines[0]) + 1 > MAX_CHAT_CHARS

    empty = pl.DataFrame(
        {"offset_s": pl.Series([], dtype=pl.Float64), "text": pl.Series([], dtype=pl.String)}
    )
    assert chat_lines(empty, 0.0, 40.0) == ()
    assert chat_lines(pl.DataFrame({"offset_s": [1.0]}), 0.0, 40.0) == ()
    mixed = pl.DataFrame({"offset_s": [1.0, 2.0, 3.0], "text": ["LUL", None, "   "]})
    assert chat_lines(mixed, 0.0, 40.0) == ("LUL",)


def test_clean_transcript_collapses_links_whitespace_and_caps_length() -> None:
    assert clean_transcript(None) is None
    assert clean_transcript("  \t ") is None
    assert clean_transcript("  hello   https://x.example\nworld ") == "hello [link] world"
    assert clean_transcript("x" * 2000) == "x" * (ai_helper.MAX_TRANSCRIPT_CHARS - 1) + "…"


def test_build_request_omits_missing_title_reason_and_transcript() -> None:
    candidate = make_candidate(1, 2.0)
    candidate = candidate.model_copy(update={"title": None, "reason": None})

    body = build_request([("1", candidate, MomentText())], DEEPSEEK)

    moment = json.loads(body["messages"][1]["content"])["moments"][0]
    assert moment == {"id": "1", "duration_s": 30.0, "chat": []}
    assert body["max_tokens"] == 80 * 1 + 32


def test_valid_summary_rejects_control_characters() -> None:
    assert valid_summary("bad\u200bwidth") is None
    assert valid_summary("clean\u0000") is None


def test_parse_reply_rejects_non_text_content_and_skips_non_dict_items() -> None:
    with pytest.raises(ValueError, match="isn't text"):
        parse_reply(reply_with_content(5), ["1"])

    content = json.dumps({"moments": ["not an object", {"id": "1", "summary": "A clean line"}]})
    parsed = parse_reply(reply_with_content(content), ["1"])

    assert set(parsed) == {"1"}
    assert parsed["1"].summary == "A clean line"
    assert parsed["1"].nudge is None


def test_apply_help_with_only_summaries_keeps_the_order() -> None:
    first = make_candidate(1, 1.0)
    second = make_candidate(2, 0.5)
    helps = {second.candidate_id: ai_helper._Help(summary="Only a summary", nudge=None)}

    out = apply_help([first, second], helps, display_follows_rank=False)

    assert [c.candidate_id for c in out] == [first.candidate_id, second.candidate_id]
    assert [c.rank for c in out] == [1, 2]
    assert out[0] == first
    assert out[1].ai_summary == "Only a summary"
    assert out[1].ai_nudge is None


def test_apply_help_with_a_missing_display_score_skips_rating_redistribution() -> None:
    first = make_candidate(1, 1.00, display_score=90)
    second = make_candidate(2, 0.95)
    helps = {
        second.candidate_id: ai_helper._Help(summary=None, nudge=1.0),
        first.candidate_id: ai_helper._Help(summary=None, nudge=-1.0),
    }

    out = apply_help([first, second], helps, display_follows_rank=True)

    assert [c.candidate_id for c in out] == [second.candidate_id, first.candidate_id]
    assert [c.display_score for c in out] == [None, 90]


def test_run_ai_helper_with_a_tiny_total_budget_skips_every_request() -> None:
    candidates = [make_candidate(i, 1.0 - i * 0.01) for i in range(1, 7)]
    seen: list[httpx.Request] = []

    def fail(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(500)

    outcome = run_ai_helper(
        candidates,
        [MomentText()] * len(candidates),
        config(total_timeout_s=1.0),
        transport=httpx.MockTransport(fail),
    )

    assert seen == []
    assert outcome.candidates == candidates
    assert outcome.info.state == "failed"
    assert outcome.info.n_requests == 0
    assert outcome.info.message == "DeepSeek took too long; the rest was skipped."


def test_user_message_maps_other_http_statuses() -> None:
    request = httpx.Request("GET", "https://api.deepseek.com/models")
    response = httpx.Response(400, request=request)
    exc = httpx.HTTPStatusError("bad request", request=request, response=response)

    assert user_message(exc, DEEPSEEK) == "DeepSeek refused the request (HTTP 400)."
