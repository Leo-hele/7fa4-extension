@echo off
setlocal enabledelayedexpansion
title Install VS Code extensions

echo ==== VS Code extension pack installer ====
echo.

set "VC="
for %%p in (code.cmd) do if exist "%%~$PATH:p" set "VC=%%~$PATH:p"
if not defined VC if exist "%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\code.cmd" set "VC=%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\code.cmd"
if not defined VC if exist "%ProgramFiles%\Microsoft VS Code\bin\code.cmd" set "VC=%ProgramFiles%\Microsoft VS Code\bin\code.cmd"

if not defined VC (
    echo [ERROR] VS Code "code" command not found.
    echo         Install VS Code first, or install the .vsix files manually:
    echo         VS Code - Extensions - "..." menu - Install from VSIX
    echo.
    pause
    exit /b 1
)

echo Using: !VC!
echo.

for %%f in ("%~dp0*.vsix") do (
    echo Installing %%~nxf ...
    call "!VC!" --install-extension "%%f" --force
    echo.
)

echo ==== Done. Restart VS Code to take effect. ====
echo.
echo Browser extensions are also in this folder:
echo   Asterveil-*.zip  (unzip, then load unpacked in chrome://extensions)
echo   Competitive-Companion folder  (load unpacked)
echo.
pause
