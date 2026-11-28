@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if errorlevel 1 (echo. & echo INSTALL FAILED - send the error above to Claude) else (echo. & echo Done.)
pause
