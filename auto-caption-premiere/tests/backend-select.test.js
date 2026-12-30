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
