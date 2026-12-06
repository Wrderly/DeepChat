@echo off
rem One-click start for Windows: double-click this file, or run it from a terminal.
rem It checks Node.js and pnpm, installs dependencies when needed, starts the dev
rem server and opens the browser once the server is ready.
setlocal
cd /d "%~dp0"

set "PS=powershell"
where pwsh >nul 2>nul && set "PS=pwsh"

"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*

if errorlevel 1 pause

endlocal
