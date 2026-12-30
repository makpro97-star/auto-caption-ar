@echo off
chcp 65001 >nul
setlocal EnableExtensions
rem ============================================================
rem  Auto Caption AR - Windows installer (unsigned, no admin)
rem  Copies the Premiere panel + frozen backend into the per-user
rem  Adobe CEP extensions folder and enables PlayerDebugMode.
rem  No Python, pip, FFmpeg or admin rights are needed.
rem  v1.1.1: verifies the backend really landed and runs; any
rem  missing file fails loudly instead of printing success.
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
echo  تثبيت إضافة الكابشن التلقائي لبريمير - ويندوز
echo  Auto Caption AR for Premiere Pro - Windows
echo ==============================================
echo.
echo قبل البدء: أغلق Adobe Premiere Pro تماماً إن كان مفتوحاً.
echo Before starting: close Adobe Premiere Pro completely.
echo.

rem ---- Verify the extracted package is complete ----------------
if not exist "%SOURCE_DIR%\CSXS\manifest.xml" goto :pkg_incomplete
if not exist "%SOURCE_DIR%\index.html" goto :pkg_incomplete
if not exist "%SOURCE_DIR%\backend-dist\autocaption-backend\autocaption-backend.exe" goto :pkg_no_backend
if not exist "%SOURCE_DIR%\backend-dist\autocaption-backend\_internal" goto :pkg_no_backend

echo [1/4] جاري نسخ الإضافة...
echo       %TARGET_DIR%
if not exist "%CEP_ROOT%" mkdir "%CEP_ROOT%" || goto :fail

rem Back up any previous version instead of deleting it.
if exist "%TARGET_DIR%" (
  for /f %%I in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "STAMP=%%I"
  if not defined STAMP set "STAMP=backup"
  echo       وجدت نسخة سابقة - أحفظها احتياطياً: auto-caption-premiere.backup-%STAMP%
  ren "%TARGET_DIR%" "auto-caption-premiere.backup-%STAMP%" || goto :locked
)

robocopy "%SOURCE_DIR%" "%TARGET_DIR%" /E /R:2 /W:2 /NFL /NDL /NJH /NJS /NP >nul
set "RC=%ERRORLEVEL%"
if %RC% GEQ 8 goto :copy_failed
echo       تم النسخ (robocopy code %RC%^).

rem ---- Verify critical files actually landed -------------------
if not exist "%TARGET_DIR%\CSXS\manifest.xml" goto :verify_failed
if not exist "%TARGET_DIR%\index.html" goto :verify_failed
if not exist "%BACKEND_EXE%" goto :verify_failed
if not exist "%TARGET_DIR%\backend-dist\autocaption-backend\_internal" goto :verify_failed

echo [2/4] تفعيل وضع إضافات Adobe CEP...
for %%V in (9 10 11 12 13 14) do (
  reg add "HKCU\Software\Adobe\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul 2>&1
)
echo       تم.

echo [3/4] فحص محرك التفريغ المدمج...
"%BACKEND_EXE%" --check > "%TEMP%\autocaption-check.json" 2>nul
if errorlevel 1 goto :check_failed
findstr /C:"\"faster_whisper_installed\": true" "%TEMP%\autocaption-check.json" >nul
if errorlevel 1 goto :check_failed
findstr /C:"\"ffmpeg_installed\": true" "%TEMP%\autocaption-check.json" >nul
if errorlevel 1 goto :check_failed
del "%TEMP%\autocaption-check.json" >nul 2>&1
echo       المحرك جاهز.

echo [4/4] اكتمل التثبيت بنجاح.
echo.
echo الخطوة التالية:
echo   1^) افتح Adobe Premiere Pro من جديد.
echo   2^) افتح: Window - Extensions - Auto Caption AR
echo   3^) أول توليد كابشن سينزّل نموذج small مرة واحدة (حوالي 490 ميغابايت^).
echo.
echo Next: open Premiere Pro, then Window - Extensions - Auto Caption AR.
echo.
pause
exit /b 0

:pkg_incomplete
echo [خطأ] مجلد auto-caption-premiere غير موجود أو ناقص بجانب المثبّت.
echo فك ضغط ملف ZIP كاملاً أولاً (كليك يمين - Extract All^)،
echo ثم شغّل install.bat من داخل المجلد المستخرج. لا تشغّله من داخل الزب.
echo [Error] auto-caption-premiere folder missing/incomplete next to installer.
echo Extract the ZIP fully first, then run install.bat inside the folder.
goto :fail

:pkg_no_backend
echo [خطأ] محرك التفريغ المدمج غير موجود داخل الحزمة المستخرجة:
echo       %SOURCE_DIR%\backend-dist\autocaption-backend\autocaption-backend.exe
echo الأسباب المحتملة:
echo   1^) فك الضغط ما اكتمل - أعد فك ضغط ZIP كاملاً من جديد.
echo   2^) الأنتي فايروس حجز ملف المحرك لأنه غير موقّع. افتح
echo      Windows Security - Virus ^& threat protection - Protection history
echo      وإذا لكيت autocaption-backend.exe اختر Restore / Allow،
echo      وبعدها أعد فك الضغط والتثبيت.
echo [Error] Bundled backend missing from the extracted package.
echo Re-extract the ZIP fully, or restore/allow the exe in Windows
echo Security protection history if antivirus quarantined it.
goto :fail

:locked
echo [خطأ] ما كدرت أبدّل النسخة السابقة - غالباً بريمير مفتوح وقافل ملفاتها.
echo أغلق Adobe Premiere Pro تماماً وأعد تشغيل install.bat.
echo [Error] Could not replace the previous version. Close Premiere Pro
echo completely and run install.bat again.
goto :fail

:copy_failed
echo [خطأ] فشل نسخ ملفات الإضافة (robocopy code %RC%^).
echo أغلق Adobe Premiere Pro تماماً، وتأكد أكو مساحة فارغة، وأعد المحاولة.
echo [Error] Copy failed (robocopy code %RC%^). Close Premiere Pro and retry.
goto :fail

:verify_failed
echo [خطأ] النسخ اكتمل ظاهرياً بس ملفات حرجة مفقودة من مجلد التثبيت:
echo       %TARGET_DIR%
echo الأسباب المحتملة:
echo   1^) الأنتي فايروس حجز ملف المحرك autocaption-backend.exe لأنه
echo      غير موقّع. افتح Windows Security - Virus ^& threat protection -
echo      Protection history، واختر Restore / Allow للملف،
echo      وبعدها أعد تشغيل install.bat.
echo   2^) بريمير جان مفتوح أثناء التثبيت وقفل بعض الملفات.
echo      أغلقه تماماً وأعد تشغيل install.bat.
echo   3^) فك ضغط ZIP ما جان كاملاً - أعد فك الضغط والتثبيت.
echo [Error] Critical files missing after copy. Check antivirus
echo protection history (restore/allow autocaption-backend.exe),
echo close Premiere Pro, re-extract the ZIP, then run install.bat again.
goto :fail

:check_failed
echo [خطأ] ملف المحرك موجود بس فحص التشغيل فشل:
echo       %BACKEND_EXE%
echo الأسباب المحتملة: الأنتي فايروس منع تشغيله أو حجز جزءاً منه،
echo أو النسخ ناقص. افتح Windows Security - Protection history
echo واسمح للملف إن وجدته محجوزاً، أغلق بريمير، وأعد تشغيل install.bat.
echo [Error] Backend exists but its self-check failed. Allow it in
echo Windows Security protection history, close Premiere, retry.
del "%TEMP%\autocaption-check.json" >nul 2>&1
goto :fail

:fail
echo.
echo توقّف التثبيت ولم يكتمل. نسختك السابقة محفوظة احتياطياً إن وجدت.
echo Installation did NOT complete. Any previous version was kept as backup.
echo.
pause
exit /b 1
