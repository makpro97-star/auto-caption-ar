# Auto Caption AR — إضافة كابشن تلقائي لـ Adobe Premiere Pro

إضافة **CEP** تعمل داخل **Adobe Premiere Pro (2020–2026)** لتوليد الكابشن تلقائياً باستخدام **Faster-Whisper** محلياً على جهازك (مجاني وبالكامل بدون رفع فيديوهاتك لأي سحابة)، مع **محرر نصوص عربي RTL مدمج** وتصدير ملف **SRT** جاهز (وخيار استيراده مباشرة لمشروع بريمير).

## المميزات

- **يعمل داخل بريمير مباشرة** عبر قائمة `Window > Extensions > Auto Caption AR (كابشن تلقائي)`.
- **3 مصادر للصوت**:
  - **التايملاين النشط (Active Sequence)** — مع اختيار تراك صوت محدد أو الكل، ودعم نطاق `In / Out` فقط.
  - **الكليب المحدد (Selected Clip)** — يقص ويفرّغ الكليب المحدد فقط ويحفظ توقيته الصحيح على التايملاين.
  - **ملف من الجهاز** — يدعم ملفات الفيديو والصوت مباشرة.
- **بدون الحاجة لإعداد `.epr` preset**: يقرأ مسارات الصوت من التايملاين ويدمجها بدقة باستخدام `FFmpeg` (ومع خيار استخدام `.epr` إذا رغبت).
- **دعم قوي للعربي واللهجات (بما فيها العراقية)** عبر اختيار نموذج Whisper وحقل **تلميح أولي (Initial Prompt)**.
- **محرر كابشن تفاعلي داخل البريمير**:
  - ضغطة على رقم السطر (`#1`, `#2`...) تحرّك مؤشر التايملاين (Playhead) في بريمير لنفس اللحظة.
  - تعديل النص والتوقيت (`±0.1ث` لكل سطر أو `±0.5ث` للكل).
  - **تقسيم (Split)** عند موضع المؤشر، **دمج (Merge)**، **إضافة/حذف**.
  - **إعادة تقسيم تلقائية** لعدد الكلمات والأحرف بالسطر بدون إعادة التفريغ (بالاعتماد على توقيت كل كلمة).
  - **بحث واستبدال** + **تراجع/إعادة (`Ctrl+Z` / `Ctrl+Y`)** + حفظ تلقائي للمسودة.
- **تصدير SRT احترافي للعربي**: خيار تضمين علامات الاتجاه **RTL** (حتى ما تخرب النقاط وعلامات الاستفهام أو خلط العربي بالإنجليزي)، وخيار **UTF-8 BOM** و **CRLF**، وزر **استيراد للمشروع**.

---

## متطلبات التشغيل

1. **Adobe Premiere Pro** (إصدار 2020 إلى 2026).
2. **Python 3.10 أو أحدث** (`python` مضاف إلى `PATH`).
3. **FFmpeg** (مطلوب لقص ودمج كليبات التايملاين):
   - Windows:
     ```powershell
     winget install Gyan.FFmpeg
     ```
   - macOS:
     ```bash
     brew install ffmpeg
     ```

---

## التثبيت

### على Windows

افتح PowerShell داخل مجلد `auto-caption-premiere` وشغّل:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install_windows.ps1
```

السكربت يسوي 3 أشياء تلقائياً:
1. يفعّل `PlayerDebugMode` لإصدارات `CSXS.9` إلى `CSXS.13`.
2. ينسخ الإضافة إلى `%APPDATA%\Adobe\CEP\extensions\auto-caption-premiere`.
3. ينشئ بيئة Python افتراضية (`backend\.venv`) ويثبّت `faster-whisper`.

### على macOS

```bash
chmod +x scripts/install_mac.sh
./scripts/install_mac.sh
```

بعد التثبيت، أعد تشغيل **Adobe Premiere Pro** وافتح الإضافة من:
`Window → Extensions → Auto Caption AR (كابشن تلقائي)`

---

## نصائح لأفضل دقة بالعربي / اللهجة العراقية

- اختار نموذج **`medium`** أو **`large-v3-turbo`** إذا جهازك بيه كرت شاشة NVIDIA أو رام جيد (أول تشغيل راح ينزّل النموذج مرة وحدة وبعدها يشتغل أوفلاين).
- إذا تريد سرعة عالية على المعالج (CPU)، ابدأ بنموذج **`small`**.
- في تبويب **الإعدادات → تلميح أولي (Prompt)** اكتب سطر بسيط عن موضوع الفيديو أو اللهجة، مثلاً:
  ```
  حديث باللهجة العراقية عن المونتاج والتصميم في أدوبي بريمير برو.
  ```
- استخدم زر **فحص البيئة** داخل تبويب الإعدادات للتأكد من جاهزية Python و Faster-Whisper و CUDA و FFmpeg.

---

## تشغيل الاختبارات

لتشغيل اختبارات وحدة معالجة الـ SRT محلياً (يتطلب Node.js):

```bash
node --test tests/srt-utils.test.js
```

---

## هيكل المشروع

```text
auto-caption-premiere/
├── CSXS/manifest.xml           # تعريف إضافة CEP لبريمير 2020–2026
├── .debug                      # منافذ التصحيح عبر Chrome DevTools (8088)
├── index.html                  # واجهة الإضافة (عربي RTL)
├── css/styles.css              # ثيم بريمير الداكن
├── js/
│   ├── CSInterface.js          # جسر الاتصال مع Adobe CEP
│   ├── srt-utils.js            # قراءة/كتابة/تقسيم/دمج/RTL لملفات SRT
│   └── main.js                 # منطق الإضافة والمحرر وتشغيل Faster-Whisper
├── jsx/hostscript.jsx          # سكربت ExtendScript للتعامل مع التايملاين
├── backend/
│   ├── transcribe.py           # محرك Faster-Whisper ودمج الصوت عبر FFmpeg
│   └── requirements.txt        # اعتماديات Python
├── scripts/
│   ├── install_windows.ps1     # تثبيت تلقائي على ويندوز
│   ├── setup_python.bat        # إعداد Python venv يدوياً على ويندوز
│   └── install_mac.sh          # تثبيت تلقائي على ماك
└── tests/
    └── srt-utils.test.js       # اختبارات وحدة لملفات SRT
```

## التطوير
النسخ المنشورة للمستخدمين تحتوي محركاً مدمجاً (frozen backend) ولا تحتاج
Python. تشغيل `backend/transcribe.py` مباشرة ببايثون النظام مسار تطوير
فقط. انظر `RELEASE-CHECKLIST.md` في جذر المشروع لخطوات البناء والنشر.
