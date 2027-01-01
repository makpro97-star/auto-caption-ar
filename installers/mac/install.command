#!/bin/bash
# Auto Caption AR — مثبّت ماك (بدون توقيع، بدون كلمة سر)
# ينسخ اللوحة + محرك التفريغ المدمج إلى مجلد إضافات Adobe CEP،
# يفعّل PlayerDebugMode، ويحتفظ بنسخة احتياطية من أي نسخة سابقة.
# لا يحتاج Python ولا Homebrew ولا FFmpeg.

set -u
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SOURCE_DIR="$SCRIPT_DIR/auto-caption-premiere"
CEP_ROOT="${AUTO_CAPTION_CEP_ROOT:-$HOME/Library/Application Support/Adobe/CEP/extensions}"
TARGET_DIR="$CEP_ROOT/auto-caption-premiere"
STAGING_ROOT=""

pause_if_needed() {
  if [ "${AUTO_CAPTION_NO_PAUSE:-0}" != "1" ]; then
    printf '\nاضغط Enter للإغلاق...'
    read -r _ || true
  fi
}

cleanup() {
  if [ -n "$STAGING_ROOT" ] && [ -d "$STAGING_ROOT" ]; then
    rm -rf "$STAGING_ROOT"
  fi
}
trap cleanup EXIT

fail() {
  printf '\n❌ توقّف التثبيت: %s\n' "$1" >&2
  printf 'ما انمسح شي من نسختك الحالية إذا كانت موجودة.\n' >&2
  pause_if_needed
  exit 1
}

step() { printf '\n▶ %s\n' "$1"; }

printf '==============================================\n'
printf ' تثبيت إضافة الكابشن التلقائي لبريمير — ماك\n'
printf '==============================================\n'

[ -f "$SOURCE_DIR/CSXS/manifest.xml" ] \
  || fail "مجلد auto-caption-premiere مو موجود بصف المثبّت. فك ضغط الزب كامل أولاً."
[ -e "$SOURCE_DIR/backend-dist/autocaption-backend/autocaption-backend" ] \
  || fail "محرك التفريغ المدمج مو موجود داخل الحزمة."

step "أجهّز نسخة جديدة بمجلد مؤقت قبل ما ألمس النسخة الحالية..."
mkdir -p "$CEP_ROOT" || fail "ما كدرت أنشئ مجلد إضافات Adobe CEP."
STAGING_ROOT="$(mktemp -d "$CEP_ROOT/.auto-caption-installing.XXXXXX")" \
  || fail "ما كدرت أنشئ مجلد التجهيز المؤقت."
STAGED_PLUGIN="$STAGING_ROOT/auto-caption-premiere"
mkdir -p "$STAGED_PLUGIN" || fail "ما كدرت أنشئ مجلد الإضافة المؤقت."

if command -v ditto >/dev/null 2>&1; then
  ditto "$SOURCE_DIR" "$STAGED_PLUGIN" || fail "فشل نسخ ملفات الإضافة."
else
  cp -R "$SOURCE_DIR/." "$STAGED_PLUGIN/" || fail "فشل نسخ ملفات الإضافة."
fi
find "$STAGED_PLUGIN" -name '.DS_Store' -delete 2>/dev/null || true
# إزالة علامة الحجر (quarantine) عن النسخة المثبّتة حتى يقدر بريمير
# يشغّل محرك التفريغ المدمج بدون ما يحجبه Gatekeeper كل مرة.
if command -v xattr >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$STAGED_PLUGIN" 2>/dev/null || true
fi
chmod +x "$STAGED_PLUGIN/backend-dist/autocaption-backend/autocaption-backend" 2>/dev/null || true
chmod +x "$STAGED_PLUGIN/backend-dist/autocaption-backend/ffmpeg" 2>/dev/null || true
chmod +x "$STAGED_PLUGIN/backend-dist/autocaption-backend/_internal/ffmpeg" 2>/dev/null || true
printf '✓ نسخت ملفات الإضافة والمحرك المدمج.\n'

step "أفعّل وضع إضافات Adobe (CSXS 9 إلى 14)..."
if [ "${AUTO_CAPTION_SKIP_DEFAULTS:-0}" = "1" ]; then
  printf '⚠ وضع فحص: تخطّيت تفعيل PlayerDebugMode.\n'
elif command -v defaults >/dev/null 2>&1; then
  for ver in 9 10 11 12 13 14; do
    defaults write "com.adobe.CSXS.$ver" PlayerDebugMode 1 \
      || fail "فشل تفعيل PlayerDebugMode لإصدار CSXS.$ver."
  done
  printf '✓ تم.\n'
else
  printf '⚠ أمر defaults مو موجود — تخطّيت هاي الخطوة.\n'
fi

step "أثبّت النسخة الجديدة، وأحتفظ بنسخة احتياطية من القديمة إذا موجودة..."
BACKUP_DIR=""
if [ -e "$TARGET_DIR" ] || [ -L "$TARGET_DIR" ]; then
  STAMP="$(date +%Y%m%d-%H%M%S)"
  BACKUP_DIR="$CEP_ROOT/auto-caption-premiere.backup-$STAMP"
  n=1
  while [ -e "$BACKUP_DIR" ] || [ -L "$BACKUP_DIR" ]; do
    BACKUP_DIR="$CEP_ROOT/auto-caption-premiere.backup-$STAMP-$n"
    n=$((n + 1))
  done
  if [ -L "$TARGET_DIR" ]; then
    # نسخة قديمة مربوطة برابط رمزي (مثل نسخة Downloads): ننقل الرابط
    # نفسه فقط، ومجلد الهدف الأصلي ما ينلمس ولا ينحذف منه شي.
    printf 'ℹ النسخة الحالية رابط رمزي إلى: %s\n' "$(readlink "$TARGET_DIR")"
    printf '  راح أنقل الرابط فقط للنسخة الاحتياطية، والمجلد الأصلي يبقى مثل ما هو.\n'
  fi
  mv "$TARGET_DIR" "$BACKUP_DIR" || fail "ما كدرت أنقل النسخة القديمة للنسخة الاحتياطية."
  printf '✓ النسخة القديمة محفوظة هنا:\n  %s\n' "$BACKUP_DIR"
fi

if ! mv "$STAGED_PLUGIN" "$TARGET_DIR"; then
  if [ -n "$BACKUP_DIR" ] && [ -e "$BACKUP_DIR" ]; then
    mv "$BACKUP_DIR" "$TARGET_DIR" 2>/dev/null || true
  fi
  fail "فشل نقل النسخة الجديدة لمكانها، ورجّعت القديمة إذا جانت موجودة."
fi

step "أفحص محرك التفريغ المدمج..."
CHECK_OUT="$("$TARGET_DIR/backend-dist/autocaption-backend/autocaption-backend" --check 2>/dev/null || true)"
case "$CHECK_OUT" in
  *'"faster_whisper_installed": true'*)
    printf 'ENGINE OK — المحرك جاهز.\n' ;;
  *)
    printf '⚠ المحرك ما اجتاز الفحص. جرّب فتح اللوحة داخل بريمير، وإذا طلع خطأ أعد التثبيت من زب جديد.\n' ;;
esac

printf '\n✅ كمل التثبيت.\n'
printf 'مكان الإضافة: %s\n' "$TARGET_DIR"
printf '\nالخطوة الجاية:\n'
printf '1) سكّر Adobe Premiere Pro وافتحه من جديد.\n'
printf '2) افتح: Window ← Extensions ← Auto Caption AR (كابشن تلقائي)\n'
printf '3) أول توليد كابشن راح ينزّل نموذج small مرة وحدة (حوالي 490 ميغابايت).\n'
pause_if_needed
exit 0
