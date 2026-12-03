@echo off
rem ASCII only on purpose: cmd.exe reads this file with the console codepage.
rem Check only (dry run). Nothing is changed. All messages live in the .ps1.
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0reset-old-sync.ps1" %*
set RC=%ERRORLEVEL%
if not "%RC%"=="0" echo [!] Exit code %RC% - see the messages above.
pause
exit /b %RC%
