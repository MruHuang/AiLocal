@echo off
rem Double-click: create a new project for AI-assisted development (project development mode)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0new-project.ps1" %*
pause
