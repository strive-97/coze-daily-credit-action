@echo off
rem Opens a normal Chrome window (not a Playwright-controlled one) with the dedicated profile.
rem Log in here once via the Feishu (doubao account) login button; the old coze.cn + volcengine SSO route no longer works.
rem Then close the window. The daily headless run in run-daily.bat reuses the cookies from this profile.
set "PROFILE=%LOCALAPPDATA%\coze-daily-profile"
set "CHROME=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" (
    echo Chrome was not found. Edit CHROME in this file to point at your browser.
    pause
    exit /b 1
)
start "" "%CHROME%" --user-data-dir="%PROFILE%" --no-first-run --no-default-browser-check https://lite.trae.cn/sign
