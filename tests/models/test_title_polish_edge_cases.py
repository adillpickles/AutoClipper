"""Edge cases of `autoclipper.models.title_polish`: skipped moments and guard."""

import json
import logging
from collections.abc import Mapping

import httpx
import pytest

from autoclipper.analysis import Candidate
from autoclipper.models.title_polish import (
    TitlePolisherConfig,
    apply_titles,
    build_request,
    polish_titles,
)


def _candidate(rank: int, *, title: str | None = None, reason: str | None = None) -> Candidate:
    return Candidate(
        candidate_id=f"c{rank:03d}",
        rank=rank,
        score=10.0 - rank,
        start_s=rank * 30.0,
        end_s=rank * 30.0 + 20.0,
        source="discovered",
        n_viewer_clips=0,
        title=title,
        reason=reason,
    )


def _config() -> TitlePolisherConfig:
    return TitlePolisherConfig(
        base_url="https://llm.example.invalid/v1", model="test-model", api_key=None, timeout_s=1.0
    )


def test_build_request_skips_candidates_without_title_or_reason() -> None:
    with_both = _candidate(1, title="Big moment", reason="Chat spiked")
    missing_title = _candidate(2, reason="Chat spiked")
    missing_reason = _candidate(3, title="Big moment")

    payload = build_request([with_both, missing_title, missing_reason], [{}, {}, {}], "m")

    moments = json.loads(payload["messages"][1]["content"])["moments"]
    assert [moment["id"] for moment in moments] == ["1"]
    assert moments[0]["draft_title"] == "Big moment"
    assert moments[0]["reason"] == "Chat spiked"
    assert payload["max_tokens"] == 40 * 1 + 32


def test_polish_titles_makes_no_request_when_nothing_is_eligible() -> None:
    calls: list[httpx.Request] = []

    def fail(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        raise AssertionError("no request expected")

    transport = httpx.MockTransport(fail)
    config = _config()
    plain = _candidate(1)

    assert polish_titles([], [], config, transport=transport) == []
    assert polish_titles([plain], [{}], config, transport=transport) == [plain]
    assert calls == []


def test_apply_titles_refuses_a_change_besides_the_title(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    candidate = _candidate(1, title="Old title", reason="Chat spiked")
    real_copy = Candidate.model_copy

    def tampered(
        self: Candidate,
        *,
        update: Mapping[str, object] | None = None,
        deep: bool = False,
    ) -> Candidate:
        if update is not None and "title" in update:
            update = {**update, "score": self.score + 1.0}
        return real_copy(self, update=update, deep=deep)

    monkeypatch.setattr(Candidate, "model_copy", tampered)
    with caplog.at_level(logging.WARNING):
        out = apply_titles([candidate], {"1": "New title"})

    assert out == [candidate]
    assert "changed more than titles" in caplog.text
