"""Checks of the page in AutoClipper's own window, for smoke_windows_installer.py.

They need the window itself: only WebView2 knows ``app-region``, and only Windows says which points
move the window. The page is driven over WebView2's DevTools port, never with the real mouse.
"""

from __future__ import annotations

import base64
import ctypes
import json
import os
import signal
import socket
import struct
import sys
import time
import urllib.request
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from ctypes import wintypes
from typing import Any

WM_NCHITTEST = 0x0084
HTCLIENT = 1
HTCAPTION = 2
CWP_SKIPINVISIBLE = 0x0001
SWP_NOMOVE_NOZORDER_NOACTIVATE = 0x0016
PER_MONITOR_V2 = -4
NARROW_PAGE = "/settings"
"""A page that scrolls at the window's smallest size."""
WELCOME_DONE = "localStorage.setItem('autoclipper.onboarding', 'done')"
"""The welcome screen was closed (web/src/lib/onboarding.ts): a new library's covers every page."""
BROWSER_ARGUMENTS_VARIABLE = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"
BROWSER_ARGUMENTS_POLICY = r"Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"


@contextmanager
def devtools_port(exe_name: str, env: dict[str, str]) -> Iterator[int]:
    """Yield a port where WebView2 answers DevTools when ``exe_name`` starts with ``env``.

    From version 150 on, WebView2 ignores the environment variable when the app runs as an admin,
    as everything does on GitHub's runners. There only the machine's policy counts, so this sets
    it, and removes it at the end.
    """
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port: int = free.getsockname()[1]
    argument = f"--remote-debugging-port={port}"
    if sys.platform != "win32" or not ctypes.windll.shell32.IsUserAnAdmin():
        env[BROWSER_ARGUMENTS_VARIABLE] = argument
        yield port
        return
    import winreg

    env.pop(BROWSER_ARGUMENTS_VARIABLE, None)  # WebView2 skips the policy when it's set.
    with winreg.CreateKey(winreg.HKEY_LOCAL_MACHINE, BROWSER_ARGUMENTS_POLICY) as key:
        winreg.SetValueEx(key, exe_name, 0, winreg.REG_SZ, argument)
        try:
            yield port
        finally:
            winreg.DeleteValue(key, exe_name)


class DevTools:
    """Just enough of a DevTools client: one call at a time, over a local WebSocket."""

    def __init__(self, port: int, *, browser: bool = False) -> None:
        origin = f"http://127.0.0.1:{port}/json"
        with urllib.request.urlopen(origin + ("/version" if browser else ""), timeout=5) as answer:
            found: Any = json.load(answer)
        target = found if browser else next(item for item in found if item["type"] == "page")
        path = target["webSocketDebuggerUrl"].split(str(port), 1)[1]
        self._id = 0
        self._socket = socket.create_connection(("127.0.0.1", port), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        self._socket.sendall(
            f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\n"
            f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n".encode()
        )
        self._answers = self._socket.makefile("rb")
        while self._answers.readline().strip():
            pass

    def __enter__(self) -> DevTools:
        return self

    def __exit__(self, *_: object) -> None:
        self._answers.close()
        self._socket.close()

    def _read(self, size: int) -> bytes:
        data = self._answers.read(size)
        if len(data) < size:
            raise ConnectionError("The page went away.")
        return data

    def call(self, method: str, **params: object) -> dict[str, Any]:
        """Send one command and wait for its answer."""
        self._id += 1
        body = json.dumps({"id": self._id, "method": method, "params": params}).encode()
        size = (
            bytes([0x80 | len(body)]) if len(body) < 126 else b"\xfe" + struct.pack(">H", len(body))
        )
        self._socket.sendall(b"\x81" + size + bytes(4) + body)  # Masked with zeros.
        while True:
            length = self._read(2)[1] & 0x7F
            if length >= 126:
                wide = length == 127
                length = struct.unpack(">Q" if wide else ">H", self._read(8 if wide else 2))[0]
            answer = json.loads(self._read(length))
            if answer.get("id") == self._id:
                return answer["result"]

    def run(self, script: str) -> Any:  # noqa: ANN401 - whatever the script returns
        """Run a script in the page, and wait for it when it's a promise."""
        answer = self.call(
            "Runtime.evaluate", expression=script, awaitPromise=True, returnByValue=True
        )
        return answer["result"].get("value")


def _until(what: str, ready: Callable[[], bool], timeout_s: float = 15.0) -> None:
    last: object = None
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            last = ready()
            if last:
                return
        except (OSError, KeyError, StopIteration) as err:  # The page is just changing.
            last = err
        time.sleep(0.2)
    raise RuntimeError(f"{what} (last answer: {last!r}).")


def _hit(hwnd: int, x: int, y: int) -> int:
    """What Windows takes a point of the page for, whichever window of WebView2's lies there."""
    user32 = ctypes.windll.user32  # type: ignore[attr-defined]
    user32.ChildWindowFromPointEx.argtypes = [wintypes.HWND, wintypes.POINT, wintypes.UINT]
    user32.ChildWindowFromPointEx.restype = wintypes.HWND
    user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.SendMessageW.restype = ctypes.c_ssize_t
    screen = wintypes.POINT(x, y)
    user32.ClientToScreen(wintypes.HWND(hwnd), ctypes.byref(screen))
    window = hwnd
    while True:
        point = wintypes.POINT(screen.x, screen.y)
        user32.ScreenToClient(wintypes.HWND(window), ctypes.byref(point))
        child = user32.ChildWindowFromPointEx(window, point, CWP_SKIPINVISIBLE)
        if not child or child == window:
            break
        window = child
    where = ((screen.y & 0xFFFF) << 16) | (screen.x & 0xFFFF)
    return user32.SendMessageW(window, WM_NCHITTEST, 0, where)


def check_narrow_page(hwnd: int, debug_port: int, web_port: int) -> None:
    """At its smallest size the top row moves the window, but not the scroll bar or the menu's X."""
    user32 = ctypes.windll.user32  # type: ignore[attr-defined]
    user32.SetWindowPos.argtypes = [
        wintypes.HWND,
        wintypes.HWND,
        *[ctypes.c_int] * 4,
        wintypes.UINT,
    ]
    user32.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
    user32.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
    before = user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(PER_MONITOR_V2))
    try:
        # Smaller than the window lets itself be: that's its smallest size.
        user32.SetWindowPos(hwnd, None, 0, 0, 100, 100, SWP_NOMOVE_NOZORDER_NOACTIVATE)
        with DevTools(debug_port) as page:
            page.run(WELCOME_DONE)
            page.call("Page.navigate", url=f"http://127.0.0.1:{web_port}{NARROW_PAGE}")

        def expect(what: str, place: str, hit: int) -> None:
            def right() -> bool:
                with DevTools(debug_port) as page:
                    point = page.run(
                        f"(() => {{ const r = {place}; return r && [r.x + r.width / 2,"
                        " r.y + r.height / 2].map(n => Math.round(n * devicePixelRatio)) })()"
                    )
                return bool(point) and _hit(hwnd, point[0], point[1]) == hit

            _until(f"{what} should {'move the window' if hit == HTCAPTION else 'click'}", right)

        box = "document.querySelector('{}')?.getBoundingClientRect()"
        # Halfway between the top bar's first and last button there's nothing.
        expect("The top row", box.format(".app-topbar"), HTCAPTION)
        # Only the top of the scroll bar lies in the row.
        handle = box.format(".page-scrollbar > div")
        expect("The scroll bar's handle", f"new DOMRect({handle}.x, {handle}.y, 12, 8)", HTCLIENT)
        with DevTools(debug_port) as page:
            page.run("document.querySelector('.app-topbar button').click()")
        expect("The menu's X", box.format('[role="dialog"] button'), HTCLIENT)
        with DevTools(debug_port) as page:
            page.run("document.querySelector('[role=\"dialog\"] button').click()")
    finally:
        user32.SetThreadDpiAwarenessContext(before)


def check_comes_back(debug_port: int, web_port: int, api_port: int) -> None:
    """The page and WebView2's network process, with its cookies, end: the same page comes back."""
    signed_in = (
        f"fetch('http://127.0.0.1:{api_port}/api/v1/jobs', {{credentials: 'include'}})"
        ".then((answer) => answer.status, () => 0)"
    )
    address = f"http://127.0.0.1:{web_port}{NARROW_PAGE}"

    def state(page: DevTools) -> list[Any]:
        return [page.run("location.href"), page.run(signed_in)]

    with DevTools(debug_port) as page:
        page.run("window.beforeCrash = true")
        if state(page) != [address, 200]:
            raise RuntimeError(f"The window isn't signed in at {address}: {state(page)}.")
    with DevTools(debug_port, browser=True) as browser:
        running = browser.call("SystemInfo.getProcessInfo")["processInfo"]
    ended = [
        item for item in running if item["type"] in {"network.mojom.NetworkService", "renderer"}
    ]
    if len({item["type"] for item in ended}) != 2:
        raise RuntimeError(f"No network and page process to end: {running}.")
    for item in ended:
        os.kill(item["id"], signal.SIGTERM)  # Ends it at once on Windows.

    def back() -> bool:
        with DevTools(debug_port) as page:
            return not page.run("window.beforeCrash") and state(page) == [address, 200]

    _until("The window didn't come back signed in after its processes ended", back)
