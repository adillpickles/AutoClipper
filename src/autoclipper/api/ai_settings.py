"""The AI helper's saved settings (#385): on/off, provider and the user's API key.

They live in one small JSON file, ``ai-helper.json``, in the server's output folder next to the
library database (the app's data folder in the downloaded app). The key is stored nowhere else:
not in the library database, results, exports, logs or API responses. On POSIX the file is
readable by its owner only; on Windows the per-user app data folder already is.

A missing or unreadable file means "off, no key", so a damaged file can never turn the helper on.
"""

import contextlib
import json
import logging
import os
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from pydantic import SecretStr

from autoclipper.fsutil import replace_with_retry
from autoclipper.models.ai_helper import DEFAULT_PROVIDER, PROVIDERS, AiHelperConfig

log = logging.getLogger(__name__)

FILE_NAME: Final = "ai-helper.json"
_VERSION: Final = 1
# Printable ASCII without spaces: every provider key we know looks like this. ``\Z``, not ``$``,
# which would also accept a trailing newline (a key that then breaks the Authorization header).
KEY_PATTERN: Final = re.compile(r"^[\x21-\x7e]{8,512}\Z")


@dataclass(frozen=True, slots=True)
class SavedAiHelper:
    """The saved settings. Its repr never shows the key."""

    enabled: bool = False
    provider: str = DEFAULT_PROVIDER
    api_key: SecretStr | None = None

    def __repr__(self) -> str:
        return (
            f"SavedAiHelper(enabled={self.enabled}, provider={self.provider!r}, "
            f"key_saved={self.api_key is not None})"
        )

    def config(self) -> AiHelperConfig | None:
        """The helper's configuration when it is on with a key for a known provider, else None."""
        provider = PROVIDERS.get(self.provider)
        if not self.enabled or self.api_key is None or provider is None:
            return None
        return AiHelperConfig(provider=provider, api_key=self.api_key)


def settings_path(output_dir: Path) -> Path:
    """Where the settings file lives for a server writing into `output_dir`."""
    return output_dir / FILE_NAME


def load(path: Path) -> SavedAiHelper:
    """The saved settings, or the defaults (off, no key) when there are none or they're bad."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return SavedAiHelper()
    except (OSError, ValueError) as exc:
        log.warning("AI helper settings unreadable (%s); the helper stays off", type(exc).__name__)
        return SavedAiHelper()
    if not isinstance(raw, dict):
        log.warning("AI helper settings unreadable; the helper stays off")
        return SavedAiHelper()
    enabled = raw.get("enabled") is True
    provider = raw.get("provider")
    key = raw.get("api_key")
    if not isinstance(provider, str) or provider not in PROVIDERS:
        provider = DEFAULT_PROVIDER
        enabled = False
    api_key = SecretStr(key) if isinstance(key, str) and KEY_PATTERN.fullmatch(key) else None
    return SavedAiHelper(
        enabled=enabled and api_key is not None, provider=provider, api_key=api_key
    )


def save(path: Path, saved: SavedAiHelper) -> None:
    """Write the settings atomically (a temporary file renamed into place), owner-only on POSIX.

    Raises:
        ValueError: The saved key isn't 8-512 printable ASCII characters with no spaces.
        OSError: The folder can't be written.
    """
    api_key = saved.api_key.get_secret_value() if saved.api_key is not None else None
    if api_key is not None and not KEY_PATTERN.fullmatch(api_key):
        # The message never repeats the key.
        raise ValueError("API key must be 8-512 printable ASCII characters with no spaces")
    body = {
        "version": _VERSION,
        "enabled": saved.enabled,
        "provider": saved.provider,
        "api_key": api_key,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".ai-helper-", suffix=".tmp", dir=path.parent)
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(body, handle)
        # mkstemp already creates the file 0600 on POSIX; this keeps it so if umask differed.
        with contextlib.suppress(OSError):
            tmp.chmod(0o600)
        replace_with_retry(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            tmp.unlink()
        raise


__all__ = ["FILE_NAME", "KEY_PATTERN", "SavedAiHelper", "load", "save", "settings_path"]
