@echo off
where node >nul 2>&1 || (echo Node.js 22 or newer is needed: https://nodejs.org & pause & exit /b 1)
node "%~dp0restore.mjs" %*
set R=%ERRORLEVEL%
pause
exit /b %R%
