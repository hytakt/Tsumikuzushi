@echo off
cd /d "%~dp0"
set "PATH=%PATH%;%ProgramFiles%\nodejs"
where node >nul 2>nul
if errorlevel 1 goto nonode
node --disable-warning=ExperimentalWarning src\index.mjs --open %*
if errorlevel 1 pause
exit /b
:nonode
echo Node.js was not found. Run setup.bat first.
pause
exit /b 1
