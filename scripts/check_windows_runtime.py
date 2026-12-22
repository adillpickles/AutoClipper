"""Check that the installed packages bring their own Microsoft C++ runtime DLLs.

A clean Windows has no ``msvcp140.dll``, ``msvcp140_1.dll`` or ``vcomp140.dll``, but most
developer PCs and CI runners do, which hides a missing one. Run this with the environment to
check: it imports each native package in a fresh process and fails if one of those DLLs was
loaded from outside that environment and its Python.
"""

import argparse
import concurrent.futures
import ctypes
import importlib
import re
import subprocess
import sys
from ctypes import wintypes
from pathlib import Path

NATIVE_PACKAGES = (
    "av",
    "ctranslate2",
    "cv2",
    "lightgbm",
    "onnxruntime",
    "polars",
    "pyarrow",
    "sklearn",
)
RUNTIME_DLL = re.compile(r"(msvcp|vcruntime|vcomp|concrt|vccorlib)\d+.*\.dll", re.IGNORECASE)


def _loaded_modules() -> list[Path]:
    """Return the file of every DLL loaded in this process."""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
    process = wintypes.HANDLE(-1)  # this process
    handles = (wintypes.HMODULE * 4096)()
    needed = wintypes.DWORD()
    if not kernel32.K32EnumProcessModules(
        process, handles, ctypes.sizeof(handles), ctypes.byref(needed)
    ):
        raise ctypes.WinError(ctypes.get_last_error())  # type: ignore[attr-defined]
    modules: list[Path] = []
    buffer = ctypes.create_unicode_buffer(32768)
    for handle in handles[: needed.value // ctypes.sizeof(wintypes.HMODULE)]:
        if kernel32.GetModuleFileNameW(wintypes.HMODULE(handle), buffer, len(buffer)):
            modules.append(Path(buffer.value))
    return modules


def runtime_dlls_from_the_pc(package: str) -> list[Path]:
    """Import ``package`` as the app does and return the runtime DLLs that came from the PC."""
    importlib.import_module("autoclipper")
    importlib.import_module(package)
    own = [Path(sys.prefix).resolve(), Path(sys.base_prefix).resolve()]
    return [
        path
        for path in _loaded_modules()
        if RUNTIME_DLL.fullmatch(path.name)
        and not any(path.resolve().is_relative_to(folder) for folder in own)
    ]


def _check_in_new_process(package: str) -> str | None:
    result = subprocess.run(
        [sys.executable, __file__, "--one", package], capture_output=True, text=True, check=False
    )
    return None if result.returncode == 0 else (result.stdout + result.stderr).strip()


def main() -> int:
    """Check every native package, or only ``--one`` in this process."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--one", metavar="PACKAGE", help="Check one package in this process")
    args = parser.parse_args()
    if args.one:
        from_pc = runtime_dlls_from_the_pc(args.one)
        for path in from_pc:
            print(f"{args.one} loads {path}, which a clean Windows doesn't have.")
        return 1 if from_pc else 0

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        problems = [p for p in pool.map(_check_in_new_process, NATIVE_PACKAGES) if p]
    for problem in problems:
        print(problem)
    if not problems:
        print(f"All {len(NATIVE_PACKAGES)} native packages use AutoClipper's own runtime DLLs.")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
