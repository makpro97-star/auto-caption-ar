/*
 * Lightweight Adobe CEP CSInterface wrapper.
 * Supports real Premiere Pro CEP hosts and degrades gracefully in browser previews.
 */
(function (root) {
  "use strict";

  var SystemPath = {
    USER_DATA: "userData",
    COMMON_FILES: "commonFiles",
    MY_DOCUMENTS: "myDocuments",
    APPLICATION: "application",
    EXTENSION: "extension",
    HOST_APPLICATION: "hostApplication"
  };

  function CSInterface() {
    this.isCEP = typeof root.__adobe_cep__ !== "undefined";
  }

  CSInterface.prototype.evalScript = function (script, callback) {
    if (!this.isCEP) {
      if (typeof callback === "function") {
        callback("EvalScript error: NOT_IN_CEP");
      }
      return;
    }
    try {
      root.__adobe_cep__.evalScript(script, callback || function () {});
    } catch (err) {
      if (typeof callback === "function") {
        callback(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }));
      }
    }
  };

  CSInterface.prototype.getSystemPath = function (pathType) {
    if (!this.isCEP) {
      return "";
    }
    var p = root.__adobe_cep__.getSystemPath(pathType);
    if (p && p.indexOf("file://") === 0) {
      p = decodeURI(p.replace(/^file:\/\//, ""));
      // Windows paths returned like /C:/Users/...
      if (/^\/[A-Za-z]:/.test(p)) {
        p = p.slice(1);
      }
    }
    return p || "";
  };

  CSInterface.prototype.getHostEnvironment = function () {
    if (!this.isCEP) {
      return null;
    }
    try {
      return JSON.parse(root.__adobe_cep__.getHostEnvironment());
    } catch (err) {
      return null;
    }
  };

  CSInterface.prototype.getOSInformation = function () {
    if (!this.isCEP) {
      return navigator.platform || "";
    }
    return root.__adobe_cep__.getOSInformation();
  };

  CSInterface.prototype.addEventListener = function (type, listener, obj) {
    if (this.isCEP && typeof root.__adobe_cep__.addEventListener === "function") {
      root.__adobe_cep__.addEventListener(type, listener, obj);
    }
  };

  CSInterface.prototype.showOpenDialogEx = function (allowMultiple, chooseDirectory, title, initialPath, fileTypes) {
    if (root.cep && root.cep.fs && typeof root.cep.fs.showOpenDialogEx === "function") {
      return root.cep.fs.showOpenDialogEx(
        Boolean(allowMultiple),
        Boolean(chooseDirectory),
        title || "اختر ملفاً",
        initialPath || "",
        fileTypes || []
      );
    }
    return { err: -1, data: [] };
  };

  CSInterface.prototype.showSaveDialogEx = function (title, initialPath, fileTypes, defaultName, friendlyName) {
    if (root.cep && root.cep.fs && typeof root.cep.fs.showSaveDialogEx === "function") {
      return root.cep.fs.showSaveDialogEx(
        title || "حفظ ملف SRT",
        initialPath || "",
        fileTypes || ["srt"],
        defaultName || "captions.srt",
        friendlyName || "SubRip Subtitle (*.srt)"
      );
    }
    return { err: -1, data: "" };
  };

  root.SystemPath = SystemPath;
  root.CSInterface = CSInterface;
})(window);
