"""Edge cases of autoclipper.config: validators, tool dir defaults and .env saving."""

import sys
from pathlib import Path

import pytest

from autoclipper.config import ConfigError, default_tools_dir, get_settings, save_env_values


def test_desktop_session_token_is_accepted_and_hidden(monkeypatch: pytest.MonkeyPatch) -> None:
    token = "Ab3!~" + "x" * 27  # 32 visible ASCII characters
    monkeypatch.setenv("AUTOCLIPPER_DESKTOP_SESSION_TOKEN", token)

    settings = get_settings()

    assert settings.desktop_session_token is not None
    assert settings.desktop_session_token.get_secret_value() == token
    assert token not in repr(settings)
    assert token not in settings.model_dump_json()


@pytest.mark.parametrize(
    "token",
    [
        pytest.param("a" * 31, id="too-short"),
        pytest.param("a" * 31 + " ", id="space"),
        pytest.param("a" * 31 + "\x7f", id="del"),
        pytest.param("a" * 31 + "\x1f", id="control"),
        pytest.param("a" * 31 + "\u00e9", id="non-ascii"),
    ],
)
def test_desktop_session_token_rejects_short_or_non_visible_values(
    monkeypatch: pytest.MonkeyPatch, token: str
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_DESKTOP_SESSION_TOKEN", token)

    with pytest.raises(
        ConfigError,
        match=r"AUTOCLIPPER_DESKTOP_SESSION_TOKEN: must have at least 32 visible ASCII characters",
    ):
        get_settings()


@pytest.mark.parametrize("base_url", ["https://api.example.com/v1", "http://localhost:11434/v1"])
def test_title_llm_url_and_model_are_accepted(
    monkeypatch: pytest.MonkeyPatch, base_url: str
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_TITLE_LLM_BASE_URL", base_url)
    monkeypatch.setenv("AUTOCLIPPER_TITLE_LLM_MODEL", "deepseek-chat")

    settings = get_settings()

    assert settings.title_llm_base_url == base_url
    assert settings.title_llm_model == "deepseek-chat"


def test_blank_title_llm_values_mean_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AUTOCLIPPER_TITLE_LLM_BASE_URL", "   ")
    monkeypatch.setenv("AUTOCLIPPER_TITLE_LLM_MODEL", "\t ")

    settings = get_settings()

    assert settings.title_llm_base_url is None
    assert settings.title_llm_model is None


@pytest.mark.parametrize(
    ("name", "value"),
    [
        pytest.param(
            "AUTOCLIPPER_TITLE_LLM_BASE_URL",
            "https://api.example.com/v 1",
            id="base-url-space",
        ),
        pytest.param("AUTOCLIPPER_TITLE_LLM_MODEL", "bad model", id="model-space"),
        pytest.param("AUTOCLIPPER_TITLE_LLM_MODEL", "bad\x7fmodel", id="model-control"),
    ],
)
def test_title_llm_values_reject_spaces_and_control_characters(
    monkeypatch: pytest.MonkeyPatch, name: str, value: str
) -> None:
    monkeypatch.setenv(name, value)

    with pytest.raises(
        ConfigError, match=rf"{name}: must not contain spaces or control characters"
    ):
        get_settings()


@pytest.mark.parametrize("value", ["ftp://api.example.com/v1", "api.example.com/v1"])
def test_title_llm_base_url_requires_an_http_scheme(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_TITLE_LLM_BASE_URL", value)

    with pytest.raises(ConfigError) as excinfo:
        get_settings()

    message = str(excinfo.value)
    assert "AUTOCLIPPER_TITLE_LLM_BASE_URL: must start with http:// or https://" in message
    assert value not in message


def test_default_tools_dir_uses_process_values_when_arguments_are_omitted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    local_app_data = tmp_path / "Local"
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))

    assert default_tools_dir() == local_app_data / "AutoClipper" / "tools"

    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setattr(sys, "platform", "darwin")

    assert default_tools_dir() == home / "Library" / "Application Support" / "AutoClipper" / "tools"

    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)

    assert default_tools_dir() == home / ".local" / "share" / "autoclipper" / "tools"


def test_default_tools_dir_ignores_blank_localappdata(
    tmp_path: Path,
) -> None:
    home = tmp_path / "home"

    assert (
        default_tools_dir(platform="win32", env={"LOCALAPPDATA": "   "}, home=home)
        == home / "AppData" / "Local" / "AutoClipper" / "tools"
    )


def test_resolved_tools_dir_falls_back_to_the_os_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = get_settings()
    local_app_data = tmp_path / "Local"
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))

    assert settings.tools_dir is None
    assert settings.resolved_tools_dir() == local_app_data / "AutoClipper" / "tools"


def test_path_validation_skips_windows_drive_rule_on_posix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", "/rootless/data")

    data_dir = get_settings().data_dir

    assert data_dir.is_absolute()
    assert data_dir.parts[-2:] == ("rootless", "data")


def test_blank_file_path_setting_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AUTOCLIPPER_FFMPEG_PATH", "   ")

    with pytest.raises(ConfigError, match=r"AUTOCLIPPER_FFMPEG_PATH: must be a file path"):
        get_settings()


def test_save_env_values_appends_after_content_without_a_trailing_newline(tmp_path: Path) -> None:
    env_path = tmp_path / ".env"
    env_path.write_bytes(b"OTHER=1")

    save_env_values({"TWITCH_CLIENT_ID": "abc"}, env_path)

    assert env_path.read_bytes() == b"OTHER=1\nTWITCH_CLIENT_ID=abc\n"
    assert [p.name for p in tmp_path.iterdir()] == [".env"]


def test_save_env_values_replacing_an_existing_key_drops_duplicates(
    tmp_path: Path,
) -> None:
    env_path = tmp_path / ".env"
    env_path.write_bytes(
        b"TWITCH_CLIENT_ID=old\nTWITCH_CLIENT_ID=duplicate\nAUTOCLIPPER_LOG_LEVEL=info\n"
    )

    save_env_values({"TWITCH_CLIENT_ID": "new"}, env_path)

    assert env_path.read_text(encoding="utf-8") == (
        "TWITCH_CLIENT_ID=new\nAUTOCLIPPER_LOG_LEVEL=info\n"
    )


def test_save_env_values_removes_a_utf8_bom(tmp_path: Path) -> None:
    env_path = tmp_path / ".env"
    env_path.write_bytes(b"\xef\xbb\xbfAUTOCLIPPER_LOG_LEVEL=info\n")

    save_env_values({"AUTOCLIPPER_LOG_LEVEL": "debug"}, env_path)

    assert env_path.read_bytes() == b"AUTOCLIPPER_LOG_LEVEL=debug\n"


def test_save_env_values_rejects_an_invalid_setting_name(tmp_path: Path) -> None:
    env_path = tmp_path / ".env"

    with pytest.raises(ValueError, match=r"BAD NAME must be letters, digits"):
        save_env_values({"BAD NAME": "value"}, env_path)

    assert not env_path.exists()


def test_save_env_values_refuses_to_rewrite_an_unparseable_file(tmp_path: Path) -> None:
    env_path = tmp_path / ".env"
    original = b'TWITCH_CLIENT_ID="unterminated\n'
    env_path.write_bytes(original)

    with pytest.raises(ConfigError, match="can't be parsed"):
        save_env_values({"TWITCH_CLIENT_ID": "abc"}, env_path)

    assert env_path.read_bytes() == original
    assert [p.name for p in tmp_path.iterdir()] == [".env"]
