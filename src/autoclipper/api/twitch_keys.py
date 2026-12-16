r"""Check and save the Twitch app's keys from the app (``PUT /api/v1/settings/twitch``, #355).

The first-run screen and Settings send the Client ID and Secret here. The server asks Twitch for
an app access token with them, and only when Twitch accepts them writes them to the ``.env`` file
the settings are read from (for the Windows app, ``%LOCALAPPDATA%\AutoClipper\.env``). The
running server uses them at once: everything that needs the keys asks a `TwitchKeyStore` instead
of holding the settings it started with. Values are never logged or sent back.
"""

import logging
import re
import threading
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Final

from fastapi import APIRouter, Request, Response
from pydantic import SecretStr

from autoclipper.api.origins import OriginCheck, origin_forbidden
from autoclipper.api.service import ApiException
from autoclipper.config import (
    ENV_FILE,
    ConfigError,
    Settings,
    TwitchCredentials,
    get_settings,
    save_env_values,
    twitch_keys_in_environment,
)
from autoclipper.ingest.twitch_api import (
    HelixClient,
    RetryPolicy,
    TwitchAPIError,
    TwitchAuthError,
)
from autoclipper.schemas import PreflightReport, SaveTwitchKeysRequest

log = logging.getLogger(__name__)

_JSON_TYPE: Final = "application/json; charset=utf-8"
_NO_STORE: Final = {"Cache-Control": "no-store"}
_KEY_PATTERN: Final = re.compile(r"[A-Za-z0-9]+")
"""Twitch Client IDs and secrets are letters and digits."""

# One quick retry: the person is waiting on the button.
_CHECK_RETRIES: Final = RetryPolicy(
    max_rate_limit_retries=0, max_transient_retries=1, backoff_base_s=1.0, backoff_max_s=1.0
)

type KeyCheck = Callable[[TwitchCredentials], None]
"""Raises `TwitchAuthError` when Twitch rejects the keys, `TwitchAPIError` when unsure."""


def check_with_twitch(credentials: TwitchCredentials) -> None:
    """Ask Twitch for an app access token with `credentials` (one network round trip)."""
    with HelixClient(credentials, retry_policy=_CHECK_RETRIES) as helix:
        helix.check_credentials()


class TwitchKeyStore:
    """The Twitch keys the running server uses: the ones it started with, or newer saved ones.

    Args:
        settings_provider: The settings the server runs with (``get_settings`` by default).
        env_file: The dotenv file keys are saved to.
        check: Checks keys with Twitch before they're saved.
        keys_in_environment: Whether the process environment sets a key, which would override
            the saved file on the next start.
    """

    def __init__(
        self,
        settings_provider: Callable[[], Settings] = get_settings,
        *,
        env_file: Path = ENV_FILE,
        check: KeyCheck = check_with_twitch,
        keys_in_environment: Callable[[], bool] = twitch_keys_in_environment,
    ) -> None:
        self._settings_provider = settings_provider
        self._env_file = env_file
        self._check = check
        self._keys_in_environment = keys_in_environment
        self._lock = threading.Lock()
        self._saved: TwitchCredentials | None = None

    def settings(self) -> Settings:
        """The server's settings, with the keys saved since it started (if any)."""
        settings = self._settings_provider()
        saved = self._saved
        if saved is None:
            return settings
        return settings.model_copy(
            update={
                "twitch_client_id": saved.client_id,
                "twitch_client_secret": saved.client_secret,
            }
        )

    def credentials(self) -> TwitchCredentials:
        """The keys to call Twitch with.

        Raises:
            MissingSettingError: No keys are set.
        """
        return self.settings().require_twitch_credentials()

    def save(self, client_id: str, client_secret: str) -> None:
        """Check the keys with Twitch, then save them and use them from now on.

        Raises:
            ApiException: ``409 twitch_keys_in_environment``, ``422 twitch_keys_rejected``,
                ``502 upstream_unavailable`` or ``500 twitch_keys_not_saved``.
        """
        client_id, client_secret = client_id.strip(), client_secret.strip()
        if self._keys_in_environment():
            raise ApiException(
                409,
                "twitch_keys_in_environment",
                "Your Twitch keys are set outside AutoClipper, so they can't be changed here.",
            )
        if not _KEY_PATTERN.fullmatch(client_id) or not _KEY_PATTERN.fullmatch(client_secret):
            raise ApiException(
                422,
                "twitch_keys_rejected",
                "Twitch keys are only letters and numbers. Copy them again from the Twitch "
                "developer console.",
                details={"reason": "format"},
            )
        credentials = TwitchCredentials(
            client_id=SecretStr(client_id), client_secret=SecretStr(client_secret)
        )
        try:
            self._check(credentials)
        except TwitchAuthError:
            raise ApiException(
                422,
                "twitch_keys_rejected",
                "Twitch didn't accept these keys. Check the Client ID and Secret, then try again.",
                details={"reason": "rejected"},
            ) from None
        except TwitchAPIError as exc:
            log.warning("couldn't check twitch keys: %s", type(exc).__name__)
            raise ApiException(
                502,
                "upstream_unavailable",
                "Couldn't reach Twitch to check the keys. Check your connection, then try again.",
            ) from None
        with self._lock:
            try:
                save_env_values(
                    {"TWITCH_CLIENT_ID": client_id, "TWITCH_CLIENT_SECRET": client_secret},
                    self._env_file,
                )
            except (OSError, ConfigError, ValueError) as exc:
                # The error type only: a ConfigError message names the file's path.
                log.error("couldn't save twitch keys: %s", type(exc).__name__)
                raise ApiException(
                    500,
                    "twitch_keys_not_saved",
                    "Twitch accepted the keys, but AutoClipper couldn't save them on this "
                    "computer. Try again.",
                ) from None
            self._saved = credentials
        log.info("saved twitch keys")


def create_twitch_keys_router(
    store: TwitchKeyStore,
    *,
    prefix: str,
    allowed_origins: Sequence[str],
    preflight: Callable[[], PreflightReport],
) -> APIRouter:
    """The ``PUT /settings/twitch`` route: check, save, then answer with fresh setup checks."""
    router = APIRouter(prefix=prefix)
    origins = OriginCheck(allowed_origins)

    @router.put("/settings/twitch", response_model=PreflightReport)
    def save_twitch_keys(http_request: Request, request: SaveTwitchKeysRequest) -> Response:
        # Another site must not swap in keys of its choosing.
        if not origins.allows(http_request):
            return origin_forbidden(
                "Changing the Twitch keys from this browser origin is not allowed."
            )
        store.save(request.client_id, request.client_secret)
        return Response(
            content=preflight().model_dump_json(),
            status_code=200,
            media_type=_JSON_TYPE,
            headers=_NO_STORE,
        )

    return router
