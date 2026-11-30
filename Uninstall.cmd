@echo off
setlocal
title LCSC Workbench Uninstaller
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install.ps1" -Uninstall %*
set "CODE=%ERRORLEVEL%"
echo.
if "%CODE%"=="0" (
    echo Uninstall completed. Your catalog and libraries were kept.
) else (
    echo Uninstall did not complete ^(exit code %CODE%^).
)
pause
exit /b %CODE%
