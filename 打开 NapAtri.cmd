@echo off
setlocal DisableDelayedExpansion
set "NODE=%~dp0runtime\node.exe"
if exist "%NODE%" goto entry
where.exe node.exe >nul 2>&1
if errorlevel 1 goto no_node
set "NODE=node.exe"
:entry
if /i "%~1"=="--check-install" goto check
"%NODE%" "%~dp0bot\webui.mjs" --open
if errorlevel 1 goto failed
exit /b 0
:check
"%NODE%" "%~dp0bot\main.mjs" --check-install
exit /b %errorlevel%
:no_node
echo Node.js 22.13+ is required. Keep the runtime folder next to this launcher.
pause
exit /b 1
:failed
echo NapAtri could not open its local console. See the error above.
pause
exit /b 1
