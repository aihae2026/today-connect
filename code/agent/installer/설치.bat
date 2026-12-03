@echo off
rem ASCII only on purpose: cmd.exe reads this file with the console codepage,
rem so any Korean text here can turn into garbage. All messages live in the .ps1.
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1"
if errorlevel 1 echo [X] Setup failed - see the messages above.
pause
