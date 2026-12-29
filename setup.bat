@echo off
rem First-time setup: installs Node.js LTS with winget if it is missing, then starts the app.
cd /d "%~dp0"
set "PATH=%PATH%;%ProgramFiles%\nodejs"
where node >nul 2>nul
if not errorlevel 1 goto run
where winget >nul 2>nul
if errorlevel 1 goto nowinget
echo Installing Node.js LTS...
winget install --id OpenJS.NodeJS.LTS --exact --source winget
where node >nul 2>nul
if errorlevel 1 goto failed
:run
call "%~dp0start.bat"
exit /b
:nowinget
echo winget was not found. Install Node.js LTS from https://nodejs.org/
pause
exit /b 1
:failed
echo Node.js was not installed. See the message above.
pause
exit /b 1
