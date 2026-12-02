"""Lets the export tests import their shared helpers (``caption_documents.py``).

pytest runs with ``--import-mode=importlib``, which doesn't put a test's folder on the import
path, so this folder is added here, before its test modules are collected.
"""

import sys
from pathlib import Path

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
