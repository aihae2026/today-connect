@echo off
rem ASCII only on purpose - see the install .bat next to this file.
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\uninstall.ps1"
if errorlevel 1 echo [X] Removal failed - see the messages above.
pause
