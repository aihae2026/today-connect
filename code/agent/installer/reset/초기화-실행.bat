@echo off
rem ASCII only on purpose: cmd.exe reads this file with the console codepage.
rem EXECUTE mode: backup to the folder you choose (USB), verify, then delete.
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0reset-old-sync.ps1" -Execute %*
set RC=%ERRORLEVEL%
if not "%RC%"=="0" echo [!] Exit code %RC% - see the messages above.
pause
exit /b %RC%
