@echo off
setlocal
chcp 65001 >nul 2>nul
node "%~dp0scripts\launch-ui.mjs" %*
if not errorlevel 1 exit /b 0
echo " %* " | findstr /I /C:" --no-open " >nul
if not errorlevel 1 exit /b 1
echo.
echo [Paper Assistant] Failed to start workbench. See error message above and press any key to close...
pause >nul
exit /b 1
