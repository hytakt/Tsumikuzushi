@echo off
rem Installs Claude Code with winget if it is missing, then opens the login page.
set "PATH=%PATH%;%USERPROFILE%\.local\bin;%LOCALAPPDATA%\Microsoft\WinGet\Links;%APPDATA%\npm"
where claude >nul 2>nul
if not errorlevel 1 goto login
where winget >nul 2>nul
if errorlevel 1 goto nowinget
echo Installing Claude Code...
winget install --id Anthropic.ClaudeCode --exact --source winget
where claude >nul 2>nul
if errorlevel 1 goto failed
:login
echo.
echo Log in to Claude in the browser window that opens.
call claude auth login
if errorlevel 1 goto failed
echo.
echo Done. Go back to the app and open the dialog again.
pause
exit /b
:nowinget
echo winget was not found. See https://code.claude.com/docs/en/setup
pause
exit /b 1
:failed
echo Setup did not finish. See the message above.
pause
exit /b 1
