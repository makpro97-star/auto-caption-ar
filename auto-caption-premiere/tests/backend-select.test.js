const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const BackendSelect = require("../js/backend-select.js");

function fakeFs(existing) {
  const set = new Set(existing);
  return (p) => set.has(p);
}

test("prefers frozen onedir backend on macOS", () => {
  const ext = "/ext";
  const frozen = path.join(ext, "backend-dist", "autocaption-backend", "autocaption-backend");
  const script = path.join(ext, "backend", "transcribe.py");
  const res = BackendSelect.resolveBackend({
    extRoot: ext, platform: "darwin", join: path.join, existsSync: fakeFs([frozen, script])
  });
  assert.deepEqual(res, { kind: "frozen", cmd: frozen, argsPrefix: [] });
});

test("prefers frozen .exe backend on Windows (flat layout)", () => {
  const ext = "C:\\ext";
  const winJoin = path.win32.join;
  const frozen = winJoin(ext, "backend-dist", "autocaption-backend.exe");
  const script = winJoin(ext, "backend", "transcribe.py");
  const res = BackendSelect.resolveBackend({
    extRoot: ext, platform: "win32", join: winJoin, existsSync: fakeFs([frozen, script])
  });
  assert.equal(res.kind, "frozen");
  assert.equal(res.cmd, frozen);
});

test("falls back to transcribe.py for development when no frozen backend", () => {
  const ext = "/ext";
  const script = path.join(ext, "backend", "transcribe.py");
  const res = BackendSelect.resolveBackend({
    extRoot: ext, platform: "darwin", join: path.join, existsSync: fakeFs([script])
  });
  assert.deepEqual(res, { kind: "python-dev", scriptPath: script });
});

test("returns null when nothing is installed", () => {
  const res = BackendSelect.resolveBackend({
    extRoot: "/ext", platform: "darwin", join: path.join, existsSync: fakeFs([])
  });
  assert.equal(res, null);
});

test("normalizes CEP file:// extension path on Windows", () => {
  assert.equal(
    BackendSelect.normalizeExtensionRoot(
      "file:///C:/Users/Test/AppData/Roaming/Adobe/CEP/extensions/auto-caption-premiere",
      "win32"
    ),
    "C:\\Users\\Test\\AppData\\Roaming\\Adobe\\CEP\\extensions\\auto-caption-premiere"
  );
  // CSInterface already stripped file:// leaving a leading slash
  assert.equal(
    BackendSelect.normalizeExtensionRoot("/C:/Users/Test/ext", "win32"),
    "C:\\Users\\Test\\ext"
  );
  assert.equal(
    BackendSelect.normalizeExtensionRoot("file:///Users/test/ext", "darwin"),
    "/Users/test/ext"
  );
});

test("resolves backend from un-normalized Windows CEP path", () => {
  const winJoin = path.win32.join;
  const frozen = "C:\\Users\\Test\\ext\\backend-dist\\autocaption-backend\\autocaption-backend.exe";
  const res = BackendSelect.resolveBackend({
    extRoot: "/C:/Users/Test/ext", platform: "win32", join: winJoin, existsSync: fakeFs([frozen])
  });
  assert.equal(res.kind, "frozen");
  assert.equal(res.cmd, frozen);
});

test("backendSearchPaths lists frozen layouts and dev script", () => {
  const paths = BackendSelect.backendSearchPaths({
    extRoot: "/C:/ext", platform: "win32", join: path.win32.join
  });
  assert.deepEqual(paths, [
    "C:\\ext\\backend-dist\\autocaption-backend\\autocaption-backend.exe",
    "C:\\ext\\backend-dist\\autocaption-backend.exe",
    "C:\\ext\\backend\\transcribe.py"
  ]);
});

test("normalizes Windows CEP path with spaces and %20", () => {
  assert.equal(
    BackendSelect.normalizeExtensionRoot(
      "file:///C:/Users/Mohammed%20Abbas/AppData/Roaming/Adobe/CEP/extensions/auto-caption-premiere",
      "win32"
    ),
    "C:\\Users\\Mohammed Abbas\\AppData\\Roaming\\Adobe\\CEP\\extensions\\auto-caption-premiere"
  );
  const frozen = "C:\\Users\\Mohammed Abbas\\ext\\backend-dist\\autocaption-backend\\autocaption-backend.exe";
  const res = BackendSelect.resolveBackend({
    extRoot: "file:///C:/Users/Mohammed%20Abbas/ext",
    platform: "win32", join: path.win32.join, existsSync: fakeFs([frozen])
  });
  assert.equal(res.cmd, frozen);
  const searched = BackendSelect.backendSearchPaths({
    extRoot: "file:///C:/Users/Mohammed%20Abbas/ext",
    platform: "win32", join: path.win32.join
  });
  assert.equal(searched[0], frozen);
});

test("derives extension root from Windows location.href with encoded spaces", () => {
  assert.equal(
    BackendSelect.extensionRootFromLocationHref(
      "file:///C:/Users/Mohammed%20Abbas/AppData/Roaming/Adobe/CEP/extensions/auto-caption-premiere/index.html",
      "win32"
    ),
    "C:\\Users\\Mohammed Abbas\\AppData\\Roaming\\Adobe\\CEP\\extensions\\auto-caption-premiere"
  );
});

test("derives extension root from location.href with Arabic username", () => {
  const href = "file:///C:/Users/" + encodeURIComponent("محمد") +
    "/AppData/Roaming/Adobe/CEP/extensions/auto-caption-premiere/index.html?x=1#top";
  assert.equal(
    BackendSelect.extensionRootFromLocationHref(href, "win32"),
    "C:\\Users\\محمد\\AppData\\Roaming\\Adobe\\CEP\\extensions\\auto-caption-premiere"
  );
});

test("derives extension root from macOS location.href, rejects non-file", () => {
  assert.equal(
    BackendSelect.extensionRootFromLocationHref(
      "file:///Users/test/Library/Application%20Support/Adobe/CEP/extensions/auto-caption-premiere/index.html",
      "darwin"
    ),
    "/Users/test/Library/Application Support/Adobe/CEP/extensions/auto-caption-premiere"
  );
  assert.equal(BackendSelect.extensionRootFromLocationHref("https://example.com/index.html", "win32"), "");
  assert.equal(BackendSelect.extensionRootFromLocationHref("", "win32"), "");
});

test("mixed context (CEP): window global set even when module/exports exist", () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  for (const [file, globalName] of [
    ["../js/backend-select.js", "BackendSelect"],
    ["../js/srt-utils.js", "SrtUtils"]
  ]) {
    const code = fs.readFileSync(path.join(__dirname, file), "utf8");
    const fakeWindow = {};
    const fakeModule = { exports: {} };
    const sandbox = {
      self: fakeWindow,
      window: fakeWindow,
      module: fakeModule,
      exports: fakeModule.exports,
      console
    };
    vm.runInNewContext(code, sandbox);
    assert.equal(typeof fakeWindow[globalName], "object", globalName + " on window");
    assert.equal(fakeModule.exports, fakeWindow[globalName], globalName + " same api");
  }
});
