@echo off
setlocal EnableExtensions
rem ============================================================
rem  Auto Caption AR - Windows installer (unsigned, no admin)
rem  Shipped as 1-INSTALL.bat so it cannot be confused with the
rem  text guides. Console text is English only: cmd.exe renders
rem  Arabic reversed/garbled even with chcp 65001. Arabic guide
rem  is in the .txt file next to this installer.
rem  v1.1.1: verifies the backend really landed and runs; any
rem  missing file fails loudly instead of printing success.
rem  v1.1.2: backup folder name is guaranteed unique (suffix
rem  loop), so repeat installs never collide with an old backup.
rem ============================================================

set "SCRIPT_DIR=%~dp0"
set "SOURCE_DIR=%SCRIPT_DIR%auto-caption-premiere"
if defined AUTO_CAPTION_CEP_ROOT (
  set "CEP_ROOT=%AUTO_CAPTION_CEP_ROOT%"
) else (
  set "CEP_ROOT=%APPDATA%\Adobe\CEP\extensions"
)
set "TARGET_DIR=%CEP_ROOT%\auto-caption-premiere"
set "BACKEND_EXE=%TARGET_DIR%\backend-dist\autocaption-backend\autocaption-backend.exe"

echo ==============================================
echo  Auto Caption AR for Premiere Pro - Windows
echo ==============================================
echo.
echo Before starting: close Adobe Premiere Pro completely.
echo.

rem ---- Verify the extracted package is complete ----------------
if not exist "%SOURCE_DIR%\CSXS\manifest.xml" goto :pkg_incomplete
if not exist "%SOURCE_DIR%\index.html" goto :pkg_incomplete
if not exist "%SOURCE_DIR%\backend-dist\autocaption-backend\autocaption-backend.exe" goto :pkg_no_backend
if not exist "%SOURCE_DIR%\backend-dist\autocaption-backend\_internal" goto :pkg_no_backend

echo [1/4] Copying the extension...
echo       %TARGET_DIR%
if not exist "%CEP_ROOT%" mkdir "%CEP_ROOT%" || goto :fail

rem Back up any previous version instead of deleting it.
rem The backup name is guaranteed unique: if a folder with the
rem timestamped name already exists (repeat installs, same-second
rem reruns, PowerShell unavailable), a -1, -2, ... suffix is added
rem until the name is free. Never reuse a fixed fallback name.
if not exist "%TARGET_DIR%" goto :after_backup
set "STAMP="
for /f %%I in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "STAMP=%%I"
if not defined STAMP set "STAMP=%RANDOM%-%RANDOM%"
set "BACKUP_NAME=auto-caption-premiere.backup-%STAMP%"
set /a BACKUP_N=0
:backup_name_loop
if not exist "%CEP_ROOT%\%BACKUP_NAME%" goto :backup_name_ready
set /a BACKUP_N+=1
set "BACKUP_NAME=auto-caption-premiere.backup-%STAMP%-%BACKUP_N%"
goto :backup_name_loop
:backup_name_ready
echo       Previous version found - keeping backup: %BACKUP_NAME%
ren "%TARGET_DIR%" "%BACKUP_NAME%" 2>nul
if not exist "%TARGET_DIR%" goto :after_backup
rem Rename failed even though the backup name is unique, so this
rem is not a name collision: files are probably locked. Wait a
rem moment (Premiere may still be closing) and retry once.
echo       Rename failed - waiting 2 seconds and retrying once...
timeout /t 2 /nobreak >nul 2>&1
if not exist "%TARGET_DIR%" goto :after_backup
ren "%TARGET_DIR%" "%BACKUP_NAME%" 2>nul
if exist "%TARGET_DIR%" goto :locked
:after_backup

robocopy "%SOURCE_DIR%" "%TARGET_DIR%" /E /R:2 /W:2 /NFL /NDL /NJH /NJS /NP >nul
set "RC=%ERRORLEVEL%"
if %RC% GEQ 8 goto :copy_failed
echo       Copy done (robocopy code %RC%^).

rem ---- Verify critical files actually landed -------------------
if not exist "%TARGET_DIR%\CSXS\manifest.xml" goto :verify_failed
if not exist "%TARGET_DIR%\index.html" goto :verify_failed
if not exist "%BACKEND_EXE%" goto :verify_failed
if not exist "%TARGET_DIR%\backend-dist\autocaption-backend\_internal" goto :verify_failed

echo [2/4] Enabling Adobe CEP extensions...
for %%V in (9 10 11 12 13 14) do (
  reg add "HKCU\Software\Adobe\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul 2>&1
)
echo       Done.

echo [3/4] Checking the built-in transcription engine...
"%BACKEND_EXE%" --check > "%TEMP%\autocaption-check.json" 2>nul
if errorlevel 1 goto :check_failed
findstr /C:"\"faster_whisper_installed\": true" "%TEMP%\autocaption-check.json" >nul
if errorlevel 1 goto :check_failed
findstr /C:"\"ffmpeg_installed\": true" "%TEMP%\autocaption-check.json" >nul
if errorlevel 1 goto :check_failed
del "%TEMP%\autocaption-check.json" >nul 2>&1
echo       ENGINE OK - backend is ready.

echo [4/4] Installation completed successfully.
echo.
echo Next steps:
echo   1^) Open Adobe Premiere Pro again.
echo   2^) Go to: Window - Extensions - Auto Caption AR
echo   3^) The first caption run downloads the "small" model once
echo      (about 490 MB^). After that it works offline.
echo.
pause
exit /b 0

:pkg_incomplete
echo [ERROR] The auto-caption-premiere folder next to this installer
echo is missing or incomplete.
echo Extract the ZIP fully first (right-click - Extract All^), then
echo run 1-INSTALL.bat from inside the extracted folder.
echo Do not run it from inside the ZIP preview.
goto :fail

:pkg_no_backend
echo [ERROR] The built-in engine is missing from the extracted package:
echo       %SOURCE_DIR%\backend-dist\autocaption-backend\autocaption-backend.exe
echo Possible causes:
echo   1^) The ZIP was not extracted fully - extract it again completely.
echo   2^) Antivirus quarantined the unsigned engine file. Open
echo      Windows Security - Virus ^& threat protection - Protection history
echo      If autocaption-backend.exe is listed, choose Restore / Allow,
echo      then extract and install again.
goto :fail

:locked
echo [ERROR] Could not move the previous version aside. The backup
echo folder name was unique, so this is not a name collision -
echo Premiere Pro is probably open and locking its files.
echo Close Adobe Premiere Pro completely and run 1-INSTALL.bat again.
goto :fail

:copy_failed
echo [ERROR] Copying the extension files failed (robocopy code %RC%^).
echo Close Adobe Premiere Pro completely, check free disk space,
echo then run 1-INSTALL.bat again.
goto :fail

:verify_failed
echo [ERROR] Copy finished but critical files are missing from:
echo       %TARGET_DIR%
echo Possible causes:
echo   1^) Antivirus quarantined autocaption-backend.exe (unsigned^).
echo      Open Windows Security - Virus ^& threat protection -
echo      Protection history, choose Restore / Allow for the file,
echo      then run 1-INSTALL.bat again.
echo   2^) Premiere Pro was open during install and locked files.
echo      Close it completely and run 1-INSTALL.bat again.
echo   3^) The ZIP was not extracted fully - extract and install again.
goto :fail

:check_failed
echo [ERROR] The engine file exists but its self-check failed:
echo       %BACKEND_EXE%
echo Antivirus may have blocked it or part of the copy is missing.
echo Open Windows Security - Protection history and allow the file
echo if it was quarantined, close Premiere Pro, then run
echo 1-INSTALL.bat again.
del "%TEMP%\autocaption-check.json" >nul 2>&1
goto :fail

:fail
echo.
echo Installation did NOT complete. Any previous version was kept
echo as a backup folder next to the extension.
echo.
pause
exit /b 1
