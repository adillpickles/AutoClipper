"""External binary discovery for FFmpeg, FFprobe, TwitchDownloaderCLI and Deno.

Every managed tool is resolved in the same precedence order:

1. Explicit configuration path (``AUTOCLIPPER_FFMPEG_PATH``, ``AUTOCLIPPER_FFPROBE_PATH``,
   ``AUTOCLIPPER_TWITCH_DOWNLOADER_PATH`` or ``AUTOCLIPPER_DENO_PATH``). When set, an invalid or
   missing path raises `ConfiguredToolError` instead of silently falling back.
2. AutoClipper's per-user managed tools folder (``<tools_dir>/bin/<executable>``).
3. ``PATH`` (via `shutil.which`).
"""

import logging
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal

from autoclipper.config import ConfigError, Settings, default_tools_dir, get_settings

log = logging.getLogger(__name__)

type ToolName = Literal["ffmpeg", "ffprobe", "twitch_downloader", "deno"]
type ToolSource = Literal["config", "managed", "path"]

_WINDOWS_EXECUTABLE_SUFFIXES: Final = frozenset({".exe", ".cmd", ".bat", ".com"})

TOOL_COMMANDS: Final[dict[ToolName, str]] = {
    "ffmpeg": "ffmpeg",
    "ffprobe": "ffprobe",
    "twitch_downloader": "TwitchDownloaderCLI",
    "deno": "deno",
}
"""Bare executable stem for each managed tool."""

TOOL_CONFIG_VARS: Final[dict[ToolName, str]] = {
    "ffmpeg": "AUTOCLIPPER_FFMPEG_PATH",
    "ffprobe": "AUTOCLIPPER_FFPROBE_PATH",
    "twitch_downloader": "AUTOCLIPPER_TWITCH_DOWNLOADER_PATH",
    "deno": "AUTOCLIPPER_DENO_PATH",
}

ALL_TOOL_NAMES: Final[tuple[ToolName, ...]] = ("ffmpeg", "ffprobe", "twitch_downloader", "deno")
"""Environment / ``.env`` variable that explicitly overrides each tool's path."""


class ToolDiscoveryError(Exception):
    """Base error for external tool discovery failures."""


class ConfiguredToolError(ToolDiscoveryError):
    """An explicit ``AUTOCLIPPER_*_PATH`` setting does not point to a usable executable.

    Attributes:
        tool: Logical tool identifier (``"ffmpeg"``, ``"ffprobe"``, ``"twitch_downloader"`` or
            ``"deno"``).
        config_var: Environment variable name, e.g. ``"AUTOCLIPPER_FFMPEG_PATH"``.
        configured_path: The path configured by the user.
        reason: Short path-free description of why the path is unusable.
    """

    tool: ToolName
    config_var: str
    configured_path: Path
    reason: str

    def __init__(
        self, tool: ToolName, config_var: str, configured_path: Path, *, reason: str
    ) -> None:
        self.tool = tool
        self.config_var = config_var
        self.configured_path = configured_path
        self.reason = reason
        super().__init__(
            f"{config_var} ({configured_path}) {reason}. Update or unset {config_var}."
        )

    @property
    def safe_message(self) -> str:
        """Path-free description safe for ``GET /api/v1/preflight`` responses."""
        return f"{self.config_var} {self.reason}."


@dataclass(frozen=True, slots=True)
class ResolvedTool:
    """A discovered external tool executable and where it came from.

    Attributes:
        name: Logical tool identifier.
        path: Resolved executable path.
        source: Where the tool was found: ``"config"``, ``"managed"``, or ``"path"``.
        config_var: The ``AUTOCLIPPER_*_PATH`` variable name when ``source == "config"``.
    """

    name: ToolName
    path: Path
    source: ToolSource
    config_var: str | None = None


def _default_tools_dir() -> Path:
    """Indirection to `default_tools_dir` so unit tests stay isolated from user profiles."""
    return default_tools_dir()


def effective_tools_dir(settings: Settings | None = None) -> Path:
    """Return the managed tools directory for ``settings``, or the OS default when unset."""
    if settings is not None and settings.tools_dir is not None:
        return settings.tools_dir
    return _default_tools_dir()


def executable_name(tool: ToolName, *, platform: str | None = None) -> str:
    """Return the platform filename for ``tool`` (with ``.exe`` on Windows)."""
    plat = sys.platform if platform is None else platform
    base = TOOL_COMMANDS[tool]
    return f"{base}.exe" if plat == "win32" else base


def managed_bin_dir(tools_dir: Path) -> Path:
    """Return the ``bin`` subdirectory inside a managed tools folder."""
    return tools_dir / "bin"


def managed_binary_path(tool: ToolName, tools_dir: Path, *, platform: str | None = None) -> Path:
    """Return the expected location of a managed executable inside ``tools_dir``."""
    return managed_bin_dir(tools_dir) / executable_name(tool, platform=platform)


def _settings_explicit_path(settings: Settings, tool: ToolName) -> Path | None:
    if tool == "ffmpeg":
        return settings.ffmpeg_path
    if tool == "ffprobe":
        return settings.ffprobe_path
    if tool == "deno":
        return settings.deno_path
    return settings.twitch_downloader_path


def _check_executable(path: Path, *, platform: str) -> tuple[Path | None, str]:
    """Check whether ``path`` is a usable executable; return ``(resolved, failure_reason)``."""
    candidate = path
    try:
        if platform == "win32" and not candidate.exists() and candidate.suffix == "":
            with_exe = candidate.with_suffix(".exe")
            if with_exe.exists():
                candidate = with_exe

        if not candidate.exists():
            return None, "does not exist"
        if candidate.is_dir():
            return None, "is a directory, not an executable file"
        if not candidate.is_file():
            return None, "is not a regular file"
        if platform == "win32":
            if candidate.suffix.lower() not in _WINDOWS_EXECUTABLE_SUFFIXES:
                return None, "is not a Windows executable (.exe, .cmd, .bat, or .com)"
        elif not os.access(candidate, os.X_OK):
            return None, "is not executable"
    except OSError:
        return None, "cannot be accessed"
    return candidate, ""


def resolve_tool(
    tool: ToolName,
    *,
    settings: Settings | None = None,
    tools_dir: Path | None = None,
    explicit_path: Path | None = None,
    platform: str | None = None,
) -> ResolvedTool | None:
    """Locate ``tool`` in precedence order: explicit config path -> managed folder -> ``PATH``.

    When ``settings``, ``tools_dir``, and ``explicit_path`` are all omitted, loads settings via
    `get_settings()`. Passing ``settings`` avoids reading global cached settings.

    Args:
        tool: Which managed tool to locate.
        settings: Loaded `Settings` instance, if already available.
        tools_dir: Explicit managed tools folder override (wins over ``settings.tools_dir``).
        explicit_path: Explicit executable path override (wins over ``settings.*_path``).
        platform: Optional ``sys.platform`` override for cross-platform tests.

    Returns:
        A `ResolvedTool` if found, or ``None`` if neither configured, managed, nor on ``PATH``.

    Raises:
        ConfiguredToolError: An explicit config path was provided (or set in ``settings``) but
            does not point to an existing executable file.
    """
    plat = sys.platform if platform is None else platform
    config_var = TOOL_CONFIG_VARS[tool]

    if settings is None and tools_dir is None and explicit_path is None:
        try:
            settings = get_settings()
        except ConfigError as exc:
            log.debug("ignoring invalid settings during fallback tool lookup: %s", exc)

    configured = (
        explicit_path
        if explicit_path is not None
        else (_settings_explicit_path(settings, tool) if settings is not None else None)
    )
    if configured is not None:
        resolved, reason = _check_executable(configured, platform=plat)
        if resolved is None:
            raise ConfiguredToolError(tool, config_var, configured, reason=reason)
        return ResolvedTool(name=tool, path=resolved, source="config", config_var=config_var)

    active_tools_dir: Path | None
    if tools_dir is not None:
        active_tools_dir = tools_dir
    else:
        try:
            active_tools_dir = effective_tools_dir(settings)
        except RuntimeError:
            active_tools_dir = None

    if active_tools_dir is not None:
        managed = managed_binary_path(tool, active_tools_dir, platform=plat)
        managed_resolved, _ = _check_executable(managed, platform=plat)
        if managed_resolved is not None:
            return ResolvedTool(name=tool, path=managed_resolved, source="managed")

    on_path = shutil.which(TOOL_COMMANDS[tool])
    if on_path is not None:
        return ResolvedTool(name=tool, path=Path(on_path), source="path")

    return None


def resolve_all_tools(
    settings: Settings | None = None,
) -> dict[ToolName, ResolvedTool | ConfiguredToolError | None]:
    """Resolve every managed tool, capturing any `ConfiguredToolError` per tool."""
    results: dict[ToolName, ResolvedTool | ConfiguredToolError | None] = {}
    for name in ALL_TOOL_NAMES:
        try:
            results[name] = resolve_tool(name, settings=settings)
        except ConfiguredToolError as exc:
            results[name] = exc
    return results


MIN_NODE_MAJOR: Final = 22
"""Oldest Node.js release yt-dlp accepts as a JavaScript runtime for YouTube."""

_NODE_VERSION = re.compile(r"v?(\d+)\.")

MIN_DENO_VERSION: Final = (2, 3, 0)
"""Oldest Deno release yt-dlp accepts as a JavaScript runtime for YouTube (yt-dlp 2026.11.23)."""

_DENO_VERSION = re.compile(r"deno (\d+)\.(\d+)\.(\d+)")


@dataclass(frozen=True, slots=True)
class JsRuntime:
    """The JavaScript runtime yt-dlp will use to read YouTube links.

    Attributes:
        name: ``"deno"`` (preferred, installable by ``setup-tools``) or ``"node"`` (22 or newer).
        path: Resolved executable path.
        source: Where it was found.
    """

    name: Literal["deno", "node"]
    path: Path
    source: ToolSource


_VERSION_TIMEOUT_S: Final = 10.0

# `--version` output by (path, size, modification time): a runtime replaced in place (setup-tools
# installs a newer Deno over the old one) is asked again, and a check that failed (a slow first
# start timing out) is never kept, so the next lookup tries again instead of reporting "no
# runtime" until the app restarts.
_VERSION_OUTPUT: dict[tuple[str, int, int], str] = {}
_VERSION_OUTPUT_MAX: Final = 16


def clear_runtime_cache() -> None:
    """Forget the runtimes' saved ``--version`` output (tests)."""
    _VERSION_OUTPUT.clear()


def _version_output(path: Path) -> str | None:
    """What ``<path> --version`` printed, or None when it couldn't run."""
    try:
        stat = path.stat()
    except OSError:
        key = None  # asked, but not kept: nothing says when it changes
    else:
        key = (str(path), stat.st_size, stat.st_mtime_ns)
    saved = None if key is None else _VERSION_OUTPUT.get(key)
    if saved is not None:
        return saved
    try:
        completed = subprocess.run(
            [str(path), "--version"],
            capture_output=True,
            text=True,
            timeout=_VERSION_TIMEOUT_S,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if completed.returncode != 0:
        return None
    output = (completed.stdout or "").strip()
    if key is not None:
        if len(_VERSION_OUTPUT) >= _VERSION_OUTPUT_MAX:
            _VERSION_OUTPUT.clear()
        _VERSION_OUTPUT[key] = output
    return output


def _node_major(path: Path) -> int | None:
    """Return the major version of the ``node`` executable at ``path``, or None if unknown."""
    match = _NODE_VERSION.match(_version_output(path) or "")
    return int(match.group(1)) if match else None


def _deno_version(path: Path) -> tuple[int, int, int] | None:
    """Return the version of the ``deno`` executable at ``path``, or None if unknown."""
    match = _DENO_VERSION.match(_version_output(path) or "")
    if match is None:
        return None
    major, minor, patch = (int(part) for part in match.groups())
    return (major, minor, patch)


def youtube_runtime(settings: Settings | None = None) -> JsRuntime | None:
    """Find a JavaScript runtime for yt-dlp's YouTube player check, or None.

    Deno comes first (configured path, managed tools folder, then ``PATH``), if it is at least
    `MIN_DENO_VERSION` (yt-dlp refuses older ones). Node.js 22 or newer on ``PATH`` also works.
    A broken ``AUTOCLIPPER_DENO_PATH`` counts as missing here; preflight reports the setting
    itself.
    """
    try:
        deno = resolve_tool("deno", settings=settings)
    except ConfiguredToolError:
        deno = None
    if deno is not None:
        version = _deno_version(deno.path)
        if version is not None and version >= MIN_DENO_VERSION:
            return JsRuntime(name="deno", path=deno.path, source=deno.source)
        log.info("deno too old or unreadable for youtube path=%s version=%s", deno.path, version)
    node = shutil.which("node")
    if node is not None:
        major = _node_major(Path(node))
        if major is not None and major >= MIN_NODE_MAJOR:
            return JsRuntime(name="node", path=Path(node), source="path")
    return None
