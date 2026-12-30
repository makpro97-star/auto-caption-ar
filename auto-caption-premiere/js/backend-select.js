/*
 * Auto Caption AR - Backend selection (pure logic, unit-testable)
 *
 * Release builds ship a frozen backend executable produced by PyInstaller
 * (backend-dist/, onedir layout). The panel must prefer it so end users
 * never need Python, pip, Homebrew or FFmpeg installed. The plain
 * backend/transcribe.py + system Python path is a development fallback only.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.BackendSelect = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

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
    var extRoot = opts.extRoot || "";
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

  return {
    frozenBackendCandidates: frozenBackendCandidates,
    resolveBackend: resolveBackend
  };
});
