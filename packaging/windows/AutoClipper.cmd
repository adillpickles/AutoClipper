@echo off
setlocal DisableDelayedExpansion
title AutoClipper
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\demo.ps1" -Packaged %*
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
