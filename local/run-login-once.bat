@echo off
rem One-time login: opens a visible Chrome window on the TRAE lite login modal.
rem Pick the Feishu login (doubao account) there; the login lives in COZE_PROFILE_DIR afterwards.
setlocal
cd /d "%~dp0.."
rem Node was installed per-user; Playwright drives the installed Chrome instead of downloading its own browser.
if exist "%LOCALAPPDATA%\Programs\node\node.exe" set "PATH=%LOCALAPPDATA%\Programs\node;%PATH%"
if not defined PLAYWRIGHT_CHANNEL set PLAYWRIGHT_CHANNEL=chrome
if exist "%~dp0secrets.cmd" call "%~dp0secrets.cmd"
set COZE_PROFILE_DIR=%LOCALAPPDATA%\coze-daily-profile
set COZE_TARGET_URL=https://lite.trae.cn/sign
set HEADLESS=false
rem Keep the window open up to 10 minutes so the SMS / QR login can be completed by hand.
set COZE_LOGIN_WAIT_SECONDS=600
node scripts\coze-daily.mjs
echo.
echo Done. Close the browser window if it is still open.
pause
endlocal
