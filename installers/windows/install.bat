@echo off
chcp 65001 >nul
setlocal EnableExtensions
rem ============================================================
rem  Auto Caption AR - Windows installer (unsigned, no admin)
rem  Copies the Premiere panel + frozen backend into the per-user
rem  Adobe CEP extensions folder and enables PlayerDebugMode.
rem  No Python, pip, FFmpeg or admin rights are needed.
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

if not exist "%SOURCE_DIR%\CSXS\manifest.xml" (
  echo [خطأ] مجلد auto-caption-premiere غير موجود بجانب المثبّت.
  echo فك ضغط ملف ZIP كاملاً أولاً، ثم شغّل install.bat من داخل المجلد.
  echo [Error] auto-caption-premiere folder not found next to the installer.
  echo Extract the ZIP fully first, then run install.bat inside the folder.
  goto :fail
)
if not exist "%SOURCE_DIR%\backend-dist\autocaption-backend\autocaption-backend.exe" (
  echo [خطأ] محرك التفريغ المدمج غير موجود داخل الحزمة.
  echo [Error] Bundled backend executable is missing from this package.
  goto :fail
)

echo [1/4] جاري نسخ الإضافة...
echo       %TARGET_DIR%
if not exist "%CEP_ROOT%" mkdir "%CEP_ROOT%" || goto :fail

rem Back up any previous version instead of deleting it.
if exist "%TARGET_DIR%" (
  for /f %%I in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "STAMP=%%I"
  if not defined STAMP set "STAMP=backup"
  echo       وجدت نسخة سابقة - أحفظها احتياطياً: auto-caption-premiere.backup-%STAMP%
  ren "%TARGET_DIR%" "auto-caption-premiere.backup-%STAMP%" || goto :fail
)

robocopy "%SOURCE_DIR%" "%TARGET_DIR%" /E /NFL /NDL /NJH /NJS /NP >nul
if %ERRORLEVEL% GEQ 8 (
  echo [خطأ] فشل نسخ ملفات الإضافة.
  echo [Error] Failed to copy the extension files.
  goto :fail
)
echo       تم النسخ بنجاح.

echo [2/4] تفعيل وضع إضافات Adobe CEP...
for %%V in (9 10 11 12 13 14) do (
  reg add "HKCU\Software\Adobe\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul 2>&1
)
echo       تم.

echo [3/4] فحص محرك التفريغ المدمج...
if exist "%BACKEND_EXE%" (
  "%BACKEND_EXE%" --check > "%TEMP%\autocaption-check.json" 2>nul
  findstr /C:"\"faster_whisper_installed\": true" "%TEMP%\autocaption-check.json" >nul
  if errorlevel 1 (
    echo       [تنبيه] المحرك لم يجتز الفحص. جرّب فتح اللوحة داخل بريمير،
    echo       وإذا ظهر خطأ أعد التثبيت من ملف ZIP جديد.
  ) else (
    echo       المحرك جاهز.
  )
  del "%TEMP%\autocaption-check.json" >nul 2>&1
) else (
  echo       [تنبيه] ملف المحرك غير موجود بعد النسخ.
)

echo [4/4] اكتمل التثبيت بنجاح.
echo.
echo الخطوة التالية:
echo   1^) أغلق Adobe Premiere Pro إن كان مفتوحاً، ثم افتحه من جديد.
echo   2^) افتح: Window - Extensions - Auto Caption AR
echo   3^) أول توليد كابشن سينزّل نموذج small مرة واحدة (حوالي 490 ميغابايت).
echo.
echo Next: restart Premiere Pro, then Window - Extensions - Auto Caption AR.
echo.
pause
exit /b 0

:fail
echo.
echo توقّف التثبيت. لم يتم حذف نسختك السابقة إن وجدت.
echo Installation stopped. Any previous version was kept.
echo.
pause
exit /b 1
