@echo off
rem Double-click to add API keys (runs add-api-keys.ps1 as Administrator)
net session >nul 2>&1
if %errorlevel% neq 0 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0add-api-keys.ps1" %*
pause
