"""AutoClipper: find, rank and export the highlights of a long Twitch VOD."""

import os
import sys
from importlib.metadata import version

if sys.platform == "win32":
    # LightGBM, CTranslate2 and ONNX Runtime need Microsoft's C++ runtime DLLs, which a clean
    # Windows doesn't have. The msvc-runtime package puts them here; Windows only looks if told.
    os.add_dll_directory(sys.prefix)

# Single-sourced from pyproject.toml through the installed package metadata.
__version__ = version("autoclipper")
