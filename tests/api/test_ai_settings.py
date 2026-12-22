"""Edge cases of `autoclipper.api.ai_settings`."""

import json
import logging
from pathlib import Path

import pytest
from pydantic import SecretStr

from autoclipper.api import ai_settings
from autoclipper.api.ai_settings import SavedAiHelper, load, save
from autoclipper.models.ai_helper import DEFAULT_PROVIDER

KEY = "sk-test-coverage-0123456789"


def test_saved_helper_repr_shows_whether_a_key_is_saved_and_never_the_key() -> None:
    saved = SavedAiHelper(enabled=True, provider=DEFAULT_PROVIDER, api_key=SecretStr(KEY))
    default = SavedAiHelper()

    assert repr(saved) == (
        f"SavedAiHelper(enabled=True, provider={DEFAULT_PROVIDER!r}, key_saved=True)"
    )
    assert repr(default) == (
        f"SavedAiHelper(enabled=False, provider={DEFAULT_PROVIDER!r}, key_saved=False)"
    )
    assert KEY not in repr(saved)


@pytest.mark.parametrize(
    "raw", ["[]", '"text"', "42", "null"], ids=["list", "string", "number", "null"]
)
def test_load_ignores_settings_that_are_not_a_json_object(
    tmp_path: Path, raw: str, caplog: pytest.LogCaptureFixture
) -> None:
    path = tmp_path / ai_settings.FILE_NAME
    path.write_text(raw, encoding="utf-8")

    with caplog.at_level(logging.WARNING, logger=ai_settings.__name__):
        loaded = load(path)

    assert loaded == SavedAiHelper()
    assert "AI helper settings unreadable; the helper stays off" in caplog.text


@pytest.mark.parametrize("provider", ["other", 7, None], ids=["unknown", "number", "null"])
def test_load_turns_off_an_unknown_or_non_string_provider_but_keeps_a_valid_key(
    tmp_path: Path, provider: object
) -> None:
    path = tmp_path / ai_settings.FILE_NAME
    path.write_text(
        json.dumps({"enabled": True, "provider": provider, "api_key": KEY}), encoding="utf-8"
    )

    loaded = load(path)

    assert loaded.enabled is False
    assert loaded.provider == DEFAULT_PROVIDER
    assert loaded.api_key is not None
    assert loaded.api_key.get_secret_value() == KEY
    assert loaded.config() is None
    assert KEY not in repr(loaded)


def test_save_removes_its_temp_file_when_replacing_the_settings_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "artifacts" / ai_settings.FILE_NAME
    saved = SavedAiHelper(enabled=True, provider=DEFAULT_PROVIDER, api_key=SecretStr(KEY))
    staged: list[Path] = []

    def fail_replace(tmp: Path, target: Path) -> None:
        staged.append(tmp)
        assert tmp != target
        assert json.loads(tmp.read_text(encoding="utf-8"))["api_key"] == KEY
        raise OSError("simulated rename failure")

    monkeypatch.setattr(ai_settings, "replace_with_retry", fail_replace)
    with pytest.raises(OSError, match="simulated rename failure"):
        save(path, saved)

    assert len(staged) == 1
    assert not staged[0].exists()
    assert not path.exists()
    assert list(path.parent.iterdir()) == []
