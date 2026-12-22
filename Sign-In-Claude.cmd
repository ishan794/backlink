@echo off
setlocal
cd /d "%~dp0"
node scripts\watch-backlinks.mjs --login
if errorlevel 1 pause
