/*
 * Auto Caption AR - Backend selection (pure logic, unit-testable)
 *
 * Release builds ship a frozen backend executable produced by PyInstaller
 * (backend-dist/, onedir layout). The panel must prefer it so end users
 * never need Python, pip, Homebrew or FFmpeg installed. The plain
 * backend/transcribe.py + system Python path is a development fallback only.
 */
(function (root, factory) {
  // CEP --mixed-context exposes Node globals (module/exports) AND window.
  // Always set the window global main.js reads; also export for Node tests.
  var api = factory();
  root.BackendSelect = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /*
   * CEP's getSystemPath returns a file:// URL. The bundled CSInterface
   * strips "file://" leaving "/C:/Users/..." on Windows, and Node's
   * fs.existsSync rejects that leading slash before the drive letter —
   * the panel then reports the backend missing even though it is
   * installed correctly. Normalize to a real filesystem path.
   */
  function normalizeExtensionRoot(extRoot, platform) {
    var p = String(extRoot || "").trim();
    if (!p) {
      return "";
    }
    if (p.indexOf("file://") === 0) {
      p = p.replace(/^file:\/\//, "");
      try {
        p = decodeURI(p);
      } catch (e) {}
    }
    if (platform === "win32") {
      p = p.replace(/\//g, "\\");
      // "\C:\Users\..." -> "C:\Users\..."
      p = p.replace(/^\\([A-Za-z]:\\)/, "$1");
    }
    return p;
  }

  function frozenBackendCandidates(extRoot, platform, join) {
    var exe = platform === "win32" ? "autocaption-backend.exe" : "autocaption-backend";
    return [
      // PyInstaller onedir: backend-dist/autocaption-backend/autocaption-backend
      join(extRoot, "backend-dist", "autocaption-backend", exe),
      // Flat layout (onefile or manually copied): backend-dist/autocaption-backend
      join(extRoot, "backend-dist", exe)
    ];
  }

  /*
   * opts: { extRoot, platform, join, existsSync }
   * Returns one of:
   *   { kind: "frozen", cmd: <exe path>, argsPrefix: [] }
   *   { kind: "python-dev", scriptPath: <transcribe.py path> }
   *   null  (nothing usable found)
   */
  function resolveBackend(opts) {
    var extRoot = normalizeExtensionRoot(opts.extRoot || "", opts.platform || "");
    var platform = opts.platform || "";
    var join = opts.join;
    var existsSync = opts.existsSync;
    if (!extRoot || typeof join !== "function" || typeof existsSync !== "function") {
      return null;
    }
    var candidates = frozenBackendCandidates(extRoot, platform, join);
    for (var i = 0; i < candidates.length; i++) {
      if (existsSync(candidates[i])) {
        return { kind: "frozen", cmd: candidates[i], argsPrefix: [] };
      }
    }
    var scriptPath = join(extRoot, "backend", "transcribe.py");
    if (existsSync(scriptPath)) {
      return { kind: "python-dev", scriptPath: scriptPath };
    }
    return null;
  }

  /*
   * Derive the extension root from the panel page URL
   * (window.location.href), e.g.
   *   file:///C:/Users/MAK/AppData/Roaming/Adobe/CEP/extensions/auto-caption-premiere/index.html
   *   -> C:\Users\MAK\...\auto-caption-premiere
   * Fallback for when CEP getSystemPath returns empty. Handles
   * percent-encoded spaces/Arabic usernames, query strings and hashes.
   * Returns "" for non-file URLs.
   */
  function extensionRootFromLocationHref(href, platform) {
    var p = String(href || "").trim();
    if (p.indexOf("file:") !== 0) {
      return "";
    }
    p = p.replace(/^file:\/\//, "").replace(/^file:/, "");
    p = p.split("#")[0].split("?")[0];
    try {
      p = decodeURIComponent(p);
    } catch (e) {
      try {
        p = decodeURI(p);
      } catch (e2) {}
    }
    // Drop the page filename (index.html) -> containing directory.
    var slash = p.lastIndexOf("/");
    if (slash < 0) {
      return "";
    }
    p = p.slice(0, slash);
    return normalizeExtensionRoot(p, platform);
  }

  /* Every path resolveBackend checks, for error messages/screenshots. */
  function backendSearchPaths(opts) {
    var extRoot = normalizeExtensionRoot(opts.extRoot || "", opts.platform || "");
    var join = opts.join;
    if (!extRoot || typeof join !== "function") {
      return [];
    }
    return frozenBackendCandidates(extRoot, opts.platform || "", join).concat([
      join(extRoot, "backend", "transcribe.py")
    ]);
  }

  return {
    normalizeExtensionRoot: normalizeExtensionRoot,
    extensionRootFromLocationHref: extensionRootFromLocationHref,
    frozenBackendCandidates: frozenBackendCandidates,
    backendSearchPaths: backendSearchPaths,
    resolveBackend: resolveBackend
  };
});
