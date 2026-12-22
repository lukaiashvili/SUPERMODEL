@echo off
rem Opens an ARGUS backup with the tar that is built into Windows. Nothing has to be installed.
rem Keep this file next to the ZIP and double-click it: it takes the newest ARGUS_BACKUP_*.zip here, or drop a ZIP onto it.
setlocal DisableDelayedExpansion
title ARGUS Backup
set "ZIP=%~1"
if not defined ZIP for /f "delims=" %%f in ('dir /b /a-d /o-d "%~dp0ARGUS_BACKUP_*.zip" 2^>nul') do if not defined ZIP set "ZIP=%~dp0%%f"
if not defined ZIP echo No ARGUS_BACKUP_*.zip was found next to this file.& goto :fail
for %%f in ("%ZIP%") do set "OUT=%%~dpnf"
rem Explorer's "Extract All" fails on AES-256 and leaves an empty folder. rd without /s removes only an empty one.
rd "%OUT%" 2>nul
if exist "%OUT%\" echo This folder already exists: "%OUT%"& echo Delete or rename it first.& goto :fail
echo Opening "%ZIP%"
echo Type the backup password and press Enter. The letters are not shown.
echo If it asks again, the password was wrong. Close the window to stop.
mkdir "%OUT%" || goto :fail
"%SystemRoot%\System32\tar.exe" -xf "%ZIP%" -C "%OUT%"
if errorlevel 1 rd /s /q "%OUT%"& echo.& echo Not opened: the password is wrong or the file is damaged.& goto :fail
"%SystemRoot%\System32\tar.exe" -xf "%OUT%\ARGUS_BACKUP_CONTENTS.zip" -C "%OUT%"
if errorlevel 1 rd /s /q "%OUT%"& echo Not opened: the contents could not be unpacked. Is the disk full?& goto :fail
del "%OUT%\ARGUS_BACKUP_CONTENTS.zip"
echo.
echo Opened: "%OUT%"
echo To restore, read RESTORE.md there and run restore.cmd.
echo The folder holds every secret of the project. Delete it when you are done.
if not defined ARGUS_NO_PAUSE start "" "%OUT%"& pause
exit /b 0
:fail
if not defined ARGUS_NO_PAUSE pause
exit /b 1