@echo off
setlocal
cd /d "%~dp0"

echo Starting Codex Session Manager...
echo URL: http://127.0.0.1:3210
echo Press Ctrl+C to stop the service.
echo.

call npm exec --package=. -- codex-session-manager web %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo Service exited with code %EXIT_CODE%.
  pause
)

exit /b %EXIT_CODE%