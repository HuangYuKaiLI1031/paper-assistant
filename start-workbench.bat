@echo off
setlocal
node "%~dp0scripts\launch-ui.mjs" %*
if errorlevel 1 exit /b 1
