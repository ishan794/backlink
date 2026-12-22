@echo off
setlocal
cd /d "%~dp0"
node scripts\watch-backlinks.mjs %*
if errorlevel 1 (
  echo Monitor stopped. Check the reason above and docs\agent-monitor.md.
  pause
  exit /b 1
)
