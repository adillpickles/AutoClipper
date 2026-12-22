"""AutoClipper: find, rank and export the highlights of a long Twitch VOD."""

import os
import sys

if sys.platform == "win32":
    # LightGBM, CTranslate2 and ONNX Runtime need Microsoft's C++ runtime DLLs, which a clean
    # Windows doesn't have. The msvc-runtime package puts them here; Windows only looks if told.
    os.add_dll_directory(sys.prefix)


def __getattr__(name: str) -> str:
    """``__version__``, from pyproject.toml through the installed package metadata.

    Looked up when it's asked for: searching the installed packages is slow, and most commands
    never show the version.
    """
    if name == "__version__":
        from importlib.metadata import version

        return version("autoclipper")
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
