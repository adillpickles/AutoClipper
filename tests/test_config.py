"""Tests for autoclipper.config.

The autouse fixture in conftest.py runs each test in an empty working directory (``tmp_path``)
with no AutoClipper variables in the environment, so a test that writes ``tmp_path / ".env"``
controls exactly what `get_settings` sees.
"""

import ast
import sys
from pathlib import Path

import pytest
from pydantic import SecretStr, ValidationError

from autoclipper.config import (
    ENV_FILE,
    ConfigError,
    MissingSettingError,
    Settings,
    TwitchCredentials,
    get_settings,
    save_env_values,
    twitch_keys_in_environment,
)

REPO_ROOT = Path(__file__).resolve().parents[1]
ENV_EXAMPLE = REPO_ROOT / ".env.example"
PACKAGE_DIR = REPO_ROOT / "src" / "autoclipper"
BACKSLASH = "\\"

# Obviously fake values that are easy to search for in output.
FAKE_CLIENT_ID = "fake-client-id-4f1d"
FAKE_CLIENT_SECRET = "fake-client-secret-9b2e"
FAKE_SALT = "fake-salt-c7a0"

windows_only = pytest.mark.skipif(sys.platform != "win32", reason="Windows path semantics")


def write_env_file(directory: Path, text: str, *, encoding: str = "utf-8") -> None:
    (directory / ".env").write_text(text, encoding=encoding)


def set_all_secrets(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TWITCH_CLIENT_ID", FAKE_CLIENT_ID)
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", FAKE_CLIENT_SECRET)
    monkeypatch.setenv("AUTOCLIPPER_CHAT_HASH_SALT", FAKE_SALT)


def env_example_names() -> set[str]:
    names: set[str] = set()
    for line in ENV_EXAMPLE.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith("#"):
            names.add(stripped.partition("=")[0].strip())
    return names


# --- Defaults and sources ------------------------------------------------------------------


def test_defaults_without_environment_or_env_file(tmp_path: Path) -> None:
    settings = get_settings()

    assert settings.twitch_client_id is None
    assert settings.twitch_client_secret is None
    assert settings.chat_hash_salt is None
    assert settings.log_level == "INFO"
    assert settings.data_dir == tmp_path / "data"
    assert settings.artifacts_dir == tmp_path / "artifacts"
    assert settings.audio_events_top_k == 100
    assert settings.speech_top_n == 50


def test_every_env_example_variable_is_a_setting() -> None:
    aliases = {
        alias
        for field in Settings.model_fields.values()
        if isinstance(alias := field.validation_alias, str)
    }

    assert len(aliases) == len(Settings.model_fields)  # one variable name per field
    assert env_example_names() == aliases


def test_a_copy_of_env_example_gives_the_defaults(tmp_path: Path) -> None:
    defaults = get_settings().model_dump()
    get_settings.cache_clear()
    (tmp_path / ".env").write_bytes(ENV_EXAMPLE.read_bytes())

    assert get_settings().model_dump() == defaults


def test_environment_variables_set_every_field(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    set_all_secrets(monkeypatch)
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(tmp_path / "custom-data"))
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(tmp_path / "custom-artifacts"))
    monkeypatch.setenv("AUTOCLIPPER_LOG_LEVEL", "DEBUG")
    monkeypatch.setenv("AUTOCLIPPER_EXPORT_REGION", "0.25,0,0.5,1")

    settings = get_settings()

    assert settings.require_twitch_credentials() == TwitchCredentials(
        client_id=SecretStr(FAKE_CLIENT_ID), client_secret=SecretStr(FAKE_CLIENT_SECRET)
    )
    assert settings.require_chat_hash_salt().get_secret_value() == FAKE_SALT
    assert settings.data_dir == tmp_path / "custom-data"
    assert settings.artifacts_dir == tmp_path / "custom-artifacts"
    assert settings.log_level == "DEBUG"
    assert settings.export_region == (0.25, 0.0, 0.5, 1.0)


def test_env_file_in_the_working_directory_is_read(tmp_path: Path) -> None:
    write_env_file(
        tmp_path,
        f"TWITCH_CLIENT_ID={FAKE_CLIENT_ID}\n"
        f"TWITCH_CLIENT_SECRET={FAKE_CLIENT_SECRET}\n"
        "AUTOCLIPPER_DATA_DIR=from-env-file\n"
        "AUTOCLIPPER_LOG_LEVEL=WARNING\n",
    )

    settings = get_settings()

    assert settings.require_twitch_credentials().client_id.get_secret_value() == FAKE_CLIENT_ID
    assert settings.data_dir == tmp_path / "from-env-file"
    assert settings.log_level == "WARNING"


def test_environment_variable_beats_env_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_env_file(tmp_path, "AUTOCLIPPER_LOG_LEVEL=WARNING\n")
    monkeypatch.setenv("AUTOCLIPPER_LOG_LEVEL", "ERROR")

    assert get_settings().log_level == "ERROR"


def test_env_file_in_a_parent_directory_is_not_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_env_file(tmp_path, "AUTOCLIPPER_LOG_LEVEL=ERROR\n")
    subdirectory = tmp_path / "sub"
    subdirectory.mkdir()
    monkeypatch.chdir(subdirectory)

    assert get_settings().log_level == "INFO"


def test_env_file_with_a_byte_order_mark_is_read(tmp_path: Path) -> None:
    # Windows PowerShell 5.1 writes UTF-8 files with a BOM; it must not hide the first variable.
    write_env_file(tmp_path, "AUTOCLIPPER_LOG_LEVEL=DEBUG\n", encoding="utf-8-sig")

    assert get_settings().log_level == "DEBUG"


def test_variable_names_in_env_file_are_case_insensitive(tmp_path: Path) -> None:
    write_env_file(tmp_path, "autoclipper_log_level=ERROR\n")

    assert get_settings().log_level == "ERROR"


@pytest.mark.parametrize("name", ["DATA_DIR", "LOG_LEVEL", "CHAT_HASH_SALT", "data_dir"])
def test_variables_without_the_full_name_are_ignored(
    monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    # Generic names like LOG_LEVEL belong to other programs and must not leak into settings.
    monkeypatch.setenv(name, "ERROR")

    settings = get_settings()

    assert settings.log_level == "INFO"
    assert settings.chat_hash_salt is None
    assert settings.data_dir.name == "data"


def test_settings_are_immutable() -> None:
    settings = get_settings()

    with pytest.raises(ValidationError):
        settings.log_level = "DEBUG"


def test_loading_creates_no_directories(tmp_path: Path) -> None:
    get_settings()

    assert list(tmp_path.iterdir()) == []


# --- Empty values ----------------------------------------------------------------------------


def test_empty_values_in_env_file_mean_unset(tmp_path: Path) -> None:
    write_env_file(
        tmp_path,
        'TWITCH_CLIENT_ID=\nTWITCH_CLIENT_SECRET=""\n'
        "AUTOCLIPPER_CHAT_HASH_SALT=''\nAUTOCLIPPER_DATA_DIR=\nAUTOCLIPPER_LOG_LEVEL=\n",
    )

    settings = get_settings()

    assert settings.twitch_client_id is None
    assert settings.twitch_client_secret is None
    assert settings.chat_hash_salt is None
    assert settings.data_dir == tmp_path / "data"
    assert settings.log_level == "INFO"


@pytest.mark.parametrize("value", ["", "   ", "\t"])
def test_empty_or_blank_secrets_in_environment_mean_unset(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    for name in ("TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET", "AUTOCLIPPER_CHAT_HASH_SALT"):
        monkeypatch.setenv(name, value)

    settings = get_settings()

    assert settings.twitch_client_id is None
    assert settings.twitch_client_secret is None
    assert settings.chat_hash_salt is None


def test_secret_values_are_kept_verbatim(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AUTOCLIPPER_CHAT_HASH_SALT", " padded salt ")

    assert get_settings().require_chat_hash_salt().get_secret_value() == " padded salt "


def test_blank_directory_is_rejected(tmp_path: Path) -> None:
    write_env_file(tmp_path, 'AUTOCLIPPER_DATA_DIR="   "\n')

    with pytest.raises(ConfigError, match=r"AUTOCLIPPER_DATA_DIR: must be a directory path"):
        get_settings()


# --- Paths -----------------------------------------------------------------------------------


def test_relative_directories_resolve_against_the_working_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", "./nested/data")
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", "../shared-artifacts")

    settings = get_settings()

    assert settings.data_dir.is_absolute()
    assert settings.data_dir == tmp_path / "nested" / "data"
    assert settings.artifacts_dir == tmp_path / ".." / "shared-artifacts"


def test_directories_stay_fixed_when_the_working_directory_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = get_settings()
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)

    assert get_settings() is settings
    assert settings.data_dir == tmp_path / "data"


def test_path_with_spaces_is_kept(tmp_path: Path) -> None:
    write_env_file(tmp_path, "AUTOCLIPPER_DATA_DIR=my clips/raw data\n")

    assert get_settings().data_dir == tmp_path / "my clips" / "raw data"


def test_home_directory_is_expanded(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))  # POSIX
    monkeypatch.setenv("USERPROFILE", str(home))  # Windows
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", "~/autoclipper-data")

    assert get_settings().data_dir == home / "autoclipper-data"


@windows_only
@pytest.mark.parametrize(
    ("line", "expected"),
    [
        pytest.param(
            f"AUTOCLIPPER_DATA_DIR=C:{BACKSLASH}data{BACKSLASH}autoclipper",
            Path("C:/data/autoclipper"),
            id="backslashes-unquoted",
        ),
        pytest.param(
            f"AUTOCLIPPER_DATA_DIR='D:{BACKSLASH}My Data{BACKSLASH}new clips'",
            Path("D:/My Data/new clips"),
            id="backslashes-and-spaces-single-quoted",
        ),
        pytest.param(
            "AUTOCLIPPER_DATA_DIR=C:/Users/someone/AutoClipper Data",
            Path("C:/Users/someone/AutoClipper Data"),
            id="forward-slashes-with-spaces",
        ),
        pytest.param(
            f'AUTOCLIPPER_DATA_DIR="E:{BACKSLASH}{BACKSLASH}clips"',
            Path("E:/clips"),
            id="escaped-backslash-double-quoted",
        ),
        pytest.param(
            f"AUTOCLIPPER_DATA_DIR={BACKSLASH * 2}server{BACKSLASH}share{BACKSLASH}data",
            Path("//server/share/data"),
            id="unc-share",
        ),
        pytest.param(
            "AUTOCLIPPER_DATA_DIR=//server/share/data",
            Path("//server/share/data"),
            id="unc-share-forward-slashes",
        ),
        pytest.param(
            f'AUTOCLIPPER_DATA_DIR="{BACKSLASH * 4}server{BACKSLASH * 2}share"',
            Path("//server/share"),
            id="unc-share-escaped-double-quoted",
        ),
    ],
)
def test_windows_paths_in_env_file_are_kept_exactly(
    tmp_path: Path, line: str, expected: Path
) -> None:
    write_env_file(tmp_path, line + "\n")

    data_dir = get_settings().data_dir

    assert data_dir.is_absolute()
    assert data_dir == expected


@windows_only
def test_windows_path_from_environment_is_kept_exactly(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", f"C:{BACKSLASH}data{BACKSLASH}artifacts")

    assert str(get_settings().artifacts_dir) == f"C:{BACKSLASH}data{BACKSLASH}artifacts"


@windows_only
@pytest.mark.parametrize(
    "value",
    [
        pytest.param(
            f"'{BACKSLASH * 2}synthetic-host{BACKSLASH}pool-share{BACKSLASH}data'",
            id="unc-share-single-quoted",
        ),
        pytest.param(
            f'"{BACKSLASH * 2}synthetic-host{BACKSLASH}pool-share{BACKSLASH}data"',
            id="unc-share-double-quoted",
        ),
        pytest.param(f"{BACKSLASH}pool-share{BACKSLASH}data", id="leading-backslash"),
        pytest.param("/pool-share/data", id="leading-slash"),
    ],
)
def test_windows_path_without_a_drive_letter_is_rejected(tmp_path: Path, value: str) -> None:
    # Regression test: inside quotes python-dotenv decodes "\\" to "\", so a quoted network path
    # became "\synthetic-host\pool-share\data" and was silently placed on the current drive.
    write_env_file(tmp_path, f"AUTOCLIPPER_DATA_DIR={value}\n")

    with pytest.raises(ConfigError, match="no drive letter") as excinfo:
        get_settings()

    assert "AUTOCLIPPER_DATA_DIR" in str(excinfo.value)
    assert "pool-share" not in str(excinfo.value)


@pytest.mark.parametrize("escape", ["n", "t", "r", "a", "b", "f", "v"])
def test_double_quoted_backslash_escape_in_a_path_is_rejected(tmp_path: Path, escape: str) -> None:
    # python-dotenv decodes "\n" and friends inside double quotes, so "C:\new" would silently
    # become "C:" + newline + "ew". The error explains how to quote the path instead.
    write_env_file(tmp_path, f'AUTOCLIPPER_DATA_DIR="C:{BACKSLASH}{escape}ew data"\n')

    with pytest.raises(ConfigError, match="control character") as excinfo:
        get_settings()

    assert "without quotes" in str(excinfo.value)
    assert "AUTOCLIPPER_DATA_DIR" in str(excinfo.value)


@pytest.mark.parametrize(
    "line",
    [
        pytest.param('AUTOCLIPPER_DATA_DIR="D:/expected-data', id="unterminated-double-quote"),
        pytest.param("AUTOCLIPPER_DATA_DIR='D:/expected-data", id="unterminated-single-quote"),
        pytest.param(f'TWITCH_CLIENT_SECRET="{FAKE_CLIENT_SECRET}', id="secret-line"),
    ],
)
def test_unparseable_env_file_line_is_rejected_without_showing_it(
    tmp_path: Path, line: str
) -> None:
    # Regression test: python-dotenv only logs a warning and drops such a line, so the command
    # used to run with the default instead of the value the user wrote.
    write_env_file(tmp_path, f"AUTOCLIPPER_LOG_LEVEL=DEBUG\n{line}\n")

    with pytest.raises(ConfigError, match=r"can't be parsed \(line 2\)") as excinfo:
        get_settings()

    assert "expected-data" not in str(excinfo.value)
    assert FAKE_CLIENT_SECRET not in str(excinfo.value)


def test_env_file_that_is_not_utf8_is_rejected(tmp_path: Path) -> None:
    # Regression test: this used to escape as a bare UnicodeDecodeError.
    write_env_file(tmp_path, "AUTOCLIPPER_DATA_DIR=D:/café\n", encoding="cp1252")

    with pytest.raises(ConfigError, match="not valid UTF-8"):
        get_settings()


def test_unreadable_env_file_is_a_config_error(tmp_path: Path) -> None:
    (tmp_path / ".env").mkdir()

    with pytest.raises(ConfigError, match="can't read"):
        get_settings()


# --- Log level -------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("value", "expected"),
    [("DEBUG", "DEBUG"), ("info", "INFO"), (" Warning ", "WARNING"), ("critical", "CRITICAL")],
)
def test_log_level_accepts_level_names_in_any_case(
    monkeypatch: pytest.MonkeyPatch, value: str, expected: str
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_LOG_LEVEL", value)

    assert get_settings().log_level == expected


@pytest.mark.parametrize("value", ["VERBOSE", "WARN", "10", "NOTSET"])
def test_invalid_log_level_is_rejected_with_the_allowed_values(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_LOG_LEVEL", value)

    with pytest.raises(ConfigError) as excinfo:
        get_settings()

    message = str(excinfo.value)
    assert "AUTOCLIPPER_LOG_LEVEL" in message
    assert "'DEBUG', 'INFO', 'WARNING', 'ERROR' or 'CRITICAL'" in message
    assert ".env.example" in message


# --- Errors never show values -----------------------------------------------------------------


def test_unknown_variable_in_env_file_is_rejected_without_showing_its_value(
    tmp_path: Path,
) -> None:
    write_env_file(tmp_path, f"TWITCH_CLIENT_SECRETT={FAKE_CLIENT_SECRET}\n")

    with pytest.raises(ConfigError) as excinfo:
        get_settings()

    message = str(excinfo.value)
    assert "TWITCH_CLIENT_SECRETT: not an AutoClipper setting" in message
    assert FAKE_CLIENT_SECRET not in message
    # The pydantic error, which repeats the input value, is not chained into the traceback.
    assert excinfo.value.__cause__ is None
    assert excinfo.value.__suppress_context__


def test_invalid_settings_error_lists_every_problem(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_env_file(tmp_path, "AUTOCLIPPER_DATA_DIR='  '\nUNRELATED_SETTING=1\n")
    monkeypatch.setenv("AUTOCLIPPER_LOG_LEVEL", "LOUD")

    with pytest.raises(ConfigError) as excinfo:
        get_settings()

    message = str(excinfo.value)
    for name in ("AUTOCLIPPER_DATA_DIR", "AUTOCLIPPER_LOG_LEVEL", "UNRELATED_SETTING"):
        assert f"  {name}: " in message


# --- Secrets never print ---------------------------------------------------------------------


def test_secrets_are_hidden_in_every_rendering(monkeypatch: pytest.MonkeyPatch) -> None:
    set_all_secrets(monkeypatch)
    settings = get_settings()
    credentials = settings.require_twitch_credentials()

    renderings = [
        repr(settings),
        str(settings),
        f"{settings}",
        repr(settings.model_dump()),
        str(settings.model_dump(mode="json")),
        settings.model_dump_json(),
        repr(credentials),
        str(credentials),
        repr(settings.require_chat_hash_salt()),
    ]

    for text in renderings:
        for secret in (FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FAKE_SALT):
            assert secret not in text
    assert "**********" in repr(settings)


# --- Required settings -----------------------------------------------------------------------


def test_missing_twitch_credentials_raise_an_actionable_error() -> None:
    # Loading succeeded without them (credentials are optional until a Twitch call needs them).
    with pytest.raises(MissingSettingError) as excinfo:
        get_settings().require_twitch_credentials()

    error = excinfo.value
    assert isinstance(error, ConfigError)
    assert error.names == ("TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET")
    message = str(error)
    assert "TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are not set" in message
    assert ".env.example" in message
    assert "docs/development/setup.md" in message


@pytest.mark.parametrize(
    ("present", "missing"),
    [
        ("TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"),
        ("TWITCH_CLIENT_SECRET", "TWITCH_CLIENT_ID"),
    ],
)
def test_error_names_only_the_missing_credential(
    monkeypatch: pytest.MonkeyPatch, present: str, missing: str
) -> None:
    monkeypatch.setenv(present, "fake-value-0000")

    with pytest.raises(MissingSettingError) as excinfo:
        get_settings().require_twitch_credentials()

    assert excinfo.value.names == (missing,)
    assert str(excinfo.value).startswith(f"{missing} is not set")
    assert "fake-value-0000" not in str(excinfo.value)


def test_missing_salt_raises_an_actionable_error(tmp_path: Path) -> None:
    write_env_file(tmp_path, "AUTOCLIPPER_CHAT_HASH_SALT=\n")

    with pytest.raises(MissingSettingError) as excinfo:
        get_settings().require_chat_hash_salt()

    assert excinfo.value.names == ("AUTOCLIPPER_CHAT_HASH_SALT",)
    assert "Chat hash salt" in str(excinfo.value)


# --- Cache -----------------------------------------------------------------------------------


def test_get_settings_returns_the_cached_instance(monkeypatch: pytest.MonkeyPatch) -> None:
    first = get_settings()
    monkeypatch.setenv("AUTOCLIPPER_LOG_LEVEL", "ERROR")

    assert get_settings() is first
    assert get_settings().log_level == "INFO"


def test_cache_clear_makes_get_settings_read_again(monkeypatch: pytest.MonkeyPatch) -> None:
    first = get_settings()
    monkeypatch.setenv("AUTOCLIPPER_LOG_LEVEL", "ERROR")

    get_settings.cache_clear()

    assert get_settings() is not first
    assert get_settings().log_level == "ERROR"


def test_a_failed_load_is_not_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AUTOCLIPPER_LOG_LEVEL", "LOUD")
    with pytest.raises(ConfigError):
        get_settings()

    monkeypatch.setenv("AUTOCLIPPER_LOG_LEVEL", "DEBUG")

    assert get_settings().log_level == "DEBUG"


# --- Conventions §4 ---------------------------------------------------------------------------

_ENVIRONMENT_ACCESS = {"environ", "environb", "getenv", "getenvb", "putenv", "unsetenv"}


def _environment_access(source: str) -> list[str]:
    found: list[str] = []
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Attribute) and node.attr in _ENVIRONMENT_ACCESS:
            found.append(f"line {node.lineno}: .{node.attr}")
        elif isinstance(node, ast.ImportFrom) and node.module in {"os", "dotenv"}:
            found.append(f"line {node.lineno}: from {node.module} import ...")
        elif isinstance(node, ast.Import) and any(a.name == "dotenv" for a in node.names):
            found.append(f"line {node.lineno}: import dotenv")
    return found


def test_only_the_config_module_reads_the_environment() -> None:
    offenders = {
        str(path.relative_to(PACKAGE_DIR)): found
        for path in sorted(PACKAGE_DIR.rglob("*.py"))
        if path != PACKAGE_DIR / "config.py"
        and (found := _environment_access(path.read_text(encoding="utf-8")))
    }

    # docs/development/conventions.md §4: read settings through autoclipper.config.
    assert offenders == {}


def test_environment_access_check_detects_os_environ() -> None:
    assert _environment_access("import os\nx = os.environ['A']\n") == ["line 2: .environ"]
    assert _environment_access("from os import getenv\n") == ["line 1: from os import ..."]
    assert _environment_access("import dotenv\n") == ["line 1: import dotenv"]


def test_export_region_is_unset_by_default() -> None:
    assert get_settings().export_region is None


@pytest.mark.parametrize("value", [" 0.7 , 0.1 , 0.3 , 0.25 ", "0.7,0.1,0.3,0.25"])
def test_export_region_reads_four_fractions(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    monkeypatch.setenv("AUTOCLIPPER_EXPORT_REGION", value)

    assert get_settings().export_region == (0.7, 0.1, 0.3, 0.25)


@pytest.mark.parametrize(
    ("value", "problem"),
    [
        ("0.25,0,0.5", "four numbers"),
        ("a,b,c,d", "four numbers"),
        ("0,0,1.5,1", "between 0 and 1"),
        ("nan,0,0.5,1", "between 0 and 1"),
        ("0,0,0,1", "greater than 0"),
        ("0.6,0,0.5,1", "outside the frame"),
    ],
)
def test_invalid_export_region_is_a_config_error(
    monkeypatch: pytest.MonkeyPatch, value: str, problem: str
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_EXPORT_REGION", value)

    with pytest.raises(ConfigError, match=rf"AUTOCLIPPER_EXPORT_REGION: .*{problem}"):
        get_settings()


def test_whisper_model_defaults_to_base_and_can_be_set(monkeypatch: pytest.MonkeyPatch) -> None:
    assert get_settings().whisper_model == "base"

    get_settings.cache_clear()
    monkeypatch.setenv("AUTOCLIPPER_WHISPER_MODEL", "small")

    assert get_settings().whisper_model == "small"


def test_render_workers_default_to_unset_and_can_be_set(monkeypatch: pytest.MonkeyPatch) -> None:
    assert get_settings().render_workers is None

    get_settings.cache_clear()
    monkeypatch.setenv("AUTOCLIPPER_RENDER_WORKERS", "3")

    assert get_settings().render_workers == 3


@pytest.mark.parametrize("value", ["0", "9", "two"])
def test_invalid_render_workers_is_a_config_error(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_RENDER_WORKERS", value)

    with pytest.raises(ConfigError, match="AUTOCLIPPER_RENDER_WORKERS"):
        get_settings()


def test_analysis_workers_default_to_two_and_can_be_set(monkeypatch: pytest.MonkeyPatch) -> None:
    assert get_settings().analysis_workers == 2

    get_settings.cache_clear()
    monkeypatch.setenv("AUTOCLIPPER_ANALYSIS_WORKERS", "4")

    assert get_settings().analysis_workers == 4


@pytest.mark.parametrize("value", ["0", "5", "two"])
def test_invalid_analysis_workers_is_a_config_error(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_ANALYSIS_WORKERS", value)

    with pytest.raises(ConfigError, match="AUTOCLIPPER_ANALYSIS_WORKERS"):
        get_settings()


def test_empty_whisper_model_means_the_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AUTOCLIPPER_WHISPER_MODEL", "")

    assert get_settings().whisper_model == "base"


def test_cors_origins_parses_comma_separated_origins_and_strips_trailing_slash(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "AUTOCLIPPER_CORS_ORIGINS",
        " http://localhost:3000/ , https://app.example.com/ , ",
    )

    assert get_settings().cors_origins == ("http://localhost:3000", "https://app.example.com")


@pytest.mark.parametrize(
    "value",
    [
        pytest.param("localhost:3000", id="missing-scheme"),
        pytest.param("ftp://localhost:3000", id="non-http-scheme"),
        pytest.param("http://localhost:3000/api", id="contains-path"),
        pytest.param("http://localhost:3000,https://example.com/app", id="second-origin-has-path"),
    ],
)
def test_invalid_cors_origins_is_a_config_error(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_CORS_ORIGINS", value)

    with pytest.raises(ConfigError, match=r"AUTOCLIPPER_CORS_ORIGINS:.*comma-separated origins"):
        get_settings()


def test_tilde_path_raises_config_error_when_home_directory_is_unknown(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_expanduser = Path.expanduser

    def _fail_tilde_expanduser(self: Path) -> Path:
        if str(self).startswith("~"):
            raise RuntimeError("Could not determine home directory.")
        return real_expanduser(self)

    monkeypatch.setattr(Path, "expanduser", _fail_tilde_expanduser)
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", "~/autoclipper-data")

    with pytest.raises(ConfigError, match=r"AUTOCLIPPER_DATA_DIR:.*home directory is unknown"):
        get_settings()


def test_tool_path_settings_default_to_none_and_accept_overrides(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    defaults = get_settings()
    assert defaults.tools_dir is None
    assert defaults.ffmpeg_path is None
    assert defaults.ffprobe_path is None
    assert defaults.twitch_downloader_path is None

    get_settings.cache_clear()
    monkeypatch.setenv("AUTOCLIPPER_TOOLS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("AUTOCLIPPER_FFMPEG_PATH", str(tmp_path / "bin" / "ffmpeg"))
    monkeypatch.setenv("AUTOCLIPPER_FFPROBE_PATH", str(tmp_path / "bin" / "ffprobe"))
    monkeypatch.setenv("AUTOCLIPPER_TWITCH_DOWNLOADER_PATH", str(tmp_path / "bin" / "td"))

    overridden = get_settings()
    assert overridden.tools_dir == tmp_path / "managed"
    assert overridden.resolved_tools_dir() == tmp_path / "managed"
    assert overridden.ffmpeg_path == tmp_path / "bin" / "ffmpeg"
    assert overridden.ffprobe_path == tmp_path / "bin" / "ffprobe"
    assert overridden.twitch_downloader_path == tmp_path / "bin" / "td"


def test_default_tools_dir_follows_os_conventions(tmp_path: Path) -> None:
    from autoclipper.config import default_tools_dir

    home = tmp_path / "home"
    win_local = tmp_path / "LocalAppData"
    assert (
        default_tools_dir(platform="win32", env={"LOCALAPPDATA": str(win_local)}, home=home)
        == win_local / "AutoClipper" / "tools"
    )
    assert (
        default_tools_dir(platform="win32", env={}, home=home)
        == home / "AppData" / "Local" / "AutoClipper" / "tools"
    )
    assert (
        default_tools_dir(platform="darwin", env={}, home=home)
        == home / "Library" / "Application Support" / "AutoClipper" / "tools"
    )
    assert (
        default_tools_dir(platform="linux", env={"XDG_DATA_HOME": "/var/xdg"}, home=home)
        == Path("/var/xdg") / "autoclipper" / "tools"
    )
    assert (
        default_tools_dir(platform="linux", env={"XDG_DATA_HOME": "relative/xdg"}, home=home)
        == home / ".local" / "share" / "autoclipper" / "tools"
    )
    assert (
        default_tools_dir(platform="linux", env={}, home=home)
        == home / ".local" / "share" / "autoclipper" / "tools"
    )


# --- Saving values to .env (#355) ----------------------------------------------------------


def test_save_env_values_rewrites_and_appends_keeping_other_lines(tmp_path: Path) -> None:
    # Bytes, so Windows doesn't turn each \r\n into \r\r\n.
    (tmp_path / ".env").write_bytes(
        b"# comment\r\nTWITCH_CLIENT_ID=old\r\nAUTOCLIPPER_LOG_LEVEL=debug\r\nTWITCH_CLIENT_ID=dup"
    )
    save_env_values({"TWITCH_CLIENT_ID": "new1", "TWITCH_CLIENT_SECRET": "sec2"}, ENV_FILE)

    text = (tmp_path / ".env").read_bytes().decode("utf-8")
    assert text == (
        "# comment\r\nTWITCH_CLIENT_ID=new1\r\nAUTOCLIPPER_LOG_LEVEL=debug\r\n"
        "TWITCH_CLIENT_SECRET=sec2\n"
    )
    settings = get_settings()
    assert settings.twitch_client_id is not None
    assert settings.twitch_client_id.get_secret_value() == "new1"
    assert settings.log_level == "DEBUG"


def test_save_env_values_creates_the_file(tmp_path: Path) -> None:
    save_env_values({"TWITCH_CLIENT_ID": "abc"}, tmp_path / ".env")
    assert (tmp_path / ".env").read_text(encoding="utf-8") == "TWITCH_CLIENT_ID=abc\n"
    assert [p.name for p in tmp_path.iterdir()] == [".env"]


@pytest.mark.parametrize("value", ["", "a b", 'a"b', "a\nb", "a#b"])
def test_save_env_values_refuses_values_that_need_quoting(tmp_path: Path, value: str) -> None:
    with pytest.raises(ValueError, match="TWITCH_CLIENT_ID") as excinfo:
        save_env_values({"TWITCH_CLIENT_ID": value}, tmp_path / ".env")
    assert value not in str(excinfo.value) or not value
    assert not (tmp_path / ".env").exists()


def test_twitch_keys_in_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    assert not twitch_keys_in_environment()
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", "  ")
    assert not twitch_keys_in_environment()
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", FAKE_CLIENT_SECRET)
    assert twitch_keys_in_environment()


# --- Saving values to .env: what a save must not change or leak (#355 hardening) -----------

posix_only = pytest.mark.skipif(sys.platform == "win32", reason="POSIX file modes")


def test_save_env_values_keeps_blank_lines_indentation_and_export(tmp_path: Path) -> None:
    (tmp_path / ".env").write_bytes(
        b"# Twitch keys\n"
        b"\n"
        b"  export TWITCH_CLIENT_ID=old\n"
        b"\n"
        b"TWITCH_CLIENT_SECRET=\n"
        b"\n"
        b"# tail\n"
        b"AUTOCLIPPER_LOG_LEVEL=debug\n"
        b"\n"
        b"TWITCH_CLIENT_ID=dup\n"
        b"# end\n"
    )
    save_env_values({"TWITCH_CLIENT_ID": "new1", "TWITCH_CLIENT_SECRET": "sec2"}, ENV_FILE)

    assert (tmp_path / ".env").read_bytes() == (
        b"# Twitch keys\n"
        b"\n"
        b"  export TWITCH_CLIENT_ID=new1\n"
        b"\n"
        b"TWITCH_CLIENT_SECRET=sec2\n"
        b"\n"
        b"# tail\n"
        b"AUTOCLIPPER_LOG_LEVEL=debug\n"
        b"\n"
        # The duplicate's line goes (the last one would win); the blank line above it stays.
        b"# end\n"
    )
    settings = get_settings()
    assert settings.twitch_client_id is not None
    assert settings.twitch_client_id.get_secret_value() == "new1"
    assert settings.twitch_client_secret is not None
    assert settings.twitch_client_secret.get_secret_value() == "sec2"


def test_save_env_values_keeps_blank_lines_with_crlf_endings(tmp_path: Path) -> None:
    (tmp_path / ".env").write_bytes(b"# keys\r\n\r\nTWITCH_CLIENT_ID=old\r\n\r\n# end\r\n")
    save_env_values({"TWITCH_CLIENT_ID": "new1"}, ENV_FILE)
    assert (tmp_path / ".env").read_bytes() == (
        b"# keys\r\n\r\nTWITCH_CLIENT_ID=new1\r\n\r\n# end\r\n"
    )


def test_save_env_values_replaces_a_quoted_multi_line_value(tmp_path: Path) -> None:
    (tmp_path / ".env").write_bytes(
        b'TWITCH_CLIENT_ID="line one\nline two"\nAUTOCLIPPER_LOG_LEVEL=debug\n'
    )
    save_env_values({"TWITCH_CLIENT_ID": "new1"}, ENV_FILE)
    assert (tmp_path / ".env").read_bytes() == (
        b"TWITCH_CLIENT_ID=new1\nAUTOCLIPPER_LOG_LEVEL=debug\n"
    )


def test_save_env_values_drops_a_byte_order_mark(tmp_path: Path) -> None:
    (tmp_path / ".env").write_bytes(b"\xef\xbb\xbfAUTOCLIPPER_LOG_LEVEL=debug\n")
    save_env_values({"TWITCH_CLIENT_ID": "abc"}, ENV_FILE)
    assert (tmp_path / ".env").read_bytes() == (
        b"AUTOCLIPPER_LOG_LEVEL=debug\nTWITCH_CLIENT_ID=abc\n"
    )


@pytest.mark.parametrize(
    "value", ["a=b", "a'b", "a\rb", "a\\b", "a$b", "a`b", "a;b", "\uff41bc", " abc", "abc\n"]
)
def test_save_env_values_refuses_values_a_dotenv_file_would_misread(
    tmp_path: Path, value: str
) -> None:
    (tmp_path / ".env").write_bytes(b"AUTOCLIPPER_LOG_LEVEL=debug\n")
    with pytest.raises(ValueError, match="TWITCH_CLIENT_SECRET") as excinfo:
        save_env_values({"TWITCH_CLIENT_ID": "fine", "TWITCH_CLIENT_SECRET": value}, ENV_FILE)
    assert value not in str(excinfo.value)
    # Nothing was written, not even the value that was fine.
    assert (tmp_path / ".env").read_bytes() == b"AUTOCLIPPER_LOG_LEVEL=debug\n"
    assert [p.name for p in tmp_path.iterdir()] == [".env"]


@pytest.mark.parametrize("name", ["", "BAD NAME", "A=B", "A\nB", "#A"])
def test_save_env_values_refuses_names_that_arent_plain(tmp_path: Path, name: str) -> None:
    with pytest.raises(ValueError, match="must be letters, digits"):
        save_env_values({name: "value"}, tmp_path / ".env")
    assert not (tmp_path / ".env").exists()


def test_save_env_values_leaves_an_unreadable_file_alone(tmp_path: Path) -> None:
    broken = b"AUTOCLIPPER_LOG_LEVEL='unbalanced\n"
    (tmp_path / ".env").write_bytes(broken)
    with pytest.raises(ConfigError) as excinfo:
        save_env_values({"TWITCH_CLIENT_ID": FAKE_CLIENT_ID}, ENV_FILE)
    assert FAKE_CLIENT_ID not in str(excinfo.value)
    assert (tmp_path / ".env").read_bytes() == broken
    assert [p.name for p in tmp_path.iterdir()] == [".env"]


def test_save_env_values_keeps_the_old_file_when_the_swap_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = b"# mine\nTWITCH_CLIENT_ID=old\n"
    (tmp_path / ".env").write_bytes(original)

    def refuse(_src: Path, _dst: Path) -> None:
        raise OSError("disk full")

    monkeypatch.setattr("autoclipper.config.replace_with_retry", refuse)
    with pytest.raises(OSError, match="disk full"):
        save_env_values({"TWITCH_CLIENT_ID": "new1"}, ENV_FILE)

    assert (tmp_path / ".env").read_bytes() == original
    # The half-finished copy, which holds the new value, is gone too.
    assert [p.name for p in tmp_path.iterdir()] == [".env"]


def test_save_env_values_closes_the_temporary_file_when_wrapping_it_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os

    from autoclipper import config

    original = b"# mine\nTWITCH_CLIENT_ID=old\n"
    (tmp_path / ".env").write_bytes(original)
    fds: list[int] = []
    real_mkstemp = config.tempfile.mkstemp

    def mkstemp(
        suffix: str | None = None, prefix: str | None = None, dir: str | Path | None = None
    ) -> tuple[int, str]:
        fd, name = real_mkstemp(suffix=suffix, prefix=prefix, dir=dir)
        fds.append(fd)
        return fd, name

    def refuse(*_args: object, **_kwargs: object) -> None:
        raise OSError("boom")

    monkeypatch.setattr(config.tempfile, "mkstemp", mkstemp)
    monkeypatch.setattr(config.os, "fdopen", refuse)
    with pytest.raises(OSError, match="boom"):
        save_env_values({"TWITCH_CLIENT_ID": "new1"}, ENV_FILE)

    assert (tmp_path / ".env").read_bytes() == original
    assert [p.name for p in tmp_path.iterdir()] == [".env"]
    assert len(fds) == 1
    with pytest.raises(OSError, match=r"(?i)bad file descriptor|handle is invalid"):
        os.fstat(fds[0])


def test_save_env_values_reaches_the_disk_before_the_swap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os

    from autoclipper import config

    events: list[str] = []
    real_fsync, real_replace = os.fsync, config.replace_with_retry

    def fsync(fd: int) -> None:
        events.append("fsync")
        real_fsync(fd)

    def replace(src: Path, dst: Path) -> None:
        events.append("replace")
        real_replace(src, dst)

    monkeypatch.setattr(os, "fsync", fsync)
    monkeypatch.setattr(config, "replace_with_retry", replace)
    save_env_values({"TWITCH_CLIENT_ID": "abc"}, tmp_path / ".env")

    # A power cut right after the swap must not leave an empty .env.
    assert events == ["fsync", "replace"]


def _windows_acl_lines(path: Path) -> list[str]:
    """The access entries `icacls` lists for `path`, e.g. ``PC\\me:(F)``."""
    import subprocess

    listing = subprocess.run(
        ["icacls", str(path)], capture_output=True, text=True, check=True
    ).stdout
    return [line.replace(str(path), "").strip() for line in listing.splitlines() if ":(" in line]


@windows_only
@pytest.mark.parametrize("existing", [False, True])
def test_save_env_values_file_is_for_its_owner_only_on_windows(
    tmp_path: Path, existing: bool
) -> None:
    import subprocess

    folder = tmp_path / "appdata"
    folder.mkdir()
    # The folder lets every user of the PC read the files in it: that is what must not stick.
    everyone_reads = "*S-1-5-32-545:(OI)(CI)(R)"  # the Users group, in any language
    subprocess.run(
        ["icacls", str(folder), "/grant", everyone_reads], capture_output=True, check=True
    )
    ordinary = folder / "ordinary.txt"
    ordinary.touch()
    assert any(line.endswith("(R)") for line in _windows_acl_lines(ordinary))
    ordinary.unlink()
    env_file = folder / ".env"
    if existing:
        env_file.write_bytes(b"AUTOCLIPPER_LOG_LEVEL=debug\n")

    save_env_values({"TWITCH_CLIENT_SECRET": FAKE_CLIENT_SECRET}, env_file)

    entries = _windows_acl_lines(env_file)
    assert len(entries) == 1, entries
    assert "(I)" not in entries[0]  # not inherited from the folder
    assert entries[0].endswith(":(F)")
    assert FAKE_CLIENT_SECRET in env_file.read_text(encoding="utf-8")  # still ours to read
    # A second save keeps it that way.
    save_env_values({"TWITCH_CLIENT_ID": FAKE_CLIENT_ID}, env_file)
    assert _windows_acl_lines(env_file) == entries
    assert [p.name for p in folder.iterdir()] == [".env"]


@posix_only
@pytest.mark.parametrize("existing_mode", [None, 0o644, 0o600])
def test_save_env_values_file_is_for_its_owner_only_on_posix(
    tmp_path: Path, existing_mode: int | None
) -> None:
    import os
    import stat

    env_file = tmp_path / ".env"
    if existing_mode is not None:
        env_file.write_bytes(b"AUTOCLIPPER_LOG_LEVEL=debug\n")
        env_file.chmod(existing_mode)
    previous = os.umask(0)  # even a wide-open umask must not widen the file
    try:
        save_env_values({"TWITCH_CLIENT_SECRET": FAKE_CLIENT_SECRET}, env_file)
    finally:
        os.umask(previous)

    assert stat.S_IMODE(env_file.stat().st_mode) == 0o600


@posix_only
def test_save_env_values_ignores_a_stale_temporary_file_with_loose_permissions(
    tmp_path: Path,
) -> None:
    import os
    import stat

    env_file = tmp_path / ".env"
    # What a crashed earlier save (of this process id) could have left behind.
    stale = tmp_path / f".{env_file.name}.{os.getpid()}.tmp"
    stale.write_bytes(b"old")
    stale.chmod(0o666)

    save_env_values({"TWITCH_CLIENT_SECRET": FAKE_CLIENT_SECRET}, env_file)

    assert stat.S_IMODE(env_file.stat().st_mode) == 0o600


def test_save_env_values_still_saves_where_the_file_cant_be_made_private(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    # A drive without access lists (FAT, some network shares): Windows refuses to set one.
    def refuse(path: Path) -> None:
        raise OSError(1, f"not supported: {path}")

    monkeypatch.setattr("autoclipper.config._restrict_to_current_user", refuse)
    with caplog.at_level("WARNING", logger="autoclipper.config"):
        save_env_values({"TWITCH_CLIENT_SECRET": FAKE_CLIENT_SECRET}, tmp_path / ".env")

    assert (tmp_path / ".env").read_text(encoding="utf-8") == (
        f"TWITCH_CLIENT_SECRET={FAKE_CLIENT_SECRET}\n"
    )
    assert "couldn't make the settings file private" in caplog.text
    # Neither the secret nor where the file lives is logged.
    assert FAKE_CLIENT_SECRET not in caplog.text
    assert str(tmp_path) not in caplog.text


@pytest.mark.parametrize("value", ["a\x00b", "a\tb", "a\x1fb", "a\x7fb", "abc "])
def test_save_env_values_refuses_control_chars_and_trailing_spaces(
    tmp_path: Path, value: str
) -> None:
    with pytest.raises(ValueError, match="TWITCH_CLIENT_SECRET") as excinfo:
        save_env_values({"TWITCH_CLIENT_SECRET": value}, tmp_path / ".env")
    assert value not in str(excinfo.value)
    assert not (tmp_path / ".env").exists()


def test_save_env_values_missing_parent_directory_raises_without_creating_it(
    tmp_path: Path,
) -> None:
    missing = tmp_path / "does-not-exist" / ".env"
    with pytest.raises(FileNotFoundError):
        save_env_values({"TWITCH_CLIENT_ID": "abc"}, missing)
    assert not missing.parent.exists()


def test_save_env_values_rewrites_and_drops_case_insensitive_duplicates(tmp_path: Path) -> None:
    # get_settings() reads .env case-insensitively, so a later lowercase entry would override
    # an uppercase line rewritten in place.
    (tmp_path / ".env").write_bytes(
        b"# keys\nTWITCH_CLIENT_ID=old1\nAUTOCLIPPER_LOG_LEVEL=debug\ntwitch_client_id=old2\n"
    )
    save_env_values({"TWITCH_CLIENT_ID": "new1"}, ENV_FILE)

    assert (tmp_path / ".env").read_bytes() == (
        b"# keys\nTWITCH_CLIENT_ID=new1\nAUTOCLIPPER_LOG_LEVEL=debug\n"
    )
    settings = get_settings()
    assert settings.twitch_client_id is not None
    assert settings.twitch_client_id.get_secret_value() == "new1"


def test_save_env_values_refuses_conflicting_case_keys_in_one_call(tmp_path: Path) -> None:
    original = b"AUTOCLIPPER_LOG_LEVEL=debug\n"
    (tmp_path / ".env").write_bytes(original)
    with pytest.raises(ValueError, match="more than once"):
        save_env_values({"TWITCH_CLIENT_ID": "one", "twitch_client_id": "two"}, ENV_FILE)
    assert (tmp_path / ".env").read_bytes() == original


def test_twitch_keys_in_environment_is_case_insensitive(monkeypatch: pytest.MonkeyPatch) -> None:
    # Simulate a case-sensitive POSIX environment where lowercase keys still win in Settings().
    monkeypatch.setattr("autoclipper.config.os.environ", {"twitch_client_id": FAKE_CLIENT_ID})
    assert twitch_keys_in_environment()
