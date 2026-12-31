/*
 * Auto Caption AR - Premiere Pro CEP Panel Controller
 * Orchestrates ExtendScript host calls, local Faster-Whisper Python backend,
 * interactive Arabic SRT editor, and export/import workflows.
 */
(function () {
  "use strict";

  var csInterface = new CSInterface();
  var SrtUtils = window.SrtUtils;
  var BackendSelect = window.BackendSelect;

  // Support Node.js across CEP 9–12 (--enable-nodejs / --mixed-context).
  // Try every known entry point and guard each module load separately,
  // so one failure never nulls the rest. Diagnostics are kept so the
  // error message can pinpoint what CEP actually provided.
  var nodeDiag = {
    cepNode: false,
    globalRequire: false,
    windowRequire: false,
    errors: []
  };
  var nodeRequire = null;
  try {
    if (window.cep_node && typeof window.cep_node.require === "function") {
      nodeDiag.cepNode = true;
      nodeRequire = window.cep_node.require;
    }
  } catch (e) {
    nodeDiag.errors.push("cep_node: " + (e && e.message ? e.message : e));
  }
  if (!nodeRequire) {
    try {
      if (typeof require === "function") {
        nodeDiag.globalRequire = true;
        nodeRequire = require;
      }
    } catch (e) {
      nodeDiag.errors.push("require: " + (e && e.message ? e.message : e));
    }
  }
  if (!nodeRequire) {
    try {
      if (typeof window.require === "function") {
        nodeDiag.windowRequire = true;
        nodeRequire = window.require;
      }
    } catch (e) {
      nodeDiag.errors.push("window.require: " + (e && e.message ? e.message : e));
    }
  }

  function safeRequire(name) {
    if (!nodeRequire) {
      return null;
    }
    try {
      return nodeRequire(name);
    } catch (e) {
      nodeDiag.errors.push(name + ": " + (e && e.message ? e.message : e));
      return null;
    }
  }

  var fs = safeRequire("fs");
  var path = safeRequire("path");
  var os = safeRequire("os");
  var childProcess = safeRequire("child_process");

  // Belt-and-braces: if a UMD script exported to Node's module instead of
  // window (CEP --mixed-context), load it directly from the panel folder.
  if ((!BackendSelect || !SrtUtils) && nodeRequire && path) {
    try {
      var locPath = decodeURIComponent(String(window.location.href || ""))
        .replace(/^file:\/\//, "")
        .replace(/^\/([A-Za-z]:\/)/, "$1");
      var panelDir = path.dirname(locPath);
      if (!BackendSelect) {
        BackendSelect = nodeRequire(path.join(panelDir, "js", "backend-select.js"));
      }
      if (!SrtUtils) {
        SrtUtils = nodeRequire(path.join(panelDir, "js", "srt-utils.js"));
      }
    } catch (e) {
      nodeDiag.errors.push("umd-fallback: " + (e && e.message ? e.message : e));
    }
  }

  // Captured at load time; document.currentScript is null later.
  var ownScriptSrc = "";
  try {
    if (document.currentScript && document.currentScript.src) {
      ownScriptSrc = document.currentScript.src;
    }
  } catch (e) {}

  var STORAGE_SETTINGS_KEY = "auto_caption_ar_settings_v1";
  var STORAGE_DRAFT_KEY = "auto_caption_ar_draft_v1";
  var MAX_HISTORY = 40;

  var state = {
    sourceMode: "sequence",
    activeSeq: null,
    captions: [],
    rawWords: [],
    selectedCueId: null,
    activeProcess: null,
    activeTempFiles: [],
    undoStack: [],
    redoStack: [],
    lastSavedSrtPath: "",
    sourceCollapsed: false,
    settings: loadSettings()
  };

  var els = {};

  function defaultSettings() {
    return {
      pythonPath: "",
      model: "small",
      language: "ar",
      device: "auto",
      computeType: "auto",
      beamSize: 5,
      vad: true,
      prompt: "",
      eprPath: "",
      editorDir: "rtl",
      captionStyle: "phrase",
      captionStyleVersion: 2,
      maxWords: 7,
      maxChars: 38,
      maxLines: 2,
      optRtlMarks: true,
      optBom: true,
      optCrlf: false,
      autoCollapse: true,
      clearConfirm: true
    };
  }

  function loadSettings() {
    var base = defaultSettings();
    try {
      var raw = localStorage.getItem(STORAGE_SETTINGS_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        Object.keys(base).forEach(function (k) {
          if (Object.prototype.hasOwnProperty.call(parsed, k)) {
            base[k] = parsed[k];
          }
        });
        // 1.2.1: phrase style is the new default; migrate old saved default once.
        if (parsed.captionStyleVersion !== 2) {
          base.captionStyle = "phrase";
          base.captionStyleVersion = 2;
        }
      }
    } catch (e) {}
    return base;
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(state.settings));
    } catch (e) {}
  }

  function saveDraft() {
    try {
      localStorage.setItem(
        STORAGE_DRAFT_KEY,
        JSON.stringify({
          captions: state.captions,
          rawWords: state.rawWords,
          lastSavedSrtPath: state.lastSavedSrtPath
        })
      );
    } catch (e) {}
  }

  function loadDraft() {
    try {
      var raw = localStorage.getItem(STORAGE_DRAFT_KEY);
      if (!raw) {
        return;
      }
      var parsed = JSON.parse(raw);
      if (Array.isArray(parsed.captions) && parsed.captions.length) {
        state.captions = SrtUtils.reindexCaptions(parsed.captions);
      }
      if (Array.isArray(parsed.rawWords)) {
        state.rawWords = parsed.rawWords;
      }
      if (parsed.lastSavedSrtPath) {
        state.lastSavedSrtPath = parsed.lastSavedSrtPath;
      }
    } catch (e) {}
  }

  function cacheElements() {
    [
      "connDot", "seqStatus", "btnRefreshSeq",
      "viewEditor", "viewSettings",
      "sourceBody", "btnToggleSource", "sourceModeGroup",
      "seqOptions", "fileOptions", "audioTrackSelect", "useInOutCheck",
      "manualFilePath", "btnPickFile", "browserFileInput",
      "languageSelect", "modelSelect", "captionStyleSelect",
      "btnTranscribe", "btnCancel",
      "progressWrap", "progressLabel", "progressPct", "progressFill",
      "btnOpenSrt", "btnAddCue", "btnUndo", "btnRedo",
      "btnToggleFind", "btnToggleReflow", "cueCountBadge",
      "findBar", "findInput", "replaceInput", "findStatus", "btnReplaceAll",
      "reflowBar", "maxWordsInput", "maxCharsInput", "maxLinesInput",
      "btnShiftMinus", "btnShiftPlus", "btnNormalizePunct", "btnApplyReflow",
      "browserSrtInput", "captionsList", "emptyState",
      "btnCheckEnv", "envStatusBox", "pythonPathInput", "deviceSelect",
      "computeSelect", "beamSizeInput", "vadCheck", "promptInput",
      "eprPathInput", "editorDirSelect", "optAutoCollapse", "optClearConfirm",
      "btnSaveSettings", "btnClearDraft",
      "optRtlMarks", "optBom", "optCrlf",
      "btnExportSrt", "btnImportToProject", "btnCopySrt",
      "toast"
    ].forEach(function (id) {
      els[id] = document.getElementById(id);
    });
  }

  var toastTimer = null;
  function showToast(message, type) {
    if (!els.toast) {
      return;
    }
    els.toast.textContent = message;
    els.toast.className = "toast" + (type ? " " + type : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toast.classList.add("hidden");
    }, 3400);
  }

  function evalHost(expr) {
    return new Promise(function (resolve) {
      if (!csInterface.isCEP) {
        resolve({ ok: false, error: "NOT_IN_CEP" });
        return;
      }
      csInterface.evalScript(expr, function (raw) {
        if (!raw || raw === "EvalScript error." || String(raw).indexOf("EvalScript error:") === 0) {
          resolve({ ok: false, error: String(raw || "فشل استدعاء سكربت بريمير") });
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch (err) {
          resolve({ ok: false, error: String(raw) });
        }
      });
    });
  }

  function escapeJsxString(str) {
    return JSON.stringify(String(str || ""));
  }

  function detectPlatform() {
    if (os && typeof os.platform === "function") {
      return os.platform();
    }
    var nav = "";
    try {
      nav = String(navigator.platform || "") + " " + String(navigator.userAgent || "");
    } catch (e) {}
    if (/win/i.test(nav)) {
      return "win32";
    }
    if (/mac/i.test(nav)) {
      return "darwin";
    }
    return "";
  }

  var rawSystemPath = null; // kept verbatim for error diagnostics

  /*
   * Every plausible extension-root candidate, best first. CEP's
   * getSystemPath has been seen returning empty on real Premiere
   * installs, which left the panel unable to find its own backend;
   * the page URL and script URL always point inside the extension.
   */
  function getExtensionRootCandidates() {
    var platform = detectPlatform();
    var out = [];
    var seen = {};
    function add(source, root) {
      var r = root ? String(root).trim() : "";
      if (r && BackendSelect && BackendSelect.normalizeExtensionRoot) {
        r = BackendSelect.normalizeExtensionRoot(r, platform);
      }
      if (r && !seen[r]) {
        seen[r] = true;
        out.push({ source: source, root: r });
      }
    }

    try {
      rawSystemPath = csInterface.getSystemPath(SystemPath.EXTENSION);
    } catch (e) {
      rawSystemPath = "";
      nodeDiag.errors.push("getSystemPath: " + (e && e.message ? e.message : e));
    }
    add("getSystemPath", rawSystemPath);

    if (BackendSelect && BackendSelect.extensionRootFromLocationHref) {
      var href = "";
      try {
        href = window.location.href;
      } catch (e) {}
      add("location.href", BackendSelect.extensionRootFromLocationHref(href, platform));
      // ownScriptSrc is .../js/main.js -> root is two levels up.
      var scriptDir = BackendSelect.extensionRootFromLocationHref(ownScriptSrc, platform);
      if (scriptDir) {
        var sep = platform === "win32" ? "\\" : "/";
        var cut = scriptDir.lastIndexOf(sep);
        add("currentScript", cut > 0 ? scriptDir.slice(0, cut) : scriptDir);
      }
    }

    try {
      if (typeof __dirname === "string" && __dirname) {
        add("__dirname", path ? path.resolve(__dirname, "..") : __dirname);
      }
    } catch (e) {}

    // Last resort only: cwd, and only if it actually holds the backend.
    try {
      var proc = (window.cep_node && window.cep_node.process) ||
        (typeof process !== "undefined" ? process : null);
      if (proc && typeof proc.cwd === "function" && fs && path) {
        var cwd = proc.cwd();
        if (cwd && fs.existsSync(path.join(cwd, "backend-dist"))) {
          add("cwd", cwd);
        }
      }
    } catch (e) {}

    return out;
  }

  function getExtensionRoot() {
    var candidates = getExtensionRootCandidates();
    return candidates.length ? candidates[0].root : "";
  }

  function backendDiagnostics(searched) {
    var href = "";
    try {
      href = window.location.href;
    } catch (e) {}
    var lines = [
      "تشخيص (صوّر هاي الرسالة إذا استمر الخطأ):",
      "getSystemPath: " + (rawSystemPath === null ? "(لم يُقرأ)" : (rawSystemPath || "(فارغ)")),
      "location: " + (href || "(فارغ)"),
      "Node: cep_node=" + (nodeDiag.cepNode ? "نعم" : "لا") +
        " require=" + (nodeDiag.globalRequire ? "نعم" : "لا") +
        " window.require=" + (nodeDiag.windowRequire ? "نعم" : "لا"),
      "الوحدات: fs=" + (fs ? "نعم" : "لا") + " path=" + (path ? "نعم" : "لا") +
        " os=" + (os ? "نعم" : "لا") + " child_process=" + (childProcess ? "نعم" : "لا") +
        " BackendSelect=" + (BackendSelect ? "نعم" : "لا")
    ];
    if (nodeDiag.errors.length) {
      lines.push("أخطاء: " + nodeDiag.errors.join(" | "));
    }
    lines.push("المسارات المفحوصة:");
    lines.push(searched && searched.length ? searched.join("\n") : "(تعذّر تحديد مجلد الإضافة)");
    return lines.join("\n");
  }

  function getBackendScriptPath() {
    if (!path) {
      return "";
    }
    return path.join(getExtensionRoot(), "backend", "transcribe.py");
  }

  function detectPythonCandidates() {
    var candidates = [];
    var seen = {};
    function add(cmd) {
      if (cmd && !seen[cmd]) {
        seen[cmd] = true;
        candidates.push({ cmd: cmd, argsPrefix: [] });
      }
    }
    var manual = (state.settings.pythonPath || "").trim();
    if (manual) {
      add(manual);
    }

    var extRoot = getExtensionRoot();
    var isWin = os && os.platform() === "win32";
    if (path && fs && extRoot) {
      // The venv the installer builds inside the installed extension comes
      // first: it is the only interpreter guaranteed to have faster-whisper
      // and the bundled FFmpeg.
      var venvNix = path.join(extRoot, "backend", ".venv", "bin", "python");
      var venvWin = path.join(extRoot, "backend", ".venv", "Scripts", "python.exe");
      if (isWin) {
        if (fs.existsSync(venvWin)) add(venvWin);
      } else if (fs.existsSync(venvNix)) {
        add(venvNix);
      }
    }

    if (isWin) {
      add("python");
      candidates.push({ cmd: "py", argsPrefix: ["-3"] });
      add("python3");
    } else {
      // GUI apps on macOS inherit a minimal PATH, so check the usual
      // install locations by absolute path before bare command names.
      var versions = ["3.12", "3.11", "3.10"];
      var prefixes = ["/opt/homebrew/bin", "/usr/local/bin"];
      versions.forEach(function (v) {
        prefixes.forEach(function (prefix) {
          var candidate = prefix + "/python" + v;
          if (fs && fs.existsSync(candidate)) add(candidate);
        });
        var framework =
          "/Library/Frameworks/Python.framework/Versions/" + v + "/bin/python" + v;
        if (fs && fs.existsSync(framework)) add(framework);
      });
      prefixes.forEach(function (prefix) {
        var candidate = prefix + "/python3";
        if (fs && fs.existsSync(candidate)) add(candidate);
      });
      versions.forEach(function (v) { add("python" + v); });
      add("python3");
      add("python");
    }
    return candidates;
  }

  function augmentedEnv() {
    var env = Object.assign({}, process.env, {
      PYTHONIOENCODING: "utf-8",
      PYTHONUTF8: "1",
      PYTHONNOUSERSITE: "1"
    });
    if (!os || os.platform() !== "win32") {
      var extra = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
      env.PATH = env.PATH ? extra + ":" + env.PATH : extra;
    }
    return env;
  }

  function findWorkingPython() {
    return new Promise(function (resolve, reject) {
      if (!childProcess) {
        reject(new Error("بيئة Node.js غير متاحة داخل هذه النافذة."));
        return;
      }
      var candidates = detectPythonCandidates();
      var idx = 0;

      function tryNext() {
        if (idx >= candidates.length) {
          reject(
            new Error(
              "لم يتم العثور على Python 3.10–3.12 بنفس معمارية الجهاز (هذا المسار للتطوير فقط). أعد تثبيت الإضافة من ملف التثبيت الرسمي."
            )
          );
          return;
        }
        var cand = candidates[idx++];
        var proc;
        try {
          // Version + architecture check, not just --version: the old
          // system python3 (3.9) must not be accepted, and neither must
          // 3.13/3.14 or a wrong-architecture interpreter (e.g. x86_64
          // under Rosetta) — onnxruntime/ctranslate2 have no macOS wheels
          // for those, so they would only fail later on the backend.
          var expectedMachine = "";
          if (os) {
            if (os.platform() === "win32") {
              expectedMachine = os.arch() === "arm64" ? "ARM64" : "AMD64";
            } else {
              expectedMachine = os.arch() === "arm64" ? "arm64" : "x86_64";
            }
          }
          proc = childProcess.spawn(
            cand.cmd,
            cand.argsPrefix.concat([
              "-c",
              "import platform, sys; ok = (3, 10) <= sys.version_info[:2] < (3, 13) and (not sys.argv[1] or platform.machine() == sys.argv[1]); raise SystemExit(0 if ok else 1)",
              expectedMachine
            ]),
            { windowsHide: true, env: augmentedEnv() }
          );
        } catch (err) {
          tryNext();
          return;
        }
        var finished = false;
        proc.on("error", function () {
          if (!finished) {
            finished = true;
            tryNext();
          }
        });
        proc.on("close", function (code) {
          if (!finished) {
            finished = true;
            if (code === 0) {
              resolve(cand);
            } else {
              tryNext();
            }
          }
        });
      }
      tryNext();
    });
  }

  function applySettingsToUI() {
    var s = state.settings;
    els.languageSelect.value = s.language;
    els.modelSelect.value = s.model;
    if (els.captionStyleSelect) els.captionStyleSelect.value = ["phrase", "progressive", "sentence"].indexOf(s.captionStyle) >= 0 ? s.captionStyle : "phrase";
    els.pythonPathInput.value = s.pythonPath;
    els.deviceSelect.value = s.device;
    els.computeSelect.value = s.computeType;
    els.beamSizeInput.value = s.beamSize;
    els.vadCheck.checked = Boolean(s.vad);
    els.promptInput.value = s.prompt;
    els.eprPathInput.value = s.eprPath;
    els.editorDirSelect.value = s.editorDir;
    els.maxWordsInput.value = s.maxWords;
    els.maxCharsInput.value = s.maxChars;
    els.maxLinesInput.value = s.maxLines;
    els.optRtlMarks.checked = Boolean(s.optRtlMarks);
    els.optBom.checked = Boolean(s.optBom);
    els.optCrlf.checked = Boolean(s.optCrlf);
    els.optAutoCollapse.checked = Boolean(s.autoCollapse);
    els.optClearConfirm.checked = Boolean(s.clearConfirm);
  }

  function readSettingsFromUI() {
    state.settings.language = els.languageSelect.value;
    state.settings.model = els.modelSelect.value;
    if (els.captionStyleSelect) state.settings.captionStyle = ["phrase", "progressive", "sentence"].indexOf(els.captionStyleSelect.value) >= 0 ? els.captionStyleSelect.value : "phrase";
    state.settings.pythonPath = els.pythonPathInput.value.trim();
    state.settings.device = els.deviceSelect.value;
    state.settings.computeType = els.computeSelect.value;
    state.settings.beamSize = Math.max(1, Math.min(10, parseInt(els.beamSizeInput.value, 10) || 5));
    state.settings.vad = els.vadCheck.checked;
    state.settings.prompt = els.promptInput.value;
    state.settings.eprPath = els.eprPathInput.value.trim();
    state.settings.editorDir = els.editorDirSelect.value;
    state.settings.maxWords = Math.max(1, parseInt(els.maxWordsInput.value, 10) || 7);
    state.settings.maxChars = Math.max(12, parseInt(els.maxCharsInput.value, 10) || 38);
    state.settings.maxLines = parseInt(els.maxLinesInput.value, 10) === 1 ? 1 : 2;
    state.settings.optRtlMarks = els.optRtlMarks.checked;
    state.settings.optBom = els.optBom.checked;
    state.settings.optCrlf = els.optCrlf.checked;
    state.settings.autoCollapse = els.optAutoCollapse.checked;
    state.settings.clearConfirm = els.optClearConfirm.checked;
    saveSettings();
  }

  function pushUndo() {
    state.undoStack.push(JSON.stringify(state.captions));
    if (state.undoStack.length > MAX_HISTORY) {
      state.undoStack.shift();
    }
    state.redoStack = [];
    updateUndoRedoButtons();
  }

  function updateUndoRedoButtons() {
    els.btnUndo.disabled = state.undoStack.length === 0;
    els.btnRedo.disabled = state.redoStack.length === 0;
  }

  function undo() {
    if (!state.undoStack.length) {
      return;
    }
    state.redoStack.push(JSON.stringify(state.captions));
    state.captions = JSON.parse(state.undoStack.pop());
    updateUndoRedoButtons();
    renderCaptions();
    saveDraft();
  }

  function redo() {
    if (!state.redoStack.length) {
      return;
    }
    state.undoStack.push(JSON.stringify(state.captions));
    state.captions = JSON.parse(state.redoStack.pop());
    updateUndoRedoButtons();
    renderCaptions();
    saveDraft();
  }

  function setProgress(percent, label, visible) {
    if (typeof visible === "boolean") {
      els.progressWrap.classList.toggle("hidden", !visible);
    }
    var pct = Math.max(0, Math.min(100, Math.round(percent || 0)));
    els.progressFill.style.width = pct + "%";
    els.progressPct.textContent = pct + "%";
    if (label) {
      els.progressLabel.textContent = label;
    }
  }

  function setRunningUI(isRunning) {
    els.btnTranscribe.disabled = isRunning;
    els.btnCancel.classList.toggle("hidden", !isRunning);
    if (!isRunning) {
      state.activeProcess = null;
    }
  }

  function cleanupTempFiles() {
    if (!fs) {
      state.activeTempFiles = [];
      return;
    }
    state.activeTempFiles.forEach(function (filePath) {
      try {
        if (filePath && fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      } catch (e) {}
    });
    state.activeTempFiles = [];
  }

  function setSourceCollapsed(collapsed) {
    state.sourceCollapsed = Boolean(collapsed);
    els.sourceBody.classList.toggle("collapsed", state.sourceCollapsed);
    els.btnToggleSource.textContent = state.sourceCollapsed ? "إظهار ▼" : "طي ▲";
  }

  async function refreshSequenceInfo() {
    if (!csInterface.isCEP) {
      els.connDot.className = "brand-dot offline";
      els.seqStatus.textContent = "وضع معاينة خارج بريمير (ملفات SRT فقط)";
      return;
    }
    var res = await evalHost("AutoCaptionHost.getActiveSequenceInfo()");
    if (!res.ok) {
      state.activeSeq = null;
      els.connDot.className = "brand-dot";
      els.seqStatus.textContent = res.error || "لا يوجد Sequence مفتوح";
      return;
    }
    state.activeSeq = res.data;
    els.connDot.className = "brand-dot connected";
    var durText = res.data.end ? " • " + SrtUtils.formatSrtTime(res.data.end).split(",")[0] : "";
    els.seqStatus.textContent = res.data.name + durText;

    var prevVal = els.audioTrackSelect.value;
    els.audioTrackSelect.innerHTML = '<option value="-1">الكل (غير المكتوم)</option>';
    (res.data.audioTracks || []).forEach(function (tr) {
      var opt = document.createElement("option");
      opt.value = String(tr.index);
      var muteTag = tr.muted ? " [مكتوم]" : "";
      opt.textContent = tr.name + " (" + tr.clipCount + " كليب)" + muteTag;
      els.audioTrackSelect.appendChild(opt);
    });
    if (prevVal && els.audioTrackSelect.querySelector('option[value="' + prevVal + '"]')) {
      els.audioTrackSelect.value = prevVal;
    }
    if (res.data.inPoint >= 0 && res.data.outPoint > res.data.inPoint) {
      els.useInOutCheck.disabled = false;
    } else {
      els.useInOutCheck.checked = false;
      els.useInOutCheck.disabled = true;
    }
  }

  async function jumpPlayhead(seconds) {
    if (!csInterface.isCEP) {
      return;
    }
    await evalHost("AutoCaptionHost.setPlayheadSeconds(" + Number(seconds || 0) + ")");
  }

  function renderCaptions(scrollToBottom) {
    var list = els.captionsList;
    var count = state.captions.length;
    els.cueCountBadge.textContent = count + (count === 1 ? " سطر" : " سطر");
    els.btnExportSrt.disabled = count === 0;
    els.btnImportToProject.disabled = count === 0 || !csInterface.isCEP;
    els.btnCopySrt.disabled = count === 0;

    // Remove existing cue cards while keeping emptyState
    Array.prototype.slice.call(list.querySelectorAll(".cue-card")).forEach(function (el) {
      el.remove();
    });

    if (count === 0) {
      els.emptyState.classList.remove("hidden");
      return;
    }
    els.emptyState.classList.add("hidden");

    var dirSetting = state.settings.editorDir || "rtl";
    var maxChars = Math.max(12, parseInt(state.settings.maxChars, 10) || 38);
    var frag = document.createDocumentFragment();

    state.captions.forEach(function (cue, idx) {
      var card = document.createElement("article");
      card.className = "cue-card" + (cue.id === state.selectedCueId ? " active" : "");
      card.dataset.index = String(idx);

      var head = document.createElement("div");
      head.className = "cue-head";

      var meta = document.createElement("div");
      meta.className = "cue-meta";

      var idxBtn = document.createElement("button");
      idxBtn.className = "cue-index";
      idxBtn.title = "الانتقال لموضع هذا السطر في تايملاين بريمير";
      idxBtn.textContent = "#" + (idx + 1);
      idxBtn.addEventListener("click", function () {
        state.selectedCueId = cue.id;
        jumpPlayhead(cue.start);
        highlightActiveCard(idx);
      });

      var startInput = document.createElement("input");
      startInput.type = "text";
      startInput.className = "time-input";
      startInput.value = SrtUtils.formatSrtTime(cue.start);
      startInput.title = "وقت البداية (HH:MM:SS,mmm)";
      startInput.addEventListener("change", function () {
        var parsed = SrtUtils.parseSrtTime(startInput.value);
        if (parsed === null) {
          startInput.value = SrtUtils.formatSrtTime(cue.start);
          showToast("صيغة الوقت غير صحيحة. استخدم 00:00:00,000", "error");
          return;
        }
        pushUndo();
        cue.start = Number(parsed.toFixed(3));
        if (cue.end <= cue.start) {
          cue.end = Number((cue.start + 0.5).toFixed(3));
          endInput.value = SrtUtils.formatSrtTime(cue.end);
        }
        durSpan.textContent = (cue.end - cue.start).toFixed(1) + "ث";
        saveDraft();
      });

      var sep = document.createElement("span");
      sep.className = "time-sep";
      sep.textContent = "←";

      var endInput = document.createElement("input");
      endInput.type = "text";
      endInput.className = "time-input";
      endInput.value = SrtUtils.formatSrtTime(cue.end);
      endInput.title = "وقت النهاية (HH:MM:SS,mmm)";
      endInput.addEventListener("change", function () {
        var parsed = SrtUtils.parseSrtTime(endInput.value);
        if (parsed === null || parsed <= cue.start) {
          endInput.value = SrtUtils.formatSrtTime(cue.end);
          showToast("وقت النهاية لازم يكون بعد وقت البداية.", "error");
          return;
        }
        pushUndo();
        cue.end = Number(parsed.toFixed(3));
        durSpan.textContent = (cue.end - cue.start).toFixed(1) + "ث";
        saveDraft();
      });

      var durSpan = document.createElement("span");
      durSpan.className = "cue-dur";
      durSpan.textContent = Math.max(0, cue.end - cue.start).toFixed(1) + "ث";

      meta.appendChild(idxBtn);
      meta.appendChild(startInput);
      meta.appendChild(sep);
      meta.appendChild(endInput);
      meta.appendChild(durSpan);

      var actions = document.createElement("div");
      actions.className = "cue-actions";

      var textarea = document.createElement("textarea");
      textarea.className = "cue-textarea";
      textarea.value = cue.text;
      textarea.dir = dirSetting;
      textarea.rows = Math.min(4, Math.max(2, cue.text.split("\n").length));

      var btnSplit = document.createElement("button");
      btnSplit.className = "cue-action-btn";
      btnSplit.title = "تقسيم السطر عند موضع المؤشر";
      btnSplit.textContent = "✂";
      btnSplit.addEventListener("click", function () {
        var pos = typeof textarea.selectionStart === "number" ? textarea.selectionStart : undefined;
        var pieces = SrtUtils.splitCaption(cue, pos);
        if (!pieces) {
          showToast("ضع المؤشر بين الكلمات لتقسيم السطر.", "error");
          return;
        }
        pushUndo();
        state.captions.splice(idx, 1, pieces[0], pieces[1]);
        state.captions = SrtUtils.reindexCaptions(state.captions);
        state.selectedCueId = state.captions[idx].id;
        renderCaptions();
        saveDraft();
      });

      var btnMerge = document.createElement("button");
      btnMerge.className = "cue-action-btn";
      btnMerge.title = "دمج مع السطر التالي";
      btnMerge.textContent = "⇊";
      btnMerge.disabled = idx === count - 1;
      btnMerge.addEventListener("click", function () {
        if (idx >= state.captions.length - 1) {
          return;
        }
        pushUndo();
        var merged = SrtUtils.mergeCaptions(state.captions[idx], state.captions[idx + 1]);
        state.captions.splice(idx, 2, merged);
        state.captions = SrtUtils.reindexCaptions(state.captions);
        state.selectedCueId = state.captions[idx].id;
        renderCaptions();
        saveDraft();
      });

      var btnDel = document.createElement("button");
      btnDel.className = "cue-action-btn del";
      btnDel.title = "حذف هذا السطر";
      btnDel.textContent = "✕";
      btnDel.addEventListener("click", function () {
        pushUndo();
        state.captions.splice(idx, 1);
        state.captions = SrtUtils.reindexCaptions(state.captions);
        renderCaptions();
        saveDraft();
      });

      actions.appendChild(btnSplit);
      actions.appendChild(btnMerge);
      actions.appendChild(btnDel);

      head.appendChild(meta);
      head.appendChild(actions);

      var foot = document.createElement("div");
      foot.className = "cue-foot";

      var lenSpan = document.createElement("span");
      var longestLine = function (t) {
        return String(t || "")
          .split("\n")
          .reduce(function (m, l) {
            return Math.max(m, l.length);
          }, 0);
      };
      var updateLen = function () {
        var maxL = longestLine(textarea.value);
        lenSpan.textContent = "أطول سطر: " + maxL + " حرف";
        lenSpan.className = maxL > maxChars ? "warn" : "";
      };
      updateLen();

      var nudgeWrap = document.createElement("div");
      nudgeWrap.className = "shift-controls";
      var btnPrev = document.createElement("button");
      btnPrev.className = "cue-action-btn";
      btnPrev.textContent = "-0.1ث";
      btnPrev.title = "تقديم البداية والنهاية 0.1 ثانية";
      btnPrev.addEventListener("click", function () {
        pushUndo();
        var delta = -Math.min(0.1, cue.start);
        cue.start = Number((cue.start + delta).toFixed(3));
        cue.end = Number(Math.max(cue.start + 0.1, cue.end + delta).toFixed(3));
        startInput.value = SrtUtils.formatSrtTime(cue.start);
        endInput.value = SrtUtils.formatSrtTime(cue.end);
        saveDraft();
      });

      var btnNext = document.createElement("button");
      btnNext.className = "cue-action-btn";
      btnNext.textContent = "+0.1ث";
      btnNext.title = "تأخير البداية والنهاية 0.1 ثانية";
      btnNext.addEventListener("click", function () {
        pushUndo();
        cue.start = Number((cue.start + 0.1).toFixed(3));
        cue.end = Number((cue.end + 0.1).toFixed(3));
        startInput.value = SrtUtils.formatSrtTime(cue.start);
        endInput.value = SrtUtils.formatSrtTime(cue.end);
        saveDraft();
      });

      nudgeWrap.appendChild(btnPrev);
      nudgeWrap.appendChild(btnNext);
      foot.appendChild(lenSpan);
      foot.appendChild(nudgeWrap);

      var textEditStarted = false;
      textarea.addEventListener("focus", function () {
        textEditStarted = false;
        state.selectedCueId = cue.id;
        highlightActiveCard(idx);
      });
      textarea.addEventListener("input", function () {
        if (!textEditStarted) {
          pushUndo();
          textEditStarted = true;
        }
        cue.text = textarea.value;
        cue.words = []; // manual edit supersedes word-level auto timing for this cue
        updateLen();
        saveDraft();
      });

      card.appendChild(head);
      card.appendChild(textarea);
      card.appendChild(foot);
      frag.appendChild(card);
    });

    list.appendChild(frag);
    if (scrollToBottom) {
      list.scrollTop = list.scrollHeight;
    }
  }

  function highlightActiveCard(activeIdx) {
    Array.prototype.forEach.call(els.captionsList.querySelectorAll(".cue-card"), function (card, idx) {
      card.classList.toggle("active", idx === activeIdx);
    });
  }

  function resolveBackend() {
    if (!fs || !path || !BackendSelect) {
      return null;
    }
    var platform = detectPlatform();
    var candidates = getExtensionRootCandidates();
    for (var i = 0; i < candidates.length; i++) {
      var found = BackendSelect.resolveBackend({
        extRoot: candidates[i].root,
        platform: platform,
        join: path.join,
        existsSync: fs.existsSync
      });
      if (found) {
        return found;
      }
    }
    return null;
  }

  function allBackendSearchPaths() {
    var searched = [];
    if (!BackendSelect || !BackendSelect.backendSearchPaths || !path) {
      return searched;
    }
    var platform = detectPlatform();
    getExtensionRootCandidates().forEach(function (c) {
      BackendSelect.backendSearchPaths({
        extRoot: c.root,
        platform: platform,
        join: path.join
      }).forEach(function (p) {
        if (searched.indexOf(p) < 0) {
          searched.push(p);
        }
      });
    });
    return searched;
  }

  function spawnBackend(args, onEvent) {
    return new Promise(async function (resolve, reject) {
      // Release builds: frozen backend executable, no Python needed.
      // Development only: backend/transcribe.py via a system Python.
      var backend = resolveBackend();
      if (!backend || !childProcess) {
        reject(new Error(
          "محرك التفريغ غير موجود داخل مجلد الإضافة. أعد تثبيت الإضافة من ملف التثبيت الرسمي " +
          "(أغلق بريمير أولاً، وتأكد إن الأنتي فايروس ما حجز ملف المحرك).\n" +
          backendDiagnostics(allBackendSearchPaths())
        ));
        return;
      }

      var cmd;
      var fullArgs;
      if (backend.kind === "frozen") {
        cmd = backend.cmd;
        fullArgs = backend.argsPrefix.concat(args);
      } else {
        var py;
        try {
          py = await findWorkingPython();
        } catch (err) {
          reject(err);
          return;
        }
        cmd = py.cmd;
        fullArgs = py.argsPrefix.concat([backend.scriptPath]).concat(args);
      }
      var proc = childProcess.spawn(cmd, fullArgs, {
        windowsHide: true,
        env: augmentedEnv()
      });
      state.activeProcess = proc;

      var stdoutBuf = "";
      var stderrBuf = "";
      var lastErrorMsg = "";
      var doneEvent = null;

      proc.stdout.setEncoding("utf8");
      proc.stderr.setEncoding("utf8");

      proc.stdout.on("data", function (chunk) {
        stdoutBuf += chunk;
        var lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop();
        lines.forEach(function (line) {
          var trimmed = line.trim();
          if (!trimmed) {
            return;
          }
          try {
            var ev = JSON.parse(trimmed);
            if (ev.event === "error") {
              lastErrorMsg = ev.message || "حدث خطأ غير معروف.";
            } else if (ev.event === "done") {
              doneEvent = ev;
            }
            if (typeof onEvent === "function") {
              onEvent(ev);
            }
          } catch (e) {}
        });
      });

      proc.stderr.on("data", function (chunk) {
        stderrBuf += chunk;
      });

      proc.on("error", function (err) {
        reject(new Error("تعذّر تشغيل محرك التفريغ: " + err.message));
      });

      proc.on("close", function (code) {
        state.activeProcess = null;
        if (code === 0) {
          resolve(doneEvent);
        } else if (lastErrorMsg) {
          reject(new Error(lastErrorMsg));
        } else {
          var errTail = stderrBuf.trim().split(/\r?\n/).slice(-5).join("\n");
          reject(new Error(errTail || "انتهى السكربت برمز خطأ: " + code));
        }
      });
    });
  }

  async function checkEnvironment() {
    els.envStatusBox.className = "env-status";
    els.envStatusBox.textContent = "جاري فحص محرك التفريغ و Faster-Whisper و FFmpeg...";
    els.envStatusBox.classList.remove("hidden");

    if (!nodeRequire) {
      els.envStatusBox.classList.add("bad");
      els.envStatusBox.textContent = "الفحص يتطلب تشغيل الإضافة داخل Adobe Premiere Pro (Node.js غير متاح هنا).";
      return;
    }

    readSettingsFromUI();
    var result = null;
    try {
      await spawnBackend(["--check"], function (ev) {
        if (ev.event === "check") {
          result = ev;
        }
      });
      if (!result) {
        throw new Error("لم يتم استلام رد من سكربت الفحص.");
      }
      var lines = [
        result.frozen
          ? "المحرك: مدمج داخل الإضافة ✅"
          : "Python: " + result.python_version + " (" + result.python + ")",
        "Faster-Whisper: " + (result.faster_whisper_installed ? "مثبّت (" + result.faster_whisper_version + ")" : "غير مثبّت ❌"),
        "GPU CUDA: " + (result.cuda_available ? "متاح ⚡" : "غير متاح (سيعمل على CPU)"),
        "FFmpeg: " + (result.ffmpeg_installed ? "متاح ✅ (" + result.ffmpeg_path + ")" : "غير متاح ⚠️ — أعد تثبيت الإضافة")
      ];
      var allGood = result.faster_whisper_installed && result.ffmpeg_installed;
      els.envStatusBox.classList.add(allGood ? "ok" : "bad");
      els.envStatusBox.textContent = lines.join("\n");
    } catch (err) {
      els.envStatusBox.classList.add("bad");
      els.envStatusBox.textContent = "خطأ في الفحص:\n" + err.message;
    }
  }

  async function prepareTranscriptionInput() {
    if (state.sourceMode === "file") {
      var manualPath = els.manualFilePath.value.trim();
      if (!manualPath) {
        throw new Error("يرجى اختيار ملف فيديو أو صوت أولاً.");
      }
      if (fs && !fs.existsSync(manualPath)) {
        throw new Error("الملف المختار غير موجود على القرص.");
      }
      return {
        args: ["--input", manualPath],
        label: path ? path.basename(manualPath) : "ملف صوتي"
      };
    }

    if (!csInterface.isCEP) {
      throw new Error("وضع التايملاين والكليب المحدد يعمل داخل بريمير فقط. يمكنك استخدام 'ملف من الجهاز' أو فتح ملف SRT.");
    }

    if (state.sourceMode === "clip") {
      var clipRes = await evalHost("AutoCaptionHost.getSelectedClipMedia()");
      if (!clipRes.ok) {
        throw new Error(clipRes.error);
      }
      var c = clipRes.data;
      var clipDur = Math.max(0.1, c.end - c.start);
      if (c.speed && Math.abs(c.speed - 1) > 0.001 && path && fs && os) {
        var clipManifestPath = path.join(os.tmpdir(), "autocap_clip_" + Date.now() + ".json");
        fs.writeFileSync(
          clipManifestPath,
          JSON.stringify({ rangeStart: c.start, rangeEnd: c.end, clips: [c] }, null, 2),
          "utf8"
        );
        state.activeTempFiles.push(clipManifestPath);
        return {
          args: ["--manifest", clipManifestPath],
          label: c.name || "الكليب المحدد"
        };
      }
      return {
        args: [
          "--input", c.mediaPath,
          "--start", String(c.inPoint || 0),
          "--duration", String(clipDur),
          "--time-offset", String(c.start || 0)
        ],
        label: c.name || "الكليب المحدد"
      };
    }

    // Active Sequence mode
    var useInOut = Boolean(els.useInOutCheck.checked);
    var eprPath = (state.settings.eprPath || "").trim();

    if (eprPath && fs && fs.existsSync(eprPath) && os && path) {
      var tmpWav = path.join(os.tmpdir(), "autocap_seq_" + Date.now() + ".wav");
      setProgress(5, "جاري تصدير الصوت من بريمير...", true);
      var expRes = await evalHost(
        "AutoCaptionHost.exportSequenceAudioDirect(" +
          escapeJsxString(tmpWav) + "," +
          escapeJsxString(eprPath) + "," +
          (useInOut ? "true" : "false") +
        ")"
      );
      if (expRes.ok && expRes.data && expRes.data.path) {
        state.activeTempFiles.push(expRes.data.path);
        var timeOffset = 0;
        if (useInOut && state.activeSeq && state.activeSeq.inPoint >= 0) {
          timeOffset = state.activeSeq.inPoint;
        }
        return {
          args: ["--input", expRes.data.path, "--time-offset", String(timeOffset)],
          label: (state.activeSeq && state.activeSeq.name) || "التايملاين"
        };
      }
    }

    // Reliable zero-preset fallback: collect timeline clip media paths and mix with FFmpeg
    var trackIdx = parseInt(els.audioTrackSelect.value, 10);
    var optsStr = JSON.stringify({
      trackIndex: isNaN(trackIdx) ? -1 : trackIdx,
      useInOut: useInOut
    });
    var clipsRes = await evalHost("AutoCaptionHost.getSequenceAudioClips(" + escapeJsxString(optsStr) + ")");
    if (!clipsRes.ok) {
      throw new Error(clipsRes.error);
    }

    var manifestPath = path.join(os.tmpdir(), "autocap_manifest_" + Date.now() + ".json");
    fs.writeFileSync(manifestPath, JSON.stringify(clipsRes.data, null, 2), "utf8");
    state.activeTempFiles.push(manifestPath);

    return {
      args: ["--manifest", manifestPath],
      label: clipsRes.data.sequenceName || "التايملاين"
    };
  }

  async function startTranscription() {
    if (!nodeRequire) {
      showToast("تشغيل Faster-Whisper يتطلب فتح الإضافة داخل Adobe Premiere Pro.", "error");
      return;
    }

    if (
      state.captions.length > 0 &&
      state.settings.clearConfirm &&
      !window.confirm("سيتم استبدال الكابشن الحالي بكابشن جديد. هل تريد المتابعة؟")
    ) {
      return;
    }

    readSettingsFromUI();
    setRunningUI(true);
    setProgress(2, "جاري تجهيز مصدر الصوت...", true);

    try {
      var inputSpec = await prepareTranscriptionInput();
      var cliArgs = inputSpec.args.concat([
        "--model", state.settings.model,
        "--language", state.settings.language,
        "--device", state.settings.device,
        "--compute-type", state.settings.computeType,
        "--beam-size", String(state.settings.beamSize)
      ]);
      if (state.settings.vad) {
        cliArgs.push("--vad");
      }
      if (state.settings.prompt && state.settings.prompt.trim()) {
        cliArgs.push("--prompt", state.settings.prompt.trim());
      }

      pushUndo();
      state.captions = [];
      state.rawWords = [];
      renderCaptions();

      var streamedCount = 0;
      var doneData = await spawnBackend(cliArgs, function (ev) {
        if (ev.event === "status") {
          setProgress(ev.progress || 10, ev.message, true);
        } else if (ev.event === "meta") {
          setProgress(22, "اللغة المكتشفة: " + ev.language + " (" + ev.device.toUpperCase() + ")", true);
        } else if (ev.event === "segment" && ev.segment) {
          streamedCount++;
          var seg = ev.segment;
          state.captions.push(seg);
          if (Array.isArray(seg.words) && seg.words.length) {
            state.rawWords = state.rawWords.concat(seg.words);
          }
          setProgress(ev.progress || 50, "جاري التفريغ... (" + streamedCount + " سطر)", true);
          renderCaptions(true);
        }
      });

      // Apply clean Arabic word-wrapping automatically if word timestamps are available
      if (state.rawWords.length > 0) {
        state.captions = SrtUtils.regroupWordsToCaptions(state.rawWords, {
          maxWordsPerCue: state.settings.maxWords,
          maxCharsPerLine: state.settings.maxChars,
          maxLines: state.settings.maxLines,
          style: state.settings.captionStyle
        });
      } else if (doneData && Array.isArray(doneData.segments)) {
        state.captions = SrtUtils.reindexCaptions(doneData.segments);
      }

      renderCaptions();
      saveDraft();
      setProgress(100, "تم توليد " + state.captions.length + " سطر كابشن بنجاح!", true);
      showToast("تم توليد الكابشن بنجاح (" + state.captions.length + " سطر).", "success");

      if (state.settings.autoCollapse && state.captions.length > 0) {
        setSourceCollapsed(true);
      }
      setTimeout(function () {
        if (!state.activeProcess) {
          setProgress(0, "", false);
        }
      }, 2600);
    } catch (err) {
      setProgress(0, "", false);
      showToast(err.message || "حدث خطأ أثناء توليد الكابشن.", "error");
    } finally {
      cleanupTempFiles();
      setRunningUI(false);
    }
  }

  function cancelTranscription() {
    if (state.activeProcess) {
      try {
        state.activeProcess.kill("SIGTERM");
      } catch (e) {}
      state.activeProcess = null;
      cleanupTempFiles();
      setRunningUI(false);
      setProgress(0, "", false);
      showToast("تم إيقاف عملية التوليد.", "");
    }
  }

  function buildCurrentSrtString() {
    return SrtUtils.buildSrt(state.captions, {
      addRtlMarks: els.optRtlMarks.checked,
      bom: els.optBom.checked,
      crlf: els.optCrlf.checked
    });
  }

  function getSuggestedSrtName() {
    var base = "captions";
    if (state.activeSeq && state.activeSeq.name) {
      base = state.activeSeq.name.replace(/[\\/:*?"<>|]+/g, "_").trim() || "captions";
    }
    return base + ".srt";
  }

  function writeSrtWithDialog() {
    if (!state.captions.length) {
      showToast("لا يوجد كابشن لتصديره.", "error");
      return null;
    }
    var srtText = buildCurrentSrtString();
    var defaultName = getSuggestedSrtName();
    var initialDir = (state.activeSeq && state.activeSeq.projectDir) || "";

    if (csInterface.isCEP && fs) {
      var dialogRes = csInterface.showSaveDialogEx(
        "حفظ ملف SRT",
        initialDir,
        ["srt"],
        defaultName,
        "SubRip Subtitle (*.srt)"
      );
      if (dialogRes.err !== 0 || !dialogRes.data) {
        return null;
      }
      var targetPath = dialogRes.data;
      if (!/\.srt$/i.test(targetPath)) {
        targetPath += ".srt";
      }
      fs.writeFileSync(targetPath, srtText, "utf8");
      state.lastSavedSrtPath = targetPath;
      saveDraft();
      return targetPath;
    }

    // Browser preview fallback download
    var blob = new Blob([srtText], { type: "application/x-subrip;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = defaultName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return defaultName;
  }

  async function handleExportAndImport(alsoImport) {
    try {
      readSettingsFromUI();
      var savedPath = writeSrtWithDialog();
      if (!savedPath) {
        return;
      }
      if (alsoImport && csInterface.isCEP) {
        var impRes = await evalHost("AutoCaptionHost.importSrtToProject(" + escapeJsxString(savedPath) + ")");
        if (impRes.ok) {
          showToast("تم تصدير ملف SRT واستيراده لمشروع بريمير ✅", "success");
        } else {
          showToast("تم الحفظ، لكن فشل الاستيراد: " + impRes.error, "error");
        }
      } else {
        showToast("تم حفظ ملف SRT بنجاح ✅", "success");
      }
    } catch (err) {
      showToast("تعذّر حفظ ملف SRT: " + err.message, "error");
    }
  }

  function handleCopySrt() {
    if (!state.captions.length) {
      return;
    }
    var srtText = buildCurrentSrtString();
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(srtText).then(
        function () {
          showToast("تم نسخ نص SRT للحافظة.", "success");
        },
        function () {
          fallbackCopy(srtText);
        }
      );
    } else {
      fallbackCopy(srtText);
    }
  }

  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showToast("تم نسخ نص SRT للحافظة.", "success");
    } catch (e) {
      showToast("تعذّر النسخ للحافظة.", "error");
    }
    ta.remove();
  }

  function openSrtFile() {
    if (csInterface.isCEP && fs) {
      var res = csInterface.showOpenDialogEx(
        false,
        false,
        "اختر ملف SRT",
        (state.activeSeq && state.activeSeq.projectDir) || "",
        ["srt"]
      );
      if (res.err === 0 && res.data && res.data.length) {
        try {
          var content = fs.readFileSync(res.data[0], "utf8");
          loadSrtContent(content, res.data[0]);
        } catch (err) {
          showToast("تعذّر قراءة ملف SRT: " + err.message, "error");
        }
      }
      return;
    }
    els.browserSrtInput.click();
  }

  function loadSrtContent(content, sourcePath) {
    var parsed = SrtUtils.parseSrt(content);
    if (!parsed.length) {
      showToast("الملف لا يحتوي على أسطر SRT صالحة.", "error");
      return;
    }
    pushUndo();
    state.captions = parsed;
    state.rawWords = [];
    if (sourcePath) {
      state.lastSavedSrtPath = sourcePath;
    }
    renderCaptions();
    saveDraft();
    showToast("تم فتح " + parsed.length + " سطر من ملف SRT.", "success");
  }

  function pickManualAudioFile() {
    if (csInterface.isCEP) {
      var res = csInterface.showOpenDialogEx(
        false,
        false,
        "اختر ملف فيديو أو صوت",
        (state.activeSeq && state.activeSeq.projectDir) || "",
        ["mp4", "mov", "mkv", "avi", "wav", "mp3", "m4a", "aac", "flac"]
      );
      if (res.err === 0 && res.data && res.data.length) {
        els.manualFilePath.value = res.data[0];
      }
      return;
    }
    els.browserFileInput.click();
  }

  function bindEvents() {
    // Tabs
    Array.prototype.forEach.call(document.querySelectorAll(".tab-btn"), function (btn) {
      btn.addEventListener("click", function () {
        var tab = btn.dataset.tab;
        Array.prototype.forEach.call(document.querySelectorAll(".tab-btn"), function (b) {
          b.classList.toggle("active", b === btn);
        });
        els.viewEditor.classList.toggle("active", tab === "editor");
        els.viewSettings.classList.toggle("active", tab === "settings");
      });
    });

    // Source mode segmented buttons
    Array.prototype.forEach.call(els.sourceModeGroup.querySelectorAll(".seg-btn"), function (btn) {
      btn.addEventListener("click", function () {
        state.sourceMode = btn.dataset.source;
        Array.prototype.forEach.call(els.sourceModeGroup.querySelectorAll(".seg-btn"), function (b) {
          b.classList.toggle("active", b === btn);
        });
        els.seqOptions.classList.toggle("hidden", state.sourceMode !== "sequence");
        els.fileOptions.classList.toggle("hidden", state.sourceMode !== "file");
      });
    });

    els.btnRefreshSeq.addEventListener("click", refreshSequenceInfo);
    els.btnToggleSource.addEventListener("click", function () {
      setSourceCollapsed(!state.sourceCollapsed);
    });
    els.btnPickFile.addEventListener("click", pickManualAudioFile);
    els.browserFileInput.addEventListener("change", function () {
      if (els.browserFileInput.files && els.browserFileInput.files[0]) {
        els.manualFilePath.value = els.browserFileInput.files[0].name;
      }
    });

    els.languageSelect.addEventListener("change", readSettingsFromUI);
    els.modelSelect.addEventListener("change", readSettingsFromUI);

    els.btnTranscribe.addEventListener("click", startTranscription);
    els.btnCancel.addEventListener("click", cancelTranscription);

    els.btnOpenSrt.addEventListener("click", openSrtFile);
    els.browserSrtInput.addEventListener("change", function () {
      var file = els.browserSrtInput.files && els.browserSrtInput.files[0];
      if (!file) {
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        loadSrtContent(String(reader.result || ""), file.name);
      };
      reader.readAsText(file, "utf-8");
      els.browserSrtInput.value = "";
    });

    els.btnAddCue.addEventListener("click", function () {
      pushUndo();
      var last = state.captions[state.captions.length - 1];
      var start = last ? Number((last.end + 0.1).toFixed(3)) : 0;
      var newCue = {
        id: state.captions.length + 1,
        start: start,
        end: Number((start + 2.0).toFixed(3)),
        text: "",
        words: []
      };
      state.captions.push(newCue);
      state.selectedCueId = newCue.id;
      renderCaptions(true);
      saveDraft();
    });

    els.btnUndo.addEventListener("click", undo);
    els.btnRedo.addEventListener("click", redo);

    els.btnToggleFind.addEventListener("click", function () {
      els.findBar.classList.toggle("hidden");
      if (!els.findBar.classList.contains("hidden")) {
        els.reflowBar.classList.add("hidden");
        els.findInput.focus();
      }
    });
    els.btnToggleReflow.addEventListener("click", function () {
      els.reflowBar.classList.toggle("hidden");
      if (!els.reflowBar.classList.contains("hidden")) {
        els.findBar.classList.add("hidden");
      }
    });

    els.btnReplaceAll.addEventListener("click", function () {
      var query = els.findInput.value;
      var replacement = els.replaceInput.value;
      if (!query) {
        showToast("اكتب النص المراد البحث عنه.", "error");
        return;
      }
      var total = 0;
      pushUndo();
      state.captions.forEach(function (c) {
        if (c.text.indexOf(query) !== -1) {
          var parts = c.text.split(query);
          total += parts.length - 1;
          c.text = parts.join(replacement);
          c.words = [];
        }
      });
      if (total > 0) {
        els.findStatus.textContent = "تم استبدال " + total + " موضع.";
        renderCaptions();
        saveDraft();
      } else {
        state.undoStack.pop();
        updateUndoRedoButtons();
        els.findStatus.textContent = "لا توجد مطابقات.";
      }
    });

    els.btnShiftMinus.addEventListener("click", function () {
      if (!state.captions.length) {
        return;
      }
      pushUndo();
      state.captions = SrtUtils.shiftCaptions(state.captions, -0.5);
      renderCaptions();
      saveDraft();
      showToast("تم تقديم التوقيت 0.5 ثانية.", "");
    });

    els.btnShiftPlus.addEventListener("click", function () {
      if (!state.captions.length) {
        return;
      }
      pushUndo();
      state.captions = SrtUtils.shiftCaptions(state.captions, 0.5);
      renderCaptions();
      saveDraft();
      showToast("تم تأخير التوقيت 0.5 ثانية.", "");
    });

    els.btnNormalizePunct.addEventListener("click", function () {
      if (!state.captions.length) {
        return;
      }
      pushUndo();
      state.captions.forEach(function (c) {
        c.text = c.text
          .split("\n")
          .map(SrtUtils.normalizeArabicSpacing)
          .join("\n");
      });
      renderCaptions();
      saveDraft();
      showToast("تم تنظيف مسافات الترقيم العربي.", "success");
    });

    els.btnApplyReflow.addEventListener("click", function () {
      if (!state.captions.length) {
        return;
      }
      readSettingsFromUI();
      pushUndo();
      if (state.rawWords.length > 0) {
        state.captions = SrtUtils.regroupWordsToCaptions(state.rawWords, {
          maxWordsPerCue: state.settings.maxWords,
          maxCharsPerLine: state.settings.maxChars,
          maxLines: state.settings.maxLines,
          style: state.settings.captionStyle
        });
      } else {
        state.captions.forEach(function (c) {
          c.text = SrtUtils.wrapLines(c.text, state.settings.maxChars, state.settings.maxLines);
        });
      }
      renderCaptions();
      saveDraft();
      showToast("تم إعادة توزيع الأسطر بنجاح.", "success");
    });

    // Settings
    els.btnCheckEnv.addEventListener("click", checkEnvironment);
    els.btnSaveSettings.addEventListener("click", function () {
      readSettingsFromUI();
      renderCaptions();
      showToast("تم حفظ الإعدادات.", "success");
    });
    els.btnClearDraft.addEventListener("click", function () {
      if (!window.confirm("مسح كل الكابشن الحالي من المسودة؟")) {
        return;
      }
      pushUndo();
      state.captions = [];
      state.rawWords = [];
      state.lastSavedSrtPath = "";
      saveDraft();
      renderCaptions();
      showToast("تم مسح المسودة.", "");
    });

    // Export Footer
    ["optRtlMarks", "optBom", "optCrlf"].forEach(function (id) {
      els[id].addEventListener("change", readSettingsFromUI);
    });
    els.btnExportSrt.addEventListener("click", function () {
      handleExportAndImport(false);
    });
    els.btnImportToProject.addEventListener("click", function () {
      handleExportAndImport(true);
    });
    els.btnCopySrt.addEventListener("click", handleCopySrt);

    // Global keyboard shortcuts (Undo / Redo)
    document.addEventListener("keydown", function (e) {
      var mod = e.ctrlKey || e.metaKey;
      if (!mod) {
        return;
      }
      var targetTag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : "";
      if (targetTag === "textarea" || targetTag === "input") {
        return;
      }
      if (e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey)) {
        e.preventDefault();
        redo();
      }
    });
  }

  function init() {
    cacheElements();
    applySettingsToUI();
    loadDraft();
    bindEvents();
    renderCaptions();
    refreshSequenceInfo();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
