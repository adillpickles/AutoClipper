"""Pinned external tool release catalog and platform detection.

AutoClipper does not bundle third-party binaries in git or its Python package. Instead,
``autoclipper setup-tools`` (and the API tool setup endpoint) downloads pinned, SHA-256-verified
archives directly from each tool's upstream release host into the user's managed tools folder:

- **FFmpeg & FFprobe** (GPL-3.0 static builds with ``libx264`` and ``libass``, no nonfree codecs):
  - Windows x86_64: Gyan.dev ``codexffmpeg`` release ``9.0.2`` (listed on ffmpeg.org)
  - Windows ARM64, Linux x86_64, Linux ARM64: BtbN ``FFmpeg-Builds`` end-of-month build
    ``autobuild-2026-10-31-12-59`` (FFmpeg ``9.0.2`` GPL static, listed on ffmpeg.org)
  - macOS ARM64 & x86_64: Martin Riedl's signed static release ``9.1`` builds
- **TwitchDownloaderCLI** (MIT license):
  - ``lay295/TwitchDownloader`` GitHub release ``1.56.6`` (the pinned chat/video release)
- **Deno** (MIT license), the JavaScript runtime yt-dlp uses to read YouTube links:
  - ``denoland/deno`` GitHub release ``v2.9.8``
"""

import platform as stdlib_platform
import sys
from dataclasses import dataclass
from typing import Final, Literal

type ToolGroup = Literal["ffmpeg", "twitch_downloader", "deno"]
type PlatformOS = Literal["windows", "macos", "linux"]
type PlatformArch = Literal["x86_64", "arm64"]
type ArchiveFormat = Literal["zip", "tar.xz"]

ALL_TOOL_GROUPS: Final[tuple[ToolGroup, ...]] = ("ffmpeg", "twitch_downloader", "deno")

_OS_ALIASES: Final[dict[str, PlatformOS]] = {
    "win32": "windows",
    "windows": "windows",
    "darwin": "macos",
    "macos": "macos",
    "linux": "linux",
}

_ARCH_ALIASES: Final[dict[str, PlatformArch]] = {
    "x86_64": "x86_64",
    "amd64": "x86_64",
    "x64": "x86_64",
    "arm64": "arm64",
    "aarch64": "arm64",
}


class UnsupportedPlatformError(ValueError):
    """The current OS/CPU combination has no pinned download build for the requested tool."""

    def __init__(
        self,
        *,
        os_name: str,
        arch_name: str,
        tool: ToolGroup | None = None,
        supported: tuple[str, ...] = (),
        detail: str | None = None,
    ) -> None:
        self.os_name = os_name
        self.arch_name = arch_name
        self.tool = tool
        self.supported = supported
        target = f"{os_name}-{arch_name}"
        if detail is not None:
            message = detail
        elif tool is None:
            message = (
                f"Unsupported platform {target!r} for automated tool setup. "
                "Install FFmpeg and TwitchDownloaderCLI manually and add them to PATH or set "
                "AUTOCLIPPER_FFMPEG_PATH, AUTOCLIPPER_FFPROBE_PATH and "
                "AUTOCLIPPER_TWITCH_DOWNLOADER_PATH."
            )
        else:
            supported_text = ", ".join(supported) if supported else "none"
            other_hint = (
                " You can still run `autoclipper setup-tools --tool ffmpeg` for FFmpeg."
                if tool == "twitch_downloader" and os_name == "windows" and arch_name == "arm64"
                else ""
            )
            message = (
                f"No pinned {tool} build is available for {target}. "
                f"Supported platforms: {supported_text}. Install it manually on PATH or set "
                f"its AUTOCLIPPER_*_PATH variable.{other_hint}"
            )
        super().__init__(message)


@dataclass(frozen=True, slots=True)
class PlatformKey:
    """Normalized ``(os, arch)`` pair used to select pinned tool builds."""

    os: PlatformOS
    arch: PlatformArch

    @property
    def key(self) -> str:
        """Stable hyphenated identifier, e.g. ``'windows-x86_64'``."""
        return f"{self.os}-{self.arch}"

    @property
    def sys_platform(self) -> str:
        """Corresponding ``sys.platform`` string for executable naming."""
        if self.os == "windows":
            return "win32"
        if self.os == "macos":
            return "darwin"
        return "linux"


@dataclass(frozen=True, slots=True)
class ArchiveMember:
    """One executable extracted from a downloaded archive into ``<tools_dir>/bin/``.

    Attributes:
        binary_name: Target filename inside ``<tools_dir>/bin/`` (e.g. ``"ffmpeg.exe"``).
        member_suffix: Expected POSIX-style relative path suffix inside the archive (e.g.
            ``"bin/ffmpeg.exe"`` or ``"ffmpeg"``).
    """

    binary_name: str
    member_suffix: str


@dataclass(frozen=True, slots=True)
class ToolArtifact:
    """One pinned downloadable archive with its expected SHA-256 digest and extracted members."""

    filename: str
    url: str
    sha256: str
    archive_format: ArchiveFormat
    members: tuple[ArchiveMember, ...]
    size_bytes: int | None = None


@dataclass(frozen=True, slots=True)
class ToolSpec:
    """Pinned upstream release specification for one tool group on one platform."""

    tool: ToolGroup
    label: str
    version: str
    platform: PlatformKey
    source_name: str
    source_url: str
    license: str
    artifacts: tuple[ToolArtifact, ...]

    @property
    def binary_names(self) -> tuple[str, ...]:
        """All executable filenames installed into ``<tools_dir>/bin/`` by this spec."""
        return tuple(member.binary_name for art in self.artifacts for member in art.members)


_MIN_LINUX_GLIBC: Final = (2, 28)


def _parse_glibc_version(version_text: str) -> tuple[int, int] | None:
    parts = version_text.strip().split(".")
    if len(parts) < 2 or not (parts[0].isdigit() and parts[1].isdigit()):
        return None
    return (int(parts[0]), int(parts[1]))


def detect_platform(
    *,
    sys_platform: str | None = None,
    machine: str | None = None,
    libc_ver: tuple[str, str] | None = None,
) -> PlatformKey:
    """Detect and normalize the host OS and CPU architecture.

    On Linux hosts, also verifies that glibc >= 2.28 is present (required by the pinned
    BtbN FFmpeg and glibc TwitchDownloaderCLI builds; musl/Alpine hosts are rejected with an
    actionable error).

    Raises:
        UnsupportedPlatformError: The OS, CPU architecture, or Linux C library is unsupported.
    """
    raw_os = (sys.platform if sys_platform is None else sys_platform).strip().lower()
    raw_arch = (stdlib_platform.machine() if machine is None else machine).strip().lower()

    os_key = _OS_ALIASES.get(raw_os)
    if os_key is None and raw_os.startswith("linux"):
        os_key = "linux"
    arch_key = _ARCH_ALIASES.get(raw_arch)

    if os_key is None or arch_key is None:
        raise UnsupportedPlatformError(
            os_name=os_key or raw_os or "unknown",
            arch_name=arch_key or raw_arch or "unknown",
        )

    if os_key == "linux" and (sys_platform is None or libc_ver is not None):
        libc_name, libc_version = stdlib_platform.libc_ver() if libc_ver is None else libc_ver
        parsed = _parse_glibc_version(libc_version) if libc_name == "glibc" else None
        if parsed is None or parsed < _MIN_LINUX_GLIBC:
            found = f"{libc_name} {libc_version}".strip() or "non-glibc (e.g. musl/Alpine)"
            raise UnsupportedPlatformError(
                os_name=os_key,
                arch_name=arch_key,
                detail=(
                    f"Unsupported Linux C library ({found}) for pinned downloads; "
                    f"pinned Linux builds require glibc >= {_MIN_LINUX_GLIBC[0]}."
                    f"{_MIN_LINUX_GLIBC[1]}. Install FFmpeg and TwitchDownloaderCLI via your "
                    "system package manager or set AUTOCLIPPER_FFMPEG_PATH, "
                    "AUTOCLIPPER_FFPROBE_PATH and AUTOCLIPPER_TWITCH_DOWNLOADER_PATH."
                ),
            )

    return PlatformKey(os=os_key, arch=arch_key)


_BTBN_TAG: Final = "autobuild-2026-10-31-12-59"
_BTBN_BASE: Final = f"https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/{_BTBN_TAG}"
_BTBN_PAGE: Final = f"https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/{_BTBN_TAG}"

_GYAN_VERSION: Final = "9.0.2"
_GYAN_PAGE: Final = f"https://github.com/GyanD/codexffmpeg/releases/tag/{_GYAN_VERSION}"
_GYAN_URL: Final = (
    f"https://github.com/GyanD/codexffmpeg/releases/download/{_GYAN_VERSION}/"
    f"ffmpeg-{_GYAN_VERSION}-essentials_build.zip"
)

_MR_VERSION: Final = "9.1"
_MR_PAGE: Final = "https://ffmpeg.martin-riedl.de/"

_TD_VERSION: Final = "1.56.6"
_TD_BASE: Final = f"https://github.com/lay295/TwitchDownloader/releases/download/{_TD_VERSION}"
_TD_PAGE: Final = f"https://github.com/lay295/TwitchDownloader/releases/tag/{_TD_VERSION}"

_DENO_VERSION: Final = "2.9.8"
_DENO_BASE: Final = f"https://github.com/denoland/deno/releases/download/v{_DENO_VERSION}"
_DENO_PAGE: Final = f"https://github.com/denoland/deno/releases/tag/v{_DENO_VERSION}"

# (platform, Rust target triple, SHA-256, size in bytes) for each official Deno zip.
_DENO_BUILDS: Final[tuple[tuple[PlatformKey, str, str, int], ...]] = (
    (
        PlatformKey("windows", "x86_64"),
        "x86_64-pc-windows-msvc",
        "cba84b26e0df5ae7f74fc66b86a95b866872a86292ebd84fa1e959927edd93bf",
        42_917_472,
    ),
    (
        PlatformKey("windows", "arm64"),
        "aarch64-pc-windows-msvc",
        "b413b92b735b50c198e8fe3b85af1aa50e29d5f72e229aab701d132286e14cef",
        41_163_152,
    ),
    (
        PlatformKey("macos", "arm64"),
        "aarch64-apple-darwin",
        "9f0bf660393da2eaff044cdc7444cb08c73f235849b61d224d825a194ce7c98e",
        38_770_795,
    ),
    (
        PlatformKey("macos", "x86_64"),
        "x86_64-apple-darwin",
        "4b2f5edd2639b7470f034238b321d7002d8dfb4726d8558f52c17afac370eb2c",
        42_797_031,
    ),
    (
        PlatformKey("linux", "x86_64"),
        "x86_64-unknown-linux-gnu",
        "e890975bc2549807bbcc0b584ffafda72cc7c93349dd99c80483dd784f6c4609",
        41_963_064,
    ),
    (
        PlatformKey("linux", "arm64"),
        "aarch64-unknown-linux-gnu",
        "d49596c20b9788cf8f5d8ddf644103d4bde56ed239753f0bdb92ba9361d51905",
        40_120_596,
    ),
)


def _deno_spec(plat: PlatformKey, target: str, sha256: str, size_bytes: int) -> ToolSpec:
    binary = "deno.exe" if plat.os == "windows" else "deno"
    filename = f"deno-{target}.zip"
    return ToolSpec(
        tool="deno",
        label="Deno",
        version=_DENO_VERSION,
        platform=plat,
        source_name="denoland/deno (GitHub release)",
        source_url=_DENO_PAGE,
        license="MIT",
        artifacts=(
            ToolArtifact(
                filename=filename,
                url=f"{_DENO_BASE}/{filename}",
                sha256=sha256,
                archive_format="zip",
                size_bytes=size_bytes,
                members=(ArchiveMember(binary, binary),),
            ),
        ),
    )


PINNED_TOOLS: Final[dict[tuple[ToolGroup, PlatformKey], ToolSpec]] = {
    # --- FFmpeg & FFprobe --------------------------------------------------------------------
    ("ffmpeg", PlatformKey("windows", "x86_64")): ToolSpec(
        tool="ffmpeg",
        label="FFmpeg & FFprobe",
        version=_GYAN_VERSION,
        platform=PlatformKey("windows", "x86_64"),
        source_name="Gyan.dev (codexffmpeg essentials)",
        source_url=_GYAN_PAGE,
        license="GPL-3.0",
        artifacts=(
            ToolArtifact(
                filename=f"ffmpeg-{_GYAN_VERSION}-essentials_build.zip",
                url=_GYAN_URL,
                sha256="60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba",
                archive_format="zip",
                size_bytes=114_768_076,
                members=(
                    ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe"),
                    ArchiveMember("ffprobe.exe", "bin/ffprobe.exe"),
                ),
            ),
        ),
    ),
    ("ffmpeg", PlatformKey("windows", "arm64")): ToolSpec(
        tool="ffmpeg",
        label="FFmpeg & FFprobe",
        version="9.0.2",
        platform=PlatformKey("windows", "arm64"),
        source_name="BtbN/FFmpeg-Builds (winarm64-gpl-9.0)",
        source_url=_BTBN_PAGE,
        license="GPL-3.0",
        artifacts=(
            ToolArtifact(
                filename="ffmpeg-n9.0.2-39-g7adfbe40dc-winarm64-gpl-9.0.zip",
                url=f"{_BTBN_BASE}/ffmpeg-n9.0.2-39-g7adfbe40dc-winarm64-gpl-9.0.zip",
                sha256="8b3c394762f26716ccef03ac1b7ac76430759080e1255aa9bc01d74db590bcb5",
                archive_format="zip",
                size_bytes=136_603_040,
                members=(
                    ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe"),
                    ArchiveMember("ffprobe.exe", "bin/ffprobe.exe"),
                ),
            ),
        ),
    ),
    ("ffmpeg", PlatformKey("linux", "x86_64")): ToolSpec(
        tool="ffmpeg",
        label="FFmpeg & FFprobe",
        version="9.0.2",
        platform=PlatformKey("linux", "x86_64"),
        source_name="BtbN/FFmpeg-Builds (linux64-gpl-9.0)",
        source_url=_BTBN_PAGE,
        license="GPL-3.0",
        artifacts=(
            ToolArtifact(
                filename="ffmpeg-n9.0.2-39-g7adfbe40dc-linux64-gpl-9.0.tar.xz",
                url=f"{_BTBN_BASE}/ffmpeg-n9.0.2-39-g7adfbe40dc-linux64-gpl-9.0.tar.xz",
                sha256="73e29a56974ae5a651133a04584c7483b21afe941e17dc91d79814a758b608d3",
                archive_format="tar.xz",
                size_bytes=153_175_100,
                members=(
                    ArchiveMember("ffmpeg", "bin/ffmpeg"),
                    ArchiveMember("ffprobe", "bin/ffprobe"),
                ),
            ),
        ),
    ),
    ("ffmpeg", PlatformKey("linux", "arm64")): ToolSpec(
        tool="ffmpeg",
        label="FFmpeg & FFprobe",
        version="9.0.2",
        platform=PlatformKey("linux", "arm64"),
        source_name="BtbN/FFmpeg-Builds (linuxarm64-gpl-9.0)",
        source_url=_BTBN_PAGE,
        license="GPL-3.0",
        artifacts=(
            ToolArtifact(
                filename="ffmpeg-n9.0.2-39-g7adfbe40dc-linuxarm64-gpl-9.0.tar.xz",
                url=f"{_BTBN_BASE}/ffmpeg-n9.0.2-39-g7adfbe40dc-linuxarm64-gpl-9.0.tar.xz",
                sha256="6cad88ae5bcec356cfc5d7979a036cc4007128201928a0cf243df3db483276cc",
                archive_format="tar.xz",
                size_bytes=128_664_064,
                members=(
                    ArchiveMember("ffmpeg", "bin/ffmpeg"),
                    ArchiveMember("ffprobe", "bin/ffprobe"),
                ),
            ),
        ),
    ),
    ("ffmpeg", PlatformKey("macos", "arm64")): ToolSpec(
        tool="ffmpeg",
        label="FFmpeg & FFprobe",
        version=_MR_VERSION,
        platform=PlatformKey("macos", "arm64"),
        source_name="Martin Riedl FFmpeg Build Server (macOS arm64)",
        source_url=_MR_PAGE,
        license="GPL-3.0",
        artifacts=(
            ToolArtifact(
                filename="ffmpeg-9.1-macos-arm64.zip",
                url="https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip",
                sha256="1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1",
                archive_format="zip",
                members=(ArchiveMember("ffmpeg", "ffmpeg"),),
            ),
            ToolArtifact(
                filename="ffprobe-9.1-macos-arm64.zip",
                url="https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffprobe.zip",
                sha256="6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd",
                archive_format="zip",
                members=(ArchiveMember("ffprobe", "ffprobe"),),
            ),
        ),
    ),
    ("ffmpeg", PlatformKey("macos", "x86_64")): ToolSpec(
        tool="ffmpeg",
        label="FFmpeg & FFprobe",
        version=_MR_VERSION,
        platform=PlatformKey("macos", "x86_64"),
        source_name="Martin Riedl FFmpeg Build Server (macOS amd64)",
        source_url=_MR_PAGE,
        license="GPL-3.0",
        artifacts=(
            ToolArtifact(
                filename="ffmpeg-9.1-macos-x86_64.zip",
                url="https://ffmpeg.martin-riedl.de/download/macos/amd64/1795212433_9.1/ffmpeg.zip",
                sha256="35b3d82cccc2c1d644d49d15f5e57eb913a08ef68f798042c90eecec62c51f1e",
                archive_format="zip",
                members=(ArchiveMember("ffmpeg", "ffmpeg"),),
            ),
            ToolArtifact(
                filename="ffprobe-9.1-macos-x86_64.zip",
                url="https://ffmpeg.martin-riedl.de/download/macos/amd64/1795212433_9.1/ffprobe.zip",
                sha256="41ca7b7cba7992e33f1da3f1bf54db8ec103a4d387b1bfac3162062e8b1074ad",
                archive_format="zip",
                members=(ArchiveMember("ffprobe", "ffprobe"),),
            ),
        ),
    ),
    # --- TwitchDownloaderCLI -----------------------------------------------------------------
    ("twitch_downloader", PlatformKey("windows", "x86_64")): ToolSpec(
        tool="twitch_downloader",
        label="TwitchDownloaderCLI",
        version=_TD_VERSION,
        platform=PlatformKey("windows", "x86_64"),
        source_name="lay295/TwitchDownloader (GitHub release)",
        source_url=_TD_PAGE,
        license="MIT",
        artifacts=(
            ToolArtifact(
                filename=f"TwitchDownloaderCLI-{_TD_VERSION}-Windows-x64.zip",
                url=f"{_TD_BASE}/TwitchDownloaderCLI-{_TD_VERSION}-Windows-x64.zip",
                sha256="5372e234b986989f62063bc5eea9c5875ec55ddced0d01336347371a86722971",
                archive_format="zip",
                size_bytes=39_881_905,
                members=(ArchiveMember("TwitchDownloaderCLI.exe", "TwitchDownloaderCLI.exe"),),
            ),
        ),
    ),
    ("twitch_downloader", PlatformKey("macos", "arm64")): ToolSpec(
        tool="twitch_downloader",
        label="TwitchDownloaderCLI",
        version=_TD_VERSION,
        platform=PlatformKey("macos", "arm64"),
        source_name="lay295/TwitchDownloader (GitHub release)",
        source_url=_TD_PAGE,
        license="MIT",
        artifacts=(
            ToolArtifact(
                filename=f"TwitchDownloaderCLI-{_TD_VERSION}-MacOSArm64.zip",
                url=f"{_TD_BASE}/TwitchDownloaderCLI-{_TD_VERSION}-MacOSArm64.zip",
                sha256="63d9ec29d3c0a432e56d129892d362e9659c94acf03a0a928521a4e5a5cd9a93",
                archive_format="zip",
                size_bytes=36_780_208,
                members=(ArchiveMember("TwitchDownloaderCLI", "TwitchDownloaderCLI"),),
            ),
        ),
    ),
    ("twitch_downloader", PlatformKey("macos", "x86_64")): ToolSpec(
        tool="twitch_downloader",
        label="TwitchDownloaderCLI",
        version=_TD_VERSION,
        platform=PlatformKey("macos", "x86_64"),
        source_name="lay295/TwitchDownloader (GitHub release)",
        source_url=_TD_PAGE,
        license="MIT",
        artifacts=(
            ToolArtifact(
                filename=f"TwitchDownloaderCLI-{_TD_VERSION}-MacOS-x64.zip",
                url=f"{_TD_BASE}/TwitchDownloaderCLI-{_TD_VERSION}-MacOS-x64.zip",
                sha256="48e0b3a8d9c6321d46c85b045ec4b6c58b9f344a6955ed18b87d38ac699e1d83",
                archive_format="zip",
                size_bytes=37_602_263,
                members=(ArchiveMember("TwitchDownloaderCLI", "TwitchDownloaderCLI"),),
            ),
        ),
    ),
    ("twitch_downloader", PlatformKey("linux", "x86_64")): ToolSpec(
        tool="twitch_downloader",
        label="TwitchDownloaderCLI",
        version=_TD_VERSION,
        platform=PlatformKey("linux", "x86_64"),
        source_name="lay295/TwitchDownloader (GitHub release)",
        source_url=_TD_PAGE,
        license="MIT",
        artifacts=(
            ToolArtifact(
                filename=f"TwitchDownloaderCLI-{_TD_VERSION}-Linux-x64.zip",
                url=f"{_TD_BASE}/TwitchDownloaderCLI-{_TD_VERSION}-Linux-x64.zip",
                sha256="14f1e0ae471262da855ca89485100ad7d23a7bf2801c4ed7db4cb35a1921e7d7",
                archive_format="zip",
                size_bytes=34_390_095,
                members=(ArchiveMember("TwitchDownloaderCLI", "TwitchDownloaderCLI"),),
            ),
        ),
    ),
    ("twitch_downloader", PlatformKey("linux", "arm64")): ToolSpec(
        tool="twitch_downloader",
        label="TwitchDownloaderCLI",
        version=_TD_VERSION,
        platform=PlatformKey("linux", "arm64"),
        source_name="lay295/TwitchDownloader (GitHub release)",
        source_url=_TD_PAGE,
        license="MIT",
        artifacts=(
            ToolArtifact(
                filename=f"TwitchDownloaderCLI-{_TD_VERSION}-LinuxArm64.zip",
                url=f"{_TD_BASE}/TwitchDownloaderCLI-{_TD_VERSION}-LinuxArm64.zip",
                sha256="b14ced2f89c37ad05b6a30b678075068f7b04177b8a80f2307105803583f42b5",
                archive_format="zip",
                size_bytes=33_763_028,
                members=(ArchiveMember("TwitchDownloaderCLI", "TwitchDownloaderCLI"),),
            ),
        ),
    ),
    # --- Deno ----------------------------------------------------------------------------------
    **{("deno", build[0]): _deno_spec(*build) for build in _DENO_BUILDS},
}


def supported_platforms(tool: ToolGroup) -> tuple[str, ...]:
    """Return sorted ``os-arch`` platform identifiers that have a pinned build for ``tool``."""
    return tuple(sorted(plat.key for (name, plat) in PINNED_TOOLS if name == tool))


def get_tool_spec(tool: ToolGroup, platform: PlatformKey | None = None) -> ToolSpec:
    """Return the pinned `ToolSpec` for ``tool`` on ``platform`` (defaults to current host).

    Raises:
        UnsupportedPlatformError: No pinned build exists for ``(tool, platform)``.
    """
    resolved_platform = detect_platform() if platform is None else platform
    spec = PINNED_TOOLS.get((tool, resolved_platform))
    if spec is None:
        raise UnsupportedPlatformError(
            os_name=resolved_platform.os,
            arch_name=resolved_platform.arch,
            tool=tool,
            supported=supported_platforms(tool),
        )
    return spec
