# Release Checklist — Auto Caption AR

Windows is the primary release. macOS (arm64 + Intel) builds from the same
workflow as a secondary target. **Nothing is code-signed** (Mohammed's
choice): SmartScreen / Gatekeeper warnings are expected and explained in
`INSTALL.md`.

## What Mohammed must do himself

### Option A — GitHub cloud build (chosen: no Windows PC needed)
Suggested repository name: **`auto-caption-ar`**
1. Connect/create a GitHub account, then create a new repository named
   `auto-caption-ar`. Public repo = free Actions minutes and a public
   download page; private also builds, but artifact/release downloads
   then need a GitHub login, so public is better for publishing.
2. Push this folder's contents to the repo root on branch `main`
   (`.github/workflows/release.yml` must be at the repo root).
3. **First test build (no tag needed):** open the repo's **Actions** tab
   (enable Actions if GitHub asks), choose
   **"Build and release Auto Caption AR"**, click **Run workflow**,
   keep version `1.1.0`, and run it on `main`.
4. When the run is green, open it and download the
   **`AutoCaptionAR-windows`** artifact at the bottom of the run page.
   Note: GitHub wraps artifacts in an outer zip — extract it once to get
   `AutoCaptionAR-windows-v1.1.0.zip`, which is the file end users get.
   Artifacts expire after 90 days and need a GitHub login to download,
   so they are for testing, not the public download page.
5. **Public release:** create and push a version tag
   (`git tag v1.1.0 && git push origin v1.1.0`, or draft it from the
   repo's **Releases** page). The same workflow then also creates a
   GitHub Release with all three zips attached (Windows first in the
   notes) — share that release link as the download page.
6. Test the Windows zip on a real Windows PC (see below) before
   announcing it widely.

### Option B — Build on your own Windows PC (no GitHub)
1. Install Python 3.12 (64-bit) from python.org, ticking "Add to PATH".
2. In this folder: `pip install -r build\requirements-build.txt`
3. `python -m PyInstaller --noconfirm --clean build\autocaption-backend.spec`
4. `python scripts\package_release.py --label windows --backend-dist dist\autocaption-backend --version 1.1.0`
5. The zip appears in `dist-release\`. Upload it wherever you publish.

## What is automated
- Unit tests for the panel (SRT utils + backend selection) on every build.
- PyInstaller freeze of the backend on windows-latest, macos-14 (arm64),
  macos-13 (Intel) with Python 3.12 and pinned dependencies.
- Smoke test: frozen backend `--check` must report faster-whisper,
  FFmpeg and frozen mode OK, or the build fails.
- Packaging each platform zip (installer + panel + frozen backend +
  Arabic README/INSTALL + license notices).
- On a `v*` tag: creating the GitHub Release and attaching all zips.

## First real Windows test (must do before publishing widely)
- [ ] Fresh Windows 10/11 PC (or VM) with Premiere Pro, no Python installed.
- [ ] Download zip, extract, run `1-INSTALL.bat`; confirm SmartScreen
      bypass (More info → Run anyway) matches INSTALL.md wording.
- [ ] Installer finishes, backend check passes, panel appears in
      Window → Extensions after restarting Premiere.
- [ ] First transcription downloads the `small` model (~490 MB) with
      progress, then captions appear; import-to-project works.
- [ ] Test timeline mode, selected-clip mode, and file mode.
- [ ] Test on a machine with an NVIDIA GPU and one without (CPU path).
- [ ] Re-run installer over the existing install (backup created, no error).
- [ ] Uninstall by deleting the extension folder; panel disappears.

## Known risks
- **PyInstaller + native deps:** ctranslate2 / onnxruntime / tokenizers /
  PyAV load native libraries dynamically. The spec uses `collect_all`
  for them, but the first CI build is the real proof — if the smoke test
  or a transcription fails with a missing DLL, add the missing module to
  `hiddenimports` in `build/autocaption-backend.spec`.
- **Antivirus false positives:** unsigned PyInstaller executables are
  sometimes flagged. UPX is disabled to reduce this. If reports come in,
  the only full fix is code signing (currently declined) or submitting
  the file to the antivirus vendor as a false positive.
- **CEP PlayerDebugMode:** unsigned CEP panels only load when
  PlayerDebugMode is enabled; the installers set it for CSXS 9–14
  (registry on Windows, `defaults` on macOS). If a future Premiere
  version drops CEP, the panel must be ported to UXP.
- **macos-13 (Intel) runners:** GitHub is retiring Intel macOS runners;
  if that job starts failing to schedule, drop the Intel build or move
  to whatever Intel label GitHub offers then. Windows/mac-arm64 are
  unaffected.
- **Model download:** first run needs internet and ~490 MB for `small`;
  Hugging Face availability affects first-run success.
- **Version bumps:** dependency pins are exact on purpose. Bump them
  deliberately in `backend/requirements.txt` +
  `build/requirements-build.txt`, then re-run the full Windows test.
