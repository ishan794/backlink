@echo off
setlocal
cd /d "%~dp0marketing-engine"
call npm.cmd run start:monitored -- %*
if errorlevel 1 (
  echo Local startup failed. See ..\docs\agent-monitor.md.
  pause
  exit /b 1
)
