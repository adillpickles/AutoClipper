@echo off
rem Double-click to set up and start AutoClipper on Windows: runs demo.ps1 next to this file
rem (double-clicking a .ps1 only opens it in Notepad). Options are passed on, e.g. demo.cmd -Mock
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0demo.ps1" %*
set "DEMO_EXIT=%ERRORLEVEL%"
echo.
if not "%DEMO_EXIT%"=="0" (
    echo AutoClipper did not start. Read the message above.
) else (
    echo AutoClipper keeps running in its two windows after this one closes.
)
echo Press any key to close this window.
pause >nul
exit /b %DEMO_EXIT%
