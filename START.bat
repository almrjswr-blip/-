@echo off
chcp 65001 >nul
title B4L Portal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
    echo Node.js is not installed. Download it from https://nodejs.org then run this file again.
    pause
    exit /b 1
)
if not exist ".env" (
    copy ".env.example" ".env" >nul
    start "" notepad ".env"
    echo Fill in the Discord settings in Notepad and save the file, then come back here.
    pause
)
node --disable-warning=ExperimentalWarning server.js --open
pause
