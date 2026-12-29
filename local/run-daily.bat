@echo off
rem Daily headless claim, invoked by the CozeDailyCredit scheduled task.
rem Output is appended to local\run.log.
setlocal
cd /d "%~dp0.."
rem Node was installed per-user; Playwright drives the installed Chrome instead of downloading its own browser.
if exist "%LOCALAPPDATA%\Programs\node\node.exe" set "PATH=%LOCALAPPDATA%\Programs\node;%PATH%"
if not defined PLAYWRIGHT_CHANNEL set PLAYWRIGHT_CHANNEL=chrome
if exist "%~dp0secrets.cmd" call "%~dp0secrets.cmd"
set COZE_PROFILE_DIR=%LOCALAPPDATA%\coze-daily-profile
set HEADLESS=true
echo ===== %DATE% %TIME% =====>> "%~dp0run.log"
node scripts\coze-daily.mjs>> "%~dp0run.log" 2>&1
set "RC=%ERRORLEVEL%"
rem endlocal alone always reports 0, which would hide failures from Task Scheduler.
endlocal & exit /b %RC%
