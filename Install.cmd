@echo off
setlocal
title LCSC Workbench Installer
set "SCRIPT=%~dp0Install.ps1"
if "%~1"=="" (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -Interactive
    set "CODE=%ERRORLEVEL%"
    echo.
    if not "%CODE%"=="0" (
        echo Installation did not complete ^(exit code %CODE%^).
    )
    pause
    exit /b %CODE%
) else (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" %*
    exit /b %ERRORLEVEL%
)
