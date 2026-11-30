"""The serve command's filter for a browser dropping its connection (Windows WinError 10054)."""

import asyncio
import logging
from collections.abc import Iterator

import pytest

from autoclipper.api.server_logging import (
    ASYNCIO_LOGGER,
    ConnectionResetFilter,
    is_connection_reset_report,
    quiet_connection_resets,
)

# What the proactor loop's default exception handler logs when a browser goes away.
_CALLBACK = "Exception in callback _ProactorBasePipeTransport._call_connection_lost(None)"


def _reset() -> ConnectionResetError:
    return ConnectionResetError(
        10054, "An existing connection was forcibly closed by the remote host"
    )


@pytest.fixture
def asyncio_logger() -> Iterator[logging.Logger]:
    """The asyncio logger with the filter installed, restored afterwards."""
    logger = logging.getLogger(ASYNCIO_LOGGER)
    filters, level = list(logger.filters), logger.level
    quiet_connection_resets()
    yield logger
    logger.filters[:] = filters
    logger.setLevel(level)


def _report(message: str, error: BaseException) -> None:
    """Log `error` the way the event loop's default exception handler does."""
    loop = asyncio.new_event_loop()
    try:
        loop.call_exception_handler({"message": message, "exception": error})
    finally:
        loop.close()


def test_a_dropped_connection_is_lowered_to_debug_and_hidden(
    asyncio_logger: logging.Logger, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level(logging.WARNING, logger=ASYNCIO_LOGGER):
        _report(_CALLBACK, _reset())
    assert caplog.records == []


def test_a_dropped_connection_still_shows_when_asyncio_logs_debug(
    asyncio_logger: logging.Logger, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level(logging.DEBUG, logger=ASYNCIO_LOGGER):
        _report(_CALLBACK, _reset())
    # (The loop logs its own setup at DEBUG too.)
    (record,) = [r for r in caplog.records if r.exc_info is not None]
    assert record.getMessage().startswith(_CALLBACK)
    assert record.levelno == logging.DEBUG
    assert record.levelname == "DEBUG"


@pytest.mark.parametrize(
    ("message", "error"),
    [
        # Another callback failing with a reset is a real problem.
        ("Exception in callback Server._accept_connection()", _reset()),
        # The connection-lost callback failing with anything but a reset, too.
        (_CALLBACK, OSError(22, "Invalid argument")),
        (_CALLBACK, RuntimeError("boom")),
    ],
)
def test_other_errors_still_come_through(
    asyncio_logger: logging.Logger,
    caplog: pytest.LogCaptureFixture,
    message: str,
    error: BaseException,
) -> None:
    with caplog.at_level(logging.WARNING, logger=ASYNCIO_LOGGER):
        _report(message, error)
    (record,) = caplog.records
    assert record.levelno == logging.ERROR
    assert record.exc_info is not None
    assert record.exc_info[1] is error


def test_a_record_without_an_exception_is_left_alone() -> None:
    record = logging.LogRecord(ASYNCIO_LOGGER, logging.ERROR, __file__, 1, _CALLBACK, None, None)
    assert not is_connection_reset_report(record)
    assert ConnectionResetFilter().filter(record)
    assert record.levelno == logging.ERROR


def test_installs_once(asyncio_logger: logging.Logger) -> None:
    quiet_connection_resets()
    quiet_connection_resets()
    installed = [f for f in asyncio_logger.filters if isinstance(f, ConnectionResetFilter)]
    assert len(installed) == 1
