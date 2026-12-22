"""AutoClipper's settings, read from environment variables and a ``.env`` file.

This is the only module that reads the environment (docs/development/conventions.md §4). Entry
points (CLI commands, later the API app) call `get_settings()`. Library functions take the values
they need (a directory, `TwitchCredentials`, the hash salt) as parameters, so tests can pass them
in directly.

Each setting is looked up in this order, and the first source that has a value wins:

1. The process environment.
2. The ``.env`` file in the current working directory. Parent directories are not searched, so
   run ``autoclipper`` from the directory that holds your ``.env`` (normally the repository root).
3. The defaults on `Settings`.

An empty value counts as unset, so the blank ``TWITCH_CLIENT_ID=`` lines copied from
``.env.example`` mean "no credential", not an empty one. Settings are read once per process:
`get_settings()` caches its result, and tests reset it with ``get_settings.cache_clear()``.
"""

import contextlib
import functools
import io
import logging
import os
import re
import sys
import tempfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Final, Literal

from dotenv.parser import parse_stream
from pydantic import Field, SecretStr, ValidationError, ValidationInfo, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

from autoclipper.fsutil import replace_with_retry

log = logging.getLogger(__name__)

LogLevel = Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]
"""The values ``AUTOCLIPPER_LOG_LEVEL`` accepts, in any letter case."""

# The most renders `autoclipper serve` may run at once (#243); each is an FFmpeg encode with its
# own threads.
MAX_RENDER_WORKERS: Final = 8
# How many VODs `autoclipper serve` analyzes at once (#262). Analysis is mostly waiting on
# downloads, so two overlap well on a laptop; more mostly compete for the same connection.
DEFAULT_ANALYSIS_WORKERS: Final = 2
MAX_ANALYSIS_WORKERS: Final = 4

ENV_FILE: Final = Path(".env")
"""The dotenv file `get_settings()` reads, relative to the current working directory."""

DEFAULT_CORS_ORIGINS: Final = ("http://localhost:3000", "http://127.0.0.1:3000")
"""Browser origins allowed by default: the local Next.js dev server."""

_SETUP_DOCS: Final = "docs/development/setup.md"


def default_tools_dir(
    *,
    platform: str | None = None,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
) -> Path:
    """Return the OS-specific per-user managed tools folder for AutoClipper.

    This lives in `autoclipper.config` because it reads ``LOCALAPPDATA`` (Windows) and
    ``XDG_DATA_HOME`` (Linux) from the process environment (docs/development/conventions.md §4).
    Never creates the directory.

    Locations:
    - Windows: ``%LOCALAPPDATA%/AutoClipper/tools`` (fallback ``~/AppData/Local/AutoClipper/tools``)
    - macOS: ``~/Library/Application Support/AutoClipper/tools``
    - Linux / other POSIX: ``$XDG_DATA_HOME/autoclipper/tools`` when ``XDG_DATA_HOME`` is absolute,
      otherwise ``~/.local/share/autoclipper/tools``
    """
    plat = sys.platform if platform is None else platform
    environ = os.environ if env is None else env

    def _resolve_home() -> Path:
        return Path.home() if home is None else home

    if plat == "win32":
        local_app_data = environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            return Path(local_app_data).expanduser().absolute() / "AutoClipper" / "tools"
        return _resolve_home() / "AppData" / "Local" / "AutoClipper" / "tools"

    if plat == "darwin":
        return _resolve_home() / "Library" / "Application Support" / "AutoClipper" / "tools"

    xdg_data_home = environ.get("XDG_DATA_HOME", "").strip()
    if xdg_data_home and xdg_data_home.startswith("/"):
        return Path(xdg_data_home) / "autoclipper" / "tools"
    return _resolve_home() / ".local" / "share" / "autoclipper" / "tools"


class ConfigError(Exception):
    """The settings are invalid, or a setting that an operation needs is missing.

    Messages name the environment variables involved but never their values, which may be
    secrets.
    """


class MissingSettingError(ConfigError):
    """A setting that the requested operation needs is unset or blank.

    Attributes:
        names: The environment variables that need a value, e.g. ``("TWITCH_CLIENT_ID",)``.
    """

    def __init__(self, names: Sequence[str], *, needed_for: str, docs: str) -> None:
        self.names: tuple[str, ...] = tuple(names)
        verb, pronoun = ("is", "it") if len(self.names) == 1 else ("are", "them")
        super().__init__(
            f"{' and '.join(self.names)} {verb} not set, but {needed_for} needs {pronoun}. Set "
            f"{pronoun} in the environment or in the .env file in the directory you run "
            f"autoclipper from (copy .env.example), as described in {docs}."
        )


@dataclass(frozen=True, slots=True)
class TwitchCredentials:
    """The Twitch application's credentials for the client-credentials flow.

    Both values are `SecretStr`, so printing or logging this object shows ``**********``. Call
    ``get_secret_value()`` only where the value is sent to Twitch.

    Attributes:
        client_id: The application's Client ID (``TWITCH_CLIENT_ID``).
        client_secret: The application's Client Secret (``TWITCH_CLIENT_SECRET``).
    """

    client_id: SecretStr
    client_secret: SecretStr


class Settings(BaseSettings):
    """Every AutoClipper setting. Each field maps to one variable in ``.env.example``.

    Get it from `get_settings()`, which turns invalid values into a `ConfigError`; constructing
    ``Settings()`` directly raises pydantic's ``ValidationError`` instead, whose message repeats
    the rejected values. Instances are immutable. Tests that need specific values set
    environment variables or write ``.env`` in the working directory, then clear the cache.

    Attributes:
        twitch_client_id: ``TWITCH_CLIENT_ID``, or None if unset. Code that calls the Helix API
            uses `require_twitch_credentials` instead of reading it directly.
        twitch_client_secret: ``TWITCH_CLIENT_SECRET``, or None if unset.
        data_dir: ``AUTOCLIPPER_DATA_DIR``: root for raw, interim and processed data
            (docs/architecture/overview.md §5). Defaults to ``data``.
        artifacts_dir: ``AUTOCLIPPER_ARTIFACTS_DIR``: root for trained models, evaluation
            reports and exported clips. Defaults to ``artifacts``.
        chat_hash_salt: ``AUTOCLIPPER_CHAT_HASH_SALT``: the secret HMAC key for pseudonymizing
            Twitch user IDs, or None if unset. Use `require_chat_hash_salt` to get it.
        log_level: ``AUTOCLIPPER_LOG_LEVEL``: minimum level of AutoClipper's own log records.
            Defaults to ``INFO``.
        cors_origins: ``AUTOCLIPPER_CORS_ORIGINS``: browser origins the API (``autoclipper
            serve``) accepts requests from, comma-separated. Defaults to the local Next.js dev
            server, ``http://localhost:3000`` and ``http://127.0.0.1:3000``; an empty or
            whitespace value uses that default, never "allow every origin".
        whisper_model: ``AUTOCLIPPER_WHISPER_MODEL``: the faster-whisper model that captions
            exported clips, e.g. ``tiny``, ``base``, ``small``. Defaults to ``base``, which runs
            on a laptop CPU.
        record_rendered_captions: ``AUTOCLIPPER_RECORD_RENDERED_CAPTIONS``: for sample-set
            builds (#347), each render's saved caption lines (``<export>.captions.json``, #349)
            also name the render and the MP4's SHA-256. Defaults to ``False``.
        export_region: ``AUTOCLIPPER_EXPORT_REGION``: the fixed part of the source frame that
            vertical exports show, as ``x,y,width,height`` in fractions (0-1) of the source
            width and height from the top-left corner, e.g. ``0.25,0,0.5,1``; a region that
            isn't 9:16 is cropped to 9:16 around its center. None (unset) means a center crop.
            `autoclipper.export.reframe.layout_from_settings` turns it into a layout.
        export_facecam_region: ``AUTOCLIPPER_EXPORT_FACECAM_REGION``: the facecam rectangle for
            the ``stacked`` vertical layout (#68), as ``x,y,width,height`` fractions (0-1). None
            means no default facecam region is configured (channel presets in
            ``configs/channels.yaml`` still apply).
        chat_progress: ``AUTOCLIPPER_CHAT_PROGRESS``: whether ``autoclipper serve`` reads
            TwitchDownloaderCLI's output while the chat replay downloads, to show the chat
            step's percentage and refine the time left (#333). Off (``0``) runs the tool as
            before #333, reporting no percentage: a kill switch should a tool version's output
            cause trouble. Defaults to on.
        face_model_download: ``AUTOCLIPPER_FACE_MODEL_DOWNLOAD``: whether facecam detection may
            download its face detector's weights (YuNet, about 230 KB, checksum-verified) into
            ``<artifacts dir>/cache/models`` the first time it needs them (#301). Off, or
            offline, detection uses OpenCV's bundled Haar cascade unless the weights are
            already there. Defaults to on.
        scorer: ``AUTOCLIPPER_SCORER``: what the default ranking of ``autoclipper analyze``
            and ``autoclipper serve`` scores with (#47). ``model`` (the default) uses the
            app's trained model (`autoclipper.models.app_model`) and falls back to
            ``chat_loudness`` with the ranking rules when it can't; ``chat_loudness`` skips the
            model entirely (no download), as before #47.
        model_dir: ``AUTOCLIPPER_MODEL_DIR``: a model bundle (or saved trained run) to use as
            the app's model instead of the shipped one; nothing is downloaded. Unset uses the
            shipped bundle.
        model_download: ``AUTOCLIPPER_MODEL_DOWNLOAD``: whether the shipped model may be
            downloaded (about 1 MB, checksum-verified) into ``<artifacts dir>/cache/models`` the
            first time it is needed. Off, or offline, the default ranking falls back to
            ``chat_loudness`` unless the bundle is already there. Defaults to on.
        audio_events_top_k: ``AUTOCLIPPER_AUDIO_EVENTS_TOP_K``: default maximum number of
            top-scoring windows evaluated when running ``autoclipper audio-events --scores``
            (defaults to 100 so a laptop CPU can handle multi-hour VODs).
        speech_top_n: ``AUTOCLIPPER_SPEECH_TOP_N``: default maximum number of top-ranked
            shortlisted candidates transcribed by ``autoclipper speech-features`` or
            ``autoclipper analyze --speech-features`` (defaults to 50).
        render_workers: ``AUTOCLIPPER_RENDER_WORKERS``: how many clip exports and highlights
            videos ``autoclipper serve`` renders at once (1-8, #243). None (unset) picks a
            count from the CPU (`autoclipper.api.service.default_render_workers`).
        analysis_workers: ``AUTOCLIPPER_ANALYSIS_WORKERS``: how many VODs ``autoclipper serve``
            analyzes at once (1-4, default 2, #262). Jobs for the same VOD still run one at a
            time.
        tools_dir: ``AUTOCLIPPER_TOOLS_DIR``: optional override for AutoClipper's per-user
            managed tools folder (where ``autoclipper setup-tools`` installs FFmpeg, FFprobe
            and TwitchDownloaderCLI). None means use `default_tools_dir()`.
        ffmpeg_path: ``AUTOCLIPPER_FFMPEG_PATH``: optional explicit path to the ``ffmpeg``
            executable. When set, takes precedence over the managed tools folder and ``PATH``.
        ffprobe_path: ``AUTOCLIPPER_FFPROBE_PATH``: optional explicit path to the ``ffprobe``
            executable. When set, takes precedence over the managed tools folder and ``PATH``.
        twitch_downloader_path: ``AUTOCLIPPER_TWITCH_DOWNLOADER_PATH``: optional explicit path to
            the ``TwitchDownloaderCLI`` executable. When set, takes precedence over the managed
            tools folder and ``PATH``.
        deno_path: ``AUTOCLIPPER_DENO_PATH``: optional explicit path to the ``deno`` executable
            that yt-dlp uses to read YouTube links. When set, takes precedence over the managed
            tools folder and ``PATH``.
        title_llm_base_url: ``AUTOCLIPPER_TITLE_LLM_BASE_URL``: base URL of an OpenAI-compatible
            API (``http://`` or ``https://``, e.g. ``http://localhost:11434/v1``) for the
            optional title polisher (`autoclipper.models.title_polish`). None (the default)
            turns the polisher off; there is no default provider.
        title_llm_model: ``AUTOCLIPPER_TITLE_LLM_MODEL``: the model name sent to that API. The
            polisher runs only when both the base URL and the model are set.
        title_llm_api_key: ``AUTOCLIPPER_TITLE_LLM_API_KEY``: optional bearer token for that API
            (local servers usually need none).
        title_llm_timeout_s: ``AUTOCLIPPER_TITLE_LLM_TIMEOUT_S``: total time the one polishing
            request per analysis may take, 1-60 s. Defaults to 10.
        desktop_session_token: ``AUTOCLIPPER_DESKTOP_SESSION_TOKEN``: per-launch secret that
            enables API authentication when serving the desktop app.

    Both directories are absolute. A relative value, including the defaults, is taken relative to
    the working directory at the time the settings are loaded (the directory ``.env`` is read
    from), and ``~`` expands to the home directory. Loading never creates the directories.
    """

    model_config = SettingsConfigDict(
        env_file=ENV_FILE,
        # Explicit, so reading .env never depends on the Windows locale's code page. python-dotenv
        # drops a leading byte-order mark (Windows PowerShell 5.1 writes one); a test checks it.
        env_file_encoding="utf-8",
        env_ignore_empty=True,
        # A misspelled or unknown variable in .env is an error instead of being silently ignored.
        # (Unknown names in the process environment can't be checked; it holds every program's
        # variables.)
        extra="forbid",
        frozen=True,
        # Run the validators on defaults too, so the default directories become absolute.
        validate_default=True,
        # Fields are read only under their environment variable names. Don't enable
        # `validate_by_name`: pydantic-settings would then also read bare variables such as
        # DATA_DIR or LOG_LEVEL, which other programs set.
    )

    # SecretStr for the Client ID too: Twitch treats it as public, but the team shares the pair
    # privately (docs/development/setup.md), and keeping it out of logs costs nothing.
    twitch_client_id: SecretStr | None = Field(default=None, validation_alias="TWITCH_CLIENT_ID")
    twitch_client_secret: SecretStr | None = Field(
        default=None, validation_alias="TWITCH_CLIENT_SECRET"
    )
    data_dir: Path = Field(default=Path("data"), validation_alias="AUTOCLIPPER_DATA_DIR")
    artifacts_dir: Path = Field(
        default=Path("artifacts"), validation_alias="AUTOCLIPPER_ARTIFACTS_DIR"
    )
    chat_hash_salt: SecretStr | None = Field(
        default=None, validation_alias="AUTOCLIPPER_CHAT_HASH_SALT"
    )
    log_level: LogLevel = Field(default="INFO", validation_alias="AUTOCLIPPER_LOG_LEVEL")
    whisper_model: str = Field(
        default="base", min_length=1, validation_alias="AUTOCLIPPER_WHISPER_MODEL"
    )
    record_rendered_captions: bool = Field(
        default=False, validation_alias="AUTOCLIPPER_RECORD_RENDERED_CAPTIONS"
    )
    cors_origins: Annotated[tuple[str, ...], NoDecode] = Field(
        default=DEFAULT_CORS_ORIGINS,
        validation_alias="AUTOCLIPPER_CORS_ORIGINS",
    )
    desktop_session_token: SecretStr | None = Field(
        default=None, validation_alias="AUTOCLIPPER_DESKTOP_SESSION_TOKEN"
    )
    # NoDecode: the value is "x,y,width,height", not the JSON pydantic-settings expects for tuples.
    export_region: Annotated[tuple[float, float, float, float] | None, NoDecode] = Field(
        default=None, validation_alias="AUTOCLIPPER_EXPORT_REGION"
    )
    export_facecam_region: Annotated[tuple[float, float, float, float] | None, NoDecode] = Field(
        default=None, validation_alias="AUTOCLIPPER_EXPORT_FACECAM_REGION"
    )
    face_model_download: bool = Field(
        default=True, validation_alias="AUTOCLIPPER_FACE_MODEL_DOWNLOAD"
    )
    chat_progress: bool = Field(default=True, validation_alias="AUTOCLIPPER_CHAT_PROGRESS")
    scorer: Literal["model", "chat_loudness"] = Field(
        default="model", validation_alias="AUTOCLIPPER_SCORER"
    )
    model_dir: Path | None = Field(default=None, validation_alias="AUTOCLIPPER_MODEL_DIR")
    model_download: bool = Field(default=True, validation_alias="AUTOCLIPPER_MODEL_DOWNLOAD")
    audio_events_top_k: int = Field(
        default=100, ge=1, validation_alias="AUTOCLIPPER_AUDIO_EVENTS_TOP_K"
    )
    speech_top_n: int = Field(default=50, ge=1, validation_alias="AUTOCLIPPER_SPEECH_TOP_N")
    render_workers: int | None = Field(
        default=None, ge=1, le=MAX_RENDER_WORKERS, validation_alias="AUTOCLIPPER_RENDER_WORKERS"
    )
    analysis_workers: int = Field(
        default=DEFAULT_ANALYSIS_WORKERS,
        ge=1,
        le=MAX_ANALYSIS_WORKERS,
        validation_alias="AUTOCLIPPER_ANALYSIS_WORKERS",
    )
    tools_dir: Path | None = Field(default=None, validation_alias="AUTOCLIPPER_TOOLS_DIR")
    ffmpeg_path: Path | None = Field(default=None, validation_alias="AUTOCLIPPER_FFMPEG_PATH")
    ffprobe_path: Path | None = Field(default=None, validation_alias="AUTOCLIPPER_FFPROBE_PATH")
    twitch_downloader_path: Path | None = Field(
        default=None, validation_alias="AUTOCLIPPER_TWITCH_DOWNLOADER_PATH"
    )
    deno_path: Path | None = Field(default=None, validation_alias="AUTOCLIPPER_DENO_PATH")
    title_llm_base_url: str | None = Field(
        default=None, validation_alias="AUTOCLIPPER_TITLE_LLM_BASE_URL"
    )
    title_llm_model: str | None = Field(
        default=None, validation_alias="AUTOCLIPPER_TITLE_LLM_MODEL"
    )
    title_llm_api_key: SecretStr | None = Field(
        default=None, validation_alias="AUTOCLIPPER_TITLE_LLM_API_KEY"
    )
    title_llm_timeout_s: float = Field(
        default=10.0, ge=1.0, le=60.0, validation_alias="AUTOCLIPPER_TITLE_LLM_TIMEOUT_S"
    )

    @field_validator(
        "twitch_client_id",
        "twitch_client_secret",
        "chat_hash_salt",
        "title_llm_api_key",
        mode="before",
    )
    @classmethod
    def _blank_secret_is_unset(cls, value: object) -> object:
        # Empty values never reach here (env_ignore_empty). A whitespace-only value is no more
        # usable as a credential or salt, so it is unset too. Other values are kept verbatim.
        if isinstance(value, str) and not value.strip():
            return None
        return value

    @field_validator("desktop_session_token")
    @classmethod
    def _validate_desktop_token(cls, value: SecretStr | None) -> SecretStr | None:
        if value is not None:
            token = value.get_secret_value()
            if len(token) < 32 or not all(c.isascii() and 33 <= ord(c) <= 126 for c in token):
                raise ValueError("must have at least 32 visible ASCII characters")
        return value

    @field_validator("title_llm_base_url", "title_llm_model", mode="before")
    @classmethod
    def _check_title_llm_text(cls, value: object, info: ValidationInfo) -> object:
        if not isinstance(value, str):
            return value
        text = value.strip()
        if not text:
            return None  # whitespace only: unset, like an empty value
        if any(ord(char) < 0x20 or ord(char) == 0x7F for char in text) or " " in text:
            raise ValueError("must not contain spaces or control characters")
        if info.field_name == "title_llm_base_url" and not text.startswith(("http://", "https://")):
            # The message leaves the value out: a base URL can carry a token.
            raise ValueError("must start with http:// or https://")
        return text

    @field_validator(
        "data_dir",
        "artifacts_dir",
        "tools_dir",
        "model_dir",
        "ffmpeg_path",
        "ffprobe_path",
        "twitch_downloader_path",
        "deno_path",
        mode="before",
    )
    @classmethod
    def _check_path_text(cls, value: object, info: ValidationInfo) -> object:
        if not isinstance(value, str):
            return value
        if not value.strip():
            kind = "directory" if (info.field_name or "").endswith("_dir") else "file"
            raise ValueError(
                f"must be a {kind} path; leave it empty or unset it to use the default"
            )
        if any(ord(char) < 0x20 or ord(char) == 0x7F for char in value):
            # python-dotenv decodes escapes inside double quotes, so "C:\new" becomes "C:" + a
            # newline + "ew". Directory names never contain control characters.
            raise ValueError(
                "contains a control character such as a newline or tab. In .env, double quotes "
                "turn backslash sequences like \\n and \\t in Windows paths into control "
                "characters: write the path without quotes or with forward slashes"
            )
        return value

    @field_validator(
        "data_dir",
        "artifacts_dir",
        "tools_dir",
        "model_dir",
        "ffmpeg_path",
        "ffprobe_path",
        "twitch_downloader_path",
        "deno_path",
        mode="after",
    )
    @classmethod
    def _make_absolute(cls, value: Path | None) -> Path | None:
        if value is None:
            return None
        # Anchoring relative paths once, at load time, keeps them stable if the process changes
        # directory later. `absolute()` does not resolve symlinks or mapped drives, so a path
        # that is already absolute stays exactly as written.
        try:
            expanded = value.expanduser()
        except RuntimeError as exc:  # pathlib raises this when the home directory is unknown
            raise ValueError(f"starts with ~ but the home directory is unknown ({exc})") from None
        if sys.platform == "win32" and expanded.root and not expanded.drive:
            # On Windows "\server\share" and "/data" are relative to the current drive, and
            # `absolute()` would quietly put them on it. The usual cause is a network path that
            # lost a backslash: inside quotes, python-dotenv decodes "\\" to "\".
            raise ValueError(
                "starts with a slash or backslash but has no drive letter, so it would point to "
                "the drive you happen to run from. Include the drive letter, or for a network "
                "share write \\\\server\\share\\folder without quotes (in .env, quotes turn \\\\ "
                "into \\) or //server/share/folder"
            )
        return expanded.absolute()

    @field_validator("log_level", mode="before")
    @classmethod
    def _normalize_log_level(cls, value: object) -> object:
        # Accept "info" and stray spaces; the type then rejects anything that isn't a level name.
        return value.strip().upper() if isinstance(value, str) else value

    @field_validator("cors_origins", mode="before")
    @classmethod
    def _parse_origins(cls, value: object) -> object:
        if not isinstance(value, str):
            return value
        if not value.strip():
            return DEFAULT_CORS_ORIGINS
        origins = tuple(part.strip().rstrip("/") for part in value.split(",") if part.strip())
        if not origins or any(
            not origin.startswith(("http://", "https://")) or origin.count("/") != 2
            for origin in origins
        ):
            raise ValueError(
                "must be comma-separated origins like http://localhost:3000 (scheme, host and "
                "port, no path)"
            )
        return origins

    @field_validator("export_region", "export_facecam_region", mode="before")
    @classmethod
    def _parse_region(cls, value: object) -> object:
        if not isinstance(value, str):
            return value
        parts = value.split(",")
        try:
            x, y, width, height = (float(part) for part in parts)
        except ValueError:
            raise ValueError(
                "must be four numbers x,y,width,height (fractions 0-1 of the source frame), "
                "e.g. 0.25,0,0.5,1"
            ) from None
        if not all(0.0 <= v <= 1.0 for v in (x, y, width, height)):  # also rejects nan
            raise ValueError("x, y, width and height must each be between 0 and 1")
        if width <= 0 or height <= 0:
            raise ValueError("width and height must be greater than 0")
        # Same float slack as autoclipper.export.reframe, so 0.7 + 0.3 is accepted.
        if x + width > 1.0 + 1e-9 or y + height > 1.0 + 1e-9:
            raise ValueError("the region reaches outside the frame (x + width or y + height > 1)")
        return (x, y, width, height)

    def resolved_tools_dir(self) -> Path:
        """Return the managed tools folder: ``AUTOCLIPPER_TOOLS_DIR`` or the OS default."""
        return self.tools_dir if self.tools_dir is not None else default_tools_dir()

    def require_twitch_credentials(self) -> TwitchCredentials:
        """Return the Twitch app credentials, for code that calls the Helix API.

        Credentials are optional when settings load, so commands that never call Twitch work
        without them. Call this where they are needed, so a missing one fails with a clear
        message before any request is made.

        Raises:
            MissingSettingError: ``TWITCH_CLIENT_ID`` or ``TWITCH_CLIENT_SECRET`` is unset or
                blank. Its ``names`` lists the missing ones.
        """
        client_id, client_secret = self.twitch_client_id, self.twitch_client_secret
        if client_id is None or client_secret is None:
            missing = [
                name
                for name, value in (
                    ("TWITCH_CLIENT_ID", client_id),
                    ("TWITCH_CLIENT_SECRET", client_secret),
                )
                if value is None
            ]
            raise MissingSettingError(
                missing,
                needed_for="calling the Twitch API",
                docs=f"{_SETUP_DOCS} § Twitch credentials",
            )
        return TwitchCredentials(client_id=client_id, client_secret=client_secret)

    def require_chat_hash_salt(self) -> SecretStr:
        """Return the salt for `autoclipper.privacy.pseudonymize`.

        Raises:
            MissingSettingError: ``AUTOCLIPPER_CHAT_HASH_SALT`` is unset or blank.
        """
        if self.chat_hash_salt is None:
            raise MissingSettingError(
                ["AUTOCLIPPER_CHAT_HASH_SALT"],
                needed_for="pseudonymizing Twitch user IDs",
                docs=f"{_SETUP_DOCS} § Chat hash salt",
            )
        return self.chat_hash_salt


@functools.cache
def get_settings() -> Settings:
    """Load the settings on first call and return the same `Settings` on every later call.

    Tests that change the environment or ``.env`` call ``get_settings.cache_clear()`` so the next
    call reads them again. A failed load is not cached.

    Raises:
        ConfigError: A value is invalid, ``.env`` contains a variable that is not an AutoClipper
            setting, or ``.env`` can't be read or parsed. The message names each problem by
            variable name or line number.
    """
    _check_env_file(ENV_FILE)
    try:
        return Settings()
    except ValidationError as exc:
        # `from None` keeps pydantic's error out of tracebacks: its message repeats every rejected
        # input value, and an unknown .env line may hold a secret.
        raise ConfigError(_describe_invalid_settings(exc)) from None


TWITCH_KEY_NAMES: Final = ("TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET")
"""The two settings that hold the Twitch app's keys."""

_ENV_VALUE_PATTERN: Final = re.compile(r"[A-Za-z0-9._-]+")
# What python-dotenv reads before a setting's name and hands to that setting: the blank lines
# above it, its indentation and an "export " prefix.
_BINDING_LEAD: Final = re.compile(r"\s*(?:export[^\S\r\n]+)?")


def twitch_keys_in_environment() -> bool:
    """Whether the process environment sets either Twitch key.

    The environment wins over ``.env``, so keys saved to ``.env`` would be ignored on the next
    start while either variable is set there. Matched case-insensitively to mirror `Settings`.
    """
    names = frozenset(TWITCH_KEY_NAMES)
    return any(key.upper() in names and value.strip() for key, value in os.environ.items())


def save_env_values(values: Mapping[str, str], path: Path = ENV_FILE) -> None:
    """Set `values` in the dotenv file at `path`, keeping every other line as it was.

    A name already in the file gets its first line rewritten, keeping the blank lines above it,
    its indentation and an ``export`` prefix (later duplicates are dropped, since python-dotenv
    would let the last one win); a new name is appended. The file is written to a temporary file
    next to it, flushed to disk and moved into place, so a crash never leaves it half written.
    It holds secrets, so the new file is readable by its owner only: mode ``0600`` on POSIX, and
    on Windows an access list naming only the current user, as the Windows app's launcher sets.

    Values must be plain tokens (letters, digits, ``.``, ``_``, ``-``), so they need no quoting.

    Raises:
        ValueError: A name or value isn't a plain token.
        ConfigError: The existing file can't be read, isn't UTF-8 or can't be parsed.
        OSError: The file can't be written.
    """
    targets: dict[str, tuple[str, str]] = {}
    for name, value in values.items():
        if not _ENV_VALUE_PATTERN.fullmatch(name) or not _ENV_VALUE_PATTERN.fullmatch(value):
            # The message names the setting, never the value: it may be a secret.
            raise ValueError(f"{name} must be letters, digits, '.', '_' or '-' only")
        upper = name.upper()
        if upper in targets:
            raise ValueError(f"{upper} was given more than once")
        targets[upper] = (name, value)
    _check_env_file(path)
    try:
        # newline="": keep each line's own ending (Notepad writes CRLF).
        with path.open(encoding="utf-8", newline="") as handle:
            text = handle.read().removeprefix("\ufeff")  # the file is rewritten without a BOM
    except FileNotFoundError:
        text = ""
    pending = dict(targets)
    written: set[str] = set()
    parts: list[str] = []
    for binding in parse_stream(io.StringIO(text)):
        raw = binding.original.string
        key = binding.key
        upper = key.upper() if key is not None else None
        if upper is not None and upper in targets:
            lead_match = _BINDING_LEAD.match(raw)  # always matches: every part is optional
            lead = raw[: lead_match.end()] if lead_match else ""
            if upper in written:
                # Only the duplicate's own line goes; the blank lines above it stay.
                parts.append(lead[: max(lead.rfind("\n"), lead.rfind("\r")) + 1])
                continue
            ending = raw[len(raw.rstrip("\r\n")) :]  # keep the line's own ending (LF or CRLF)
            name, value = pending.pop(upper)
            parts.append(f"{lead}{name}={value}{ending}")
            written.add(upper)
            continue
        parts.append(raw)
    out = "".join(parts)
    if pending:
        if out and not out.endswith("\n"):
            out += "\n"
        out += "".join(f"{name}={value}\n" for name, value in pending.values())
    path = path.absolute()
    # A new, uniquely named file each time (mode 0600 on POSIX), never one left by a crash.
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    tmp = Path(tmp_name)
    handle: io.TextIOWrapper | None = None
    try:
        handle = os.fdopen(fd, "w", encoding="utf-8", newline="")
        with handle:
            # Before the secrets go in: a moved file keeps its own access list on Windows.
            try:
                _restrict_to_current_user(tmp)
            except OSError as exc:
                # A drive without access lists (FAT, some network shares) has nothing to set.
                # The error number only: its text can name the path.
                log.warning("couldn't make the settings file private: error %s", exc.errno)
            handle.write(out)
            handle.flush()
            os.fsync(handle.fileno())  # or a power cut after the move could leave it empty
        replace_with_retry(tmp, path)
    finally:
        if handle is None:
            # `os.fdopen` never took ownership of the descriptor, so close it here or Windows
            # keeps the temporary file locked and `unlink` below fails.
            with contextlib.suppress(OSError):
                os.close(fd)
        tmp.unlink(missing_ok=True)


def _restrict_to_current_user(path: Path) -> None:
    """On Windows, give `path` an access list that names only the current user.

    A new file takes its folder's access list (in a per-user folder: SYSTEM, Administrators and
    the user), and keeps it when it is moved over the settings file. This replaces it with one
    full-control entry for the current user and stops the folder's entries applying, which is
    what the Windows app's launcher gives the file. POSIX needs nothing here: the temporary
    file is created with mode ``0600``.

    Raises:
        OSError: Windows refused (the drive has no access lists, say).
    """
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p
        advapi32.OpenProcessToken.argtypes = [
            wintypes.HANDLE,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.HANDLE),
        ]
        advapi32.GetTokenInformation.argtypes = [
            wintypes.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
        ]
        advapi32.ConvertSidToStringSidW.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p),
        ]
        advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(wintypes.DWORD),
        ]
        advapi32.GetSecurityDescriptorDacl.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(wintypes.BOOL),
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(wintypes.BOOL),
        ]
        advapi32.SetNamedSecurityInfoW.argtypes = [
            wintypes.LPCWSTR,
            ctypes.c_int,
            wintypes.DWORD,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
        ]
        advapi32.SetNamedSecurityInfoW.restype = wintypes.DWORD
        token_query, token_user, sddl_revision_1, se_file_object = 0x0008, 1, 1, 1
        dacl_information, protected_dacl_information = 0x00000004, 0x80000000

        def failed() -> OSError:
            return ctypes.WinError(ctypes.get_last_error())

        token = wintypes.HANDLE()
        if not advapi32.OpenProcessToken(
            kernel32.GetCurrentProcess(), token_query, ctypes.byref(token)
        ):
            raise failed()
        sid_text = ctypes.c_void_p()
        descriptor = ctypes.c_void_p()
        try:
            size = wintypes.DWORD()
            advapi32.GetTokenInformation(token, token_user, None, 0, ctypes.byref(size))
            buffer = ctypes.create_string_buffer(size.value)
            if not advapi32.GetTokenInformation(
                token, token_user, buffer, size, ctypes.byref(size)
            ):
                raise failed()
            # TOKEN_USER starts with a pointer to the user's SID.
            sid = ctypes.cast(buffer, ctypes.POINTER(ctypes.c_void_p))[0]
            if not advapi32.ConvertSidToStringSidW(sid, ctypes.byref(sid_text)):
                raise failed()
            # D:P = an access list that doesn't inherit; one entry: allow, full access, the user.
            sddl = f"D:P(A;;FA;;;{ctypes.wstring_at(sid_text.value or 0)})"
            if not advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl, sddl_revision_1, ctypes.byref(descriptor), None
            ):
                raise failed()
            present, defaulted = wintypes.BOOL(), wintypes.BOOL()
            dacl = ctypes.c_void_p()
            if not advapi32.GetSecurityDescriptorDacl(
                descriptor, ctypes.byref(present), ctypes.byref(dacl), ctypes.byref(defaulted)
            ):
                raise failed()
            error = advapi32.SetNamedSecurityInfoW(
                str(path),
                se_file_object,
                dacl_information | protected_dacl_information,
                None,
                None,
                dacl,
                None,
            )
            if error:
                raise ctypes.WinError(error)
        finally:
            kernel32.LocalFree(descriptor)
            kernel32.LocalFree(sid_text)
            kernel32.CloseHandle(token)


def _check_env_file(path: Path) -> None:
    """Reject a ``.env`` file that would be silently misread.

    pydantic-settings reads ``.env`` with python-dotenv, which only logs a warning for a line it
    can't parse (e.g. an unterminated quote) and then drops that setting, so a command would run
    with the default instead. This parses the file with the same parser first and fails instead.
    Messages name line numbers, never contents: a line may hold a secret.

    Raises:
        ConfigError: The file can't be read, isn't UTF-8, or has lines that can't be parsed.
    """
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return
    except UnicodeDecodeError:
        raise ConfigError(
            f"{path.absolute()} is not valid UTF-8 text. Save it as UTF-8 (see .env.example)."
        ) from None
    except OSError as exc:
        raise ConfigError(f"can't read {path.absolute()}: {exc.strerror}") from None
    bad_lines = [
        str(binding.original.line) for binding in parse_stream(io.StringIO(text)) if binding.error
    ]
    if bad_lines:
        raise ConfigError(
            f"{path.absolute()} has lines that can't be parsed (line {', '.join(bad_lines)}). "
            "Check for unbalanced quotes; each line should look like NAME=value. "
            f"See .env.example and {_SETUP_DOCS} § Configuration."
        )


def _describe_invalid_settings(exc: ValidationError) -> str:
    problems: list[str] = []
    for error in exc.errors(include_url=False, include_context=False, include_input=False):
        # Known fields report their variable name; an unknown .env key arrives lower-cased.
        name = ".".join(str(part) for part in error["loc"]).upper()
        if error["type"] == "extra_forbidden":
            problem = "not an AutoClipper setting (check the name against .env.example)"
        else:
            problem = error["msg"].removeprefix("Value error, ")
        problems.append(f"  {name}: {problem}")
    return (
        f"invalid settings in the environment or {ENV_FILE.absolute()}:\n"
        + "\n".join(problems)
        + f"\nSee .env.example and {_SETUP_DOCS} § Configuration."
    )
