@echo off
rem Double-click to start Jarvis from this folder (start-jarvis.ps1 does the work; options: -Restart, -Build, -Shortcut).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-jarvis.ps1" %*
if errorlevel 1 pause
