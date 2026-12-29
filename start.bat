@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 22.13+ is required: https://nodejs.org/ & pause & exit /b 1)
node --disable-warning=ExperimentalWarning src\index.mjs --open %*
if errorlevel 1 pause
