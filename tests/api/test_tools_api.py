"""API tests for ``GET`` and ``POST /api/v1/tools/setup`` (`autoclipper.api.tools`)."""

import logging
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from autoclipper.api.app import API_PREFIX, create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.api.tools import ToolSetupManager
from autoclipper.config import Settings
from autoclipper.disk_space import InsufficientDiskSpaceError
from autoclipper.schemas import ToolSetupStatus
from autoclipper.tools.discovery import ConfiguredToolError, ResolvedTool, ToolName
from autoclipper.tools.installer import (
    ChecksumMismatchError,
    InstallProgress,
    ProgressCallback,
    ToolArchiveError,
    ToolDownloadError,
    ToolInstallError,
    ToolInstallOutcome,
)
from autoclipper.tools.manifest import (
    PlatformKey,
    ToolGroup,
    ToolSpec,
    UnsupportedPlatformError,
    get_tool_spec,
)


def _dummy_service(tmp_path: Path) -> MockService:
    dummy_file = tmp_path / "sample.mp4"
    dummy_file.write_bytes(b"fake")
    samples = SampleMedia(dummy_file)
    return MockService(samples=samples, output_dir=tmp_path / "artifacts", step_s=0.0)


def _wait_for_terminal(client: TestClient, timeout_s: float = 5.0) -> dict[str, object]:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        body = client.get(f"{API_PREFIX}/tools/setup").json()
        if body["state"] in {"done", "failed"}:
            return body
        time.sleep(0.02)
    raise AssertionError("tool setup did not finish in time")


def test_get_tools_setup_starts_idle_with_no_store(tmp_path: Path) -> None:
    manager = ToolSetupManager()
    with TestClient(create_app(_dummy_service(tmp_path), tool_setup=manager)) as client:
        response = client.get(f"{API_PREFIX}/tools/setup")

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    parsed = ToolSetupStatus.model_validate(response.json())
    assert parsed.state == "idle"
    assert parsed.items == ()
    assert parsed.error is None


def test_post_tools_setup_streams_progress_deduplicates_and_completes(tmp_path: Path) -> None:
    gate = threading.Event()
    calls: list[tuple[ToolGroup, bool]] = []

    def fake_install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        calls.append((tool, force))
        if on_progress is not None:
            on_progress(
                InstallProgress(
                    tool=tool,
                    label="FFmpeg & FFprobe" if tool == "ffmpeg" else "TwitchDownloaderCLI",
                    stage="downloading",
                    message=f"Downloading {tool}...",
                    bytes_downloaded=50,
                    bytes_total=100,
                )
            )
        gate.wait(timeout=3.0)
        return ToolInstallOutcome(
            tool=tool,
            label="FFmpeg & FFprobe" if tool == "ffmpeg" else "TwitchDownloaderCLI",
            version="9.0.2" if tool == "ffmpeg" else "1.56.5",
            status="installed",
            source_name="Fake",
            license="GPL-3.0" if tool == "ffmpeg" else "MIT",
            binaries=(tools_dir / "bin" / "secret-local-path-binary",),
        )

    manager = ToolSetupManager(
        missing_tools_fn=lambda _settings: ("ffmpeg", "twitch_downloader"),
        install_one_fn=fake_install,
    )
    with TestClient(create_app(_dummy_service(tmp_path), tool_setup=manager)) as client:
        first = client.post(f"{API_PREFIX}/tools/setup")
        assert first.status_code == 202
        assert first.headers["cache-control"] == "no-store"
        assert first.json()["state"] == "running"

        # Second POST while running returns 200 without starting a duplicate run.
        second = client.post(f"{API_PREFIX}/tools/setup")
        assert second.status_code == 200
        assert second.json()["state"] == "running"

        gate.set()
        done = _wait_for_terminal(client)

    assert done["state"] == "done"
    assert done["error"] is None
    assert calls == [("ffmpeg", False), ("twitch_downloader", False)]
    # Local filesystem paths never leak over HTTP.
    assert "secret-local-path-binary" not in str(done)
    assert str(tmp_path) not in str(done)


def test_post_tools_setup_returns_200_done_when_nothing_missing(tmp_path: Path) -> None:
    called = False

    def should_not_run(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        nonlocal called
        called = True
        raise AssertionError("should not be called")

    manager = ToolSetupManager(
        missing_tools_fn=lambda _settings: (),
        install_one_fn=should_not_run,
    )
    with TestClient(create_app(_dummy_service(tmp_path), tool_setup=manager)) as client:
        resp = client.post(f"{API_PREFIX}/tools/setup")

    assert resp.status_code == 200
    assert resp.json()["state"] == "done"
    assert resp.json()["items"] == []
    assert not called


def test_partial_platform_failure_still_installs_supported_tool_and_hides_paths(
    tmp_path: Path,
) -> None:
    def partial_install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del force, on_progress
        if tool == "ffmpeg":
            return ToolInstallOutcome(
                tool="ffmpeg",
                label="FFmpeg & FFprobe",
                version="9.0.2",
                status="installed",
                source_name="BtbN",
                license="GPL-3.0",
                binaries=(tools_dir / "bin" / "ffmpeg.exe",),
            )
        raise UnsupportedPlatformError(
            os_name="windows",
            arch_name="arm64",
            tool="twitch_downloader",
            supported=("windows-x86_64",),
        )

    manager = ToolSetupManager(
        missing_tools_fn=lambda _settings: ("ffmpeg", "twitch_downloader"),
        install_one_fn=partial_install,
    )
    with TestClient(create_app(_dummy_service(tmp_path), tool_setup=manager)) as client:
        resp = client.post(f"{API_PREFIX}/tools/setup")
        assert resp.status_code == 202
        final = _wait_for_terminal(client)

    assert final["state"] == "failed"
    assert final["error"] is not None
    assert final["error"]["code"] == "unsupported_platform"  # type: ignore[index]
    assert "Installed 1 of 2 tool(s)" in final["error"]["message"]  # type: ignore[index]
    by_tool = {item["tool"]: item for item in final["items"]}  # type: ignore[union-attr]
    assert by_tool["ffmpeg"]["stage"] == "done"
    assert by_tool["twitch_downloader"]["stage"] == "failed"
    assert str(tmp_path) not in str(final)


@pytest.mark.parametrize(
    ("exc", "expected_code"),
    [
        (
            ChecksumMismatchError("ffmpeg.zip", expected="a" * 64, actual="b" * 64),
            "checksum_mismatch",
        ),
        (ToolDownloadError("network down /secret/local/path"), "download_failed"),
        (
            InsufficientDiskSpaceError(
                what="install FFmpeg & FFprobe",
                needed_bytes=600_000_000,
                free_bytes=300_000_000,
            ),
            "insufficient_disk_space",
        ),
    ],
)
def test_installer_errors_map_to_sanitized_api_error_codes(
    tmp_path: Path, exc: Exception, expected_code: str
) -> None:
    def fail_install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del tool, tools_dir, force, on_progress
        raise exc

    manager = ToolSetupManager(
        settings_provider=lambda: Settings(),
        install_one_fn=fail_install,
    )
    with TestClient(create_app(_dummy_service(tmp_path), tool_setup=manager)) as client:
        resp = client.post(
            f"{API_PREFIX}/tools/setup",
            json={"tools": ["ffmpeg"], "force": True},
        )
        assert resp.status_code == 202
        final = _wait_for_terminal(client)

    assert final["state"] == "failed"
    assert final["error"]["code"] == expected_code  # type: ignore[index]
    assert "/secret/local/path" not in str(final)


def test_post_tools_setup_rejects_unknown_tool_name(tmp_path: Path) -> None:
    manager = ToolSetupManager()
    with TestClient(create_app(_dummy_service(tmp_path), tool_setup=manager)) as client:
        resp = client.post(f"{API_PREFIX}/tools/setup", json={"tools": ["unknown_tool"]})

    assert resp.status_code == 422
    assert resp.json()["error"]["code"] == "invalid_request"


def test_post_tools_setup_rejects_unapproved_browser_origin(tmp_path: Path) -> None:
    started = False

    def should_not_run(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        nonlocal started
        started = True
        raise AssertionError("should not run for disallowed origin")

    manager = ToolSetupManager(
        missing_tools_fn=lambda _s: ("ffmpeg",),
        install_one_fn=should_not_run,
    )
    app = create_app(
        _dummy_service(tmp_path),
        cors_origins=("http://localhost:3000",),
        tool_setup=manager,
    )
    with TestClient(app) as client:
        blocked = client.post(
            f"{API_PREFIX}/tools/setup",
            headers={"Origin": "https://evil.example"},
        )
        assert blocked.status_code == 403
        assert blocked.json()["error"]["code"] == "origin_not_allowed"
        assert not started


def test_close_cancels_remaining_tools_and_aborts_progress(tmp_path: Path) -> None:
    entered = threading.Event()
    resume = threading.Event()
    calls: list[ToolGroup] = []

    def gated_install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del force
        calls.append(tool)
        if tool == "ffmpeg":
            entered.set()
            resume.wait(timeout=3.0)
            if on_progress is not None:
                on_progress(
                    InstallProgress(
                        tool="ffmpeg",
                        label="FFmpeg & FFprobe",
                        stage="downloading",
                        message="Downloading...",
                        bytes_downloaded=10,
                        bytes_total=100,
                    )
                )
        return ToolInstallOutcome(
            tool=tool,
            label=tool,
            version="9.0.2",
            status="installed",
            source_name="Fake",
            license="GPL-3.0",
            binaries=(tools_dir / "bin" / "ffmpeg",),
        )

    manager = ToolSetupManager(
        missing_tools_fn=lambda _s: ("ffmpeg", "twitch_downloader"),
        install_one_fn=gated_install,
    )
    manager.start()
    assert entered.wait(timeout=3.0)
    close_thread = threading.Thread(target=manager.close, kwargs={"timeout_s": 3.0})
    close_thread.start()
    time.sleep(0.05)
    resume.set()
    close_thread.join(timeout=3.0)

    assert calls == ["ffmpeg"]
    final = manager.status()
    assert final.state == "failed"
    assert final.error is not None
    assert final.error.code == "setup_cancelled"


def test_post_tools_setup_installs_deno_by_name(tmp_path: Path) -> None:
    calls: list[ToolGroup] = []

    def fake_install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del force, on_progress
        calls.append(tool)
        return ToolInstallOutcome(
            tool=tool,
            label="Deno",
            version="2.9.8",
            status="installed",
            source_name="Fake",
            license="MIT",
            binaries=(tools_dir / "bin" / "deno.exe",),
        )

    manager = ToolSetupManager(settings_provider=lambda: Settings(), install_one_fn=fake_install)
    with TestClient(create_app(_dummy_service(tmp_path), tool_setup=manager)) as client:
        resp = client.post(f"{API_PREFIX}/tools/setup", json={"tools": ["deno"]})
        assert resp.status_code == 202
        final = _wait_for_terminal(client)

    assert final["state"] == "done"
    assert calls == ["deno"]
    assert [item["label"] for item in final["items"]] == ["Deno"]  # type: ignore[union-attr]


def test_a_missing_javascript_runtime_puts_deno_in_the_default_setup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.api import tools as api_tools

    missing_tools = api_tools._default_missing_tools  # pyright: ignore[reportPrivateUsage]
    monkeypatch.delenv("AUTOCLIPPER_DENO_PATH", raising=False)
    monkeypatch.setattr(api_tools, "youtube_runtime", lambda _s: None)
    assert "deno" in missing_tools(Settings())
    # A configured (even broken) Deno path wins over the managed copy: nothing to install.
    monkeypatch.setenv("AUTOCLIPPER_DENO_PATH", str(tmp_path / "deno.exe"))
    assert "deno" not in missing_tools(Settings())
    monkeypatch.delenv("AUTOCLIPPER_DENO_PATH")

    monkeypatch.setattr(api_tools, "youtube_runtime", lambda _s: object())
    assert "deno" not in missing_tools(Settings())


def _installed_outcome(tool: ToolGroup, tools_dir: Path) -> ToolInstallOutcome:
    label = {
        "ffmpeg": "FFmpeg & FFprobe",
        "twitch_downloader": "TwitchDownloaderCLI",
        "deno": "Deno",
    }[tool]
    version = {"ffmpeg": "9.0.2", "twitch_downloader": "1.56.6", "deno": "2.9.8"}[tool]
    return ToolInstallOutcome(
        tool=tool,
        label=label,
        version=version,
        status="installed",
        source_name="Fake",
        license="MIT",
        binaries=(tools_dir / "bin" / tool,),
    )


def _join_worker(manager: ToolSetupManager, timeout_s: float = 5.0) -> None:
    worker = manager._worker  # pyright: ignore[reportPrivateUsage]
    assert worker is not None
    worker.join(timeout_s)
    assert not worker.is_alive()


def _start_and_wait(manager: ToolSetupManager) -> ToolSetupStatus:
    status, started = manager.start()
    assert started
    assert status.state == "running"
    _join_worker(manager)
    return manager.status()


def test_default_missing_tools_reports_each_missing_group(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from autoclipper.api import tools as api_tools

    checked: list[str] = []

    def fake_resolve(name: str, *, settings: Settings) -> None:
        del settings
        checked.append(name)
        return None

    monkeypatch.setattr(api_tools, "resolve_tool", fake_resolve)
    monkeypatch.setattr(api_tools, "youtube_runtime", lambda _settings: None)

    missing = api_tools._default_missing_tools(Settings())  # pyright: ignore[reportPrivateUsage]

    assert missing == ("ffmpeg", "twitch_downloader", "deno")
    assert checked == ["ffmpeg", "ffprobe", "twitch_downloader"]


def test_default_missing_tools_honors_explicit_config_and_present_tools(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from autoclipper.api import tools as api_tools

    monkeypatch.setattr(api_tools, "youtube_runtime", lambda _settings: object())
    checked: list[str] = []

    def resolve_with_ffmpeg_error(name: ToolName, *, settings: Settings) -> ResolvedTool:
        del settings
        checked.append(name)
        if name == "ffmpeg":
            raise ConfiguredToolError(
                "ffmpeg", "AUTOCLIPPER_FFMPEG_PATH", Path("secret"), reason="does not exist"
            )
        return ResolvedTool(name=name, path=Path("tool"), source="path")

    monkeypatch.setattr(api_tools, "resolve_tool", resolve_with_ffmpeg_error)
    assert api_tools._default_missing_tools(Settings()) == ()  # pyright: ignore[reportPrivateUsage]
    assert checked == ["ffmpeg", "twitch_downloader"]

    checked.clear()

    def resolve_with_twitch_error(name: ToolName, *, settings: Settings) -> ResolvedTool:
        del settings
        checked.append(name)
        if name == "twitch_downloader":
            raise ConfiguredToolError(
                "twitch_downloader",
                "AUTOCLIPPER_TWITCH_DOWNLOADER_PATH",
                Path("secret"),
                reason="does not exist",
            )
        return ResolvedTool(name=name, path=Path("tool"), source="path")

    monkeypatch.setattr(api_tools, "resolve_tool", resolve_with_twitch_error)
    assert api_tools._default_missing_tools(Settings()) == ()  # pyright: ignore[reportPrivateUsage]
    assert checked == ["ffmpeg", "ffprobe", "twitch_downloader"]


def test_default_install_one_resolves_platform_spec_and_calls_installer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.api import tools as api_tools

    plat = PlatformKey("linux", "x86_64")
    spec = get_tool_spec("deno", plat)
    calls: list[tuple[object, ...]] = []
    expected = ToolInstallOutcome(
        tool="deno",
        label="Deno",
        version="2.9.8",
        status="installed",
        source_name="Fake",
        license="MIT",
        binaries=(tmp_path / "tools" / "bin" / "deno",),
    )
    tools_dir = tmp_path / "tools"

    def progress(_event: InstallProgress) -> None:
        del _event

    def fake_get_tool_spec(tool: ToolGroup, platform: PlatformKey | None = None) -> ToolSpec:
        calls.append(("spec", tool, platform))
        return spec

    def fake_install_tool(
        resolved_spec: ToolSpec,
        *,
        tools_dir: Path,
        force: bool = False,
        on_progress: ProgressCallback | None = None,
    ) -> ToolInstallOutcome:
        calls.append(("install", resolved_spec, tools_dir, force, on_progress))
        return expected

    monkeypatch.setattr(api_tools, "detect_platform", lambda: plat)
    monkeypatch.setattr(api_tools, "get_tool_spec", fake_get_tool_spec)
    monkeypatch.setattr(api_tools, "install_tool", fake_install_tool)

    outcome = api_tools._default_install_one(  # pyright: ignore[reportPrivateUsage]
        "deno", tools_dir, True, progress
    )

    assert outcome is expected
    assert calls == [
        ("spec", "deno", plat),
        ("install", spec, tools_dir, True, progress),
    ]


@pytest.mark.parametrize(
    ("exc", "expected_code", "expected_text"),
    [
        (
            ToolArchiveError("corrupt /secret/path"),
            "archive_invalid",
            "could not be extracted safely",
        ),
        (
            ToolInstallError("disk full /secret/path"),
            "tool_install_failed",
            "into the managed tools folder",
        ),
    ],
)
def test_tool_setup_maps_archive_and_install_errors(
    exc: Exception, expected_code: str, expected_text: str
) -> None:
    def fail_install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del tool, tools_dir, force, on_progress
        raise exc

    manager = ToolSetupManager(
        settings_provider=lambda: Settings(),
        missing_tools_fn=lambda _settings: ("ffmpeg",),
        install_one_fn=fail_install,
    )
    final = _start_and_wait(manager)

    assert final.state == "failed"
    assert final.error is not None
    assert final.error.code == expected_code
    assert expected_text in final.error.message
    assert "/secret/path" not in str(final)
    item = final.items[0]
    assert item.stage == "failed"
    assert item.error is not None
    assert item.error.code == expected_code
    assert item.message == item.error.message


def test_tool_setup_maps_unexpected_error_to_internal_error_and_logs(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.ERROR, logger="autoclipper.api.tools")

    def fail_install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del tool, tools_dir, force, on_progress
        raise RuntimeError("boom /secret/path")

    manager = ToolSetupManager(
        settings_provider=lambda: Settings(),
        missing_tools_fn=lambda _settings: ("ffmpeg",),
        install_one_fn=fail_install,
    )
    final = _start_and_wait(manager)

    assert final.state == "failed"
    assert final.error is not None
    assert final.error.code == "internal_error"
    assert final.error.message == (
        "Unexpected error while installing FFmpeg & FFprobe. Check the server logs and try again."
    )
    assert "/secret/path" not in str(final)
    assert final.items[0].error is not None
    assert final.items[0].error.code == "internal_error"
    records = [record for record in caplog.records if record.name == "autoclipper.api.tools"]
    assert len(records) == 1
    assert "unexpected error installing managed tool=ffmpeg" in records[0].getMessage()
    assert records[0].levelno == logging.ERROR
    assert records[0].exc_info is not None


def test_tool_setup_fails_when_default_tools_dir_cannot_be_resolved(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from autoclipper.api import tools as api_tools

    def fail_effective_tools_dir(_settings: Settings) -> Path:
        raise RuntimeError("no home")

    def should_not_run(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del tool, tools_dir, force, on_progress
        raise AssertionError("should not start a worker without a tools folder")

    monkeypatch.setattr(api_tools, "effective_tools_dir", fail_effective_tools_dir)
    manager = ToolSetupManager(
        settings_provider=lambda: Settings(),
        missing_tools_fn=lambda _settings: ("ffmpeg",),
        install_one_fn=should_not_run,
    )

    status, started = manager.start()

    assert not started
    assert status.state == "failed"
    assert status.items == ()
    assert status.error is not None
    assert status.error.code == "tool_install_failed"
    assert "AUTOCLIPPER_TOOLS_DIR" in status.error.message
    assert status.started_at is not None
    assert status.finished_at == status.started_at
    assert status.updated_at == status.started_at


def test_tool_setup_cancelled_before_next_tool_reports_partial_install() -> None:
    entered = threading.Event()
    calls: list[ToolGroup] = []
    managers: list[ToolSetupManager] = []

    def install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del force, on_progress
        calls.append(tool)
        managers[0]._closed.set()  # pyright: ignore[reportPrivateUsage]
        entered.set()
        return _installed_outcome(tool, tools_dir)

    manager = ToolSetupManager(
        settings_provider=lambda: Settings(),
        missing_tools_fn=lambda _settings: ("ffmpeg", "twitch_downloader"),
        install_one_fn=install,
    )
    managers.append(manager)
    status, started = manager.start()
    assert started
    assert status.state == "running"
    assert entered.wait(timeout=5.0)
    manager.close(timeout_s=5.0)

    final = manager.status()
    assert calls == ["ffmpeg"]
    assert final.state == "failed"
    assert final.error is not None
    assert final.error.code == "setup_cancelled"
    assert "Installed 1 of 2 tool(s)." in final.error.message
    assert "Tool setup was cancelled because the server is shutting down." in final.error.message
    by_tool = {item.tool: item for item in final.items}
    assert by_tool["ffmpeg"].stage == "done"
    assert by_tool["ffmpeg"].fraction == 1.0


def test_tool_setup_cancelled_while_installing_second_tool_keeps_first_error() -> None:
    calls: list[ToolGroup] = []
    managers: list[ToolSetupManager] = []

    def install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del tools_dir, force
        calls.append(tool)
        if tool == "ffmpeg":
            raise ToolInstallError("first failure /secret/path")
        managers[0]._closed.set()  # pyright: ignore[reportPrivateUsage]
        assert on_progress is not None
        on_progress(
            InstallProgress(
                tool=tool,
                label="TwitchDownloaderCLI",
                stage="downloading",
                message="Downloading...",
                bytes_downloaded=1,
                bytes_total=2,
            )
        )
        raise AssertionError("cancellation must abort the progress callback")

    manager = ToolSetupManager(
        settings_provider=lambda: Settings(),
        missing_tools_fn=lambda _settings: ("ffmpeg", "twitch_downloader"),
        install_one_fn=install,
    )
    managers.append(manager)

    final = _start_and_wait(manager)

    assert calls == ["ffmpeg", "twitch_downloader"]
    assert final.state == "failed"
    assert final.error is not None
    assert final.error.code == "tool_install_failed"
    assert "/secret/path" not in str(final)
    by_tool = {item.tool: item for item in final.items}
    assert by_tool["ffmpeg"].error is not None
    assert by_tool["ffmpeg"].error.code == "tool_install_failed"
    assert by_tool["twitch_downloader"].stage == "failed"
    assert by_tool["twitch_downloader"].error is not None
    assert by_tool["twitch_downloader"].error.code == "setup_cancelled"


def test_failed_progress_event_does_not_leak_raw_installer_message() -> None:
    def install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del tools_dir, force
        assert on_progress is not None
        on_progress(
            InstallProgress(
                tool=tool,
                label="FFmpeg & FFprobe",
                stage="failed",
                message="raw failure /secret/path",
            )
        )
        raise ToolInstallError("raw failure /secret/path")

    manager = ToolSetupManager(
        settings_provider=lambda: Settings(),
        missing_tools_fn=lambda _settings: ("ffmpeg",),
        install_one_fn=install,
    )

    final = _start_and_wait(manager)

    assert final.state == "failed"
    item = final.items[0]
    assert item.stage == "failed"
    assert item.error is not None
    assert item.error.code == "tool_install_failed"
    assert item.message == item.error.message
    assert "/secret/path" not in str(final)


def test_multiple_tool_failures_keep_first_error_and_each_item_error() -> None:
    def install(
        tool: ToolGroup,
        tools_dir: Path,
        force: bool,
        on_progress: ProgressCallback | None,
    ) -> ToolInstallOutcome:
        del tools_dir, force, on_progress
        if tool == "ffmpeg":
            raise ToolInstallError("first /secret/path")
        raise ToolDownloadError("second /secret/path")

    manager = ToolSetupManager(
        settings_provider=lambda: Settings(),
        missing_tools_fn=lambda _settings: ("ffmpeg", "twitch_downloader"),
        install_one_fn=install,
    )

    final = _start_and_wait(manager)

    assert final.state == "failed"
    assert final.error is not None
    assert final.error.code == "tool_install_failed"
    assert "Could not install FFmpeg & FFprobe" in final.error.message
    assert "Installed 1 of 2" not in final.error.message
    assert "/secret/path" not in str(final)
    by_tool = {item.tool: item for item in final.items}
    assert by_tool["ffmpeg"].error is not None
    assert by_tool["ffmpeg"].error.code == "tool_install_failed"
    assert by_tool["twitch_downloader"].stage == "failed"
    assert by_tool["twitch_downloader"].error is not None
    assert by_tool["twitch_downloader"].error.code == "download_failed"
