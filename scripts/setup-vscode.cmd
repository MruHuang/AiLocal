@echo off
rem Double-click: configure VS Code Continue to use an AiLocal server
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-vscode.ps1" %*
pause
