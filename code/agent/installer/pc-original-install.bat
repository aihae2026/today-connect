@echo off
rem ASCII only on purpose (cmd.exe console codepage). Messages live in the .ps1.
rem PC original mode: same program, config.json gets "mode":"pc". See scripts\install.ps1 header.
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" -PcMode
if errorlevel 1 echo [X] Setup failed - see the messages above.
pause
