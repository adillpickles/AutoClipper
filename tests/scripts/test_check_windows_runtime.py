import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "check_windows_runtime.py"


@pytest.mark.skipif(sys.platform != "win32", reason="Windows' C++ runtime DLLs")
@pytest.mark.parametrize("package", ["cv2", "lightgbm"])
def test_ranking_and_facecams_bring_their_own_cpp_runtime(package: str) -> None:
    result = subprocess.run(
        [sys.executable, str(SCRIPT), "--one", package], capture_output=True, text=True, check=False
    )

    assert result.returncode == 0, result.stdout + result.stderr
