"""Keep a browser dropping its connection out of the `autoclipper serve` output.

On Windows, asyncio's proactor event loop reports every connection a browser closes mid-response
(a video range request it cancelled, a keep-alive socket it let go) as an error: "Exception in
callback _ProactorBasePipeTransport._call_connection_lost()" with a ``ConnectionResetError:
[WinError 10054]`` traceback. Nothing went wrong on the server; the client just left.
`quiet_connection_resets` lowers exactly those reports to DEBUG on the ``asyncio`` logger, so
they show only when that logger is set to DEBUG. Every other record passes unchanged.
"""

import logging
from typing import override

ASYNCIO_LOGGER = "asyncio"

# The loop callback that shuts the socket down once the peer is gone (asyncio/proactor_events.py).
_CONNECTION_LOST_CALLBACK = "_call_connection_lost"


def is_connection_reset_report(record: logging.LogRecord) -> bool:
    """Whether `record` is the event loop reporting a client that closed its connection."""
    if record.exc_info is None:
        return False
    error = record.exc_info[1]
    if not isinstance(error, ConnectionResetError):
        return False
    return _CONNECTION_LOST_CALLBACK in record.getMessage()


class ConnectionResetFilter(logging.Filter):
    """Lowers `is_connection_reset_report` records to DEBUG and passes everything else."""

    @override
    def filter(self, record: logging.LogRecord) -> bool:
        if not is_connection_reset_report(record):
            return True
        record.levelno = logging.DEBUG
        record.levelname = logging.getLevelName(logging.DEBUG)
        return logging.getLogger(record.name).isEnabledFor(logging.DEBUG)


def quiet_connection_resets() -> None:
    """Install `ConnectionResetFilter` on the ``asyncio`` logger (once, however often called)."""
    logger = logging.getLogger(ASYNCIO_LOGGER)
    if not any(isinstance(existing, ConnectionResetFilter) for existing in logger.filters):
        logger.addFilter(ConnectionResetFilter())
