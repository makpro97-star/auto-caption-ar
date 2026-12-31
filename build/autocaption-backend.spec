# -*- mode: python ; coding: utf-8 -*-
"""
PyInstaller spec: freeze backend/transcribe.py into a standalone backend.

Build (Python 3.12, on the target OS — PyInstaller cannot cross-compile):
    pip install -r build/requirements-build.txt
    pyinstaller --noconfirm --clean build/autocaption-backend.spec

Output (onedir): dist/autocaption-backend/autocaption-backend[.exe]
plus its _internal/ libraries and the bundled ffmpeg binary.

Unsigned by design: Mohammed chose not to code-sign; the install guide
explains the macOS Gatekeeper / Windows SmartScreen warnings honestly.
"""
import os
import sys

from PyInstaller.utils.hooks import collect_all

ROOT = os.path.abspath(os.path.join(SPECPATH, ".."))
BACKEND = os.path.join(ROOT, "auto-caption-premiere", "backend", "transcribe.py")

# Bundle a static ffmpeg binary from the imageio-ffmpeg wheel so the frozen
# backend finds it next to the executable (see find_ffmpeg in transcribe.py).
import shutil

import imageio_ffmpeg

# imageio-ffmpeg ships a versioned name (ffmpeg-win-x86_64-v7.1.exe etc.);
# the backend looks for plain ffmpeg[.exe] next to the frozen executable,
# so stage a renamed copy and bundle that.
ffmpeg_src = imageio_ffmpeg.get_ffmpeg_exe()
ffmpeg_name = "ffmpeg.exe" if sys.platform == "win32" else "ffmpeg"
ffmpeg_stage_dir = os.path.join(ROOT, "build", "ffmpeg-bin")
os.makedirs(ffmpeg_stage_dir, exist_ok=True)
ffmpeg_exe = os.path.join(ffmpeg_stage_dir, ffmpeg_name)
shutil.copyfile(ffmpeg_src, ffmpeg_exe)
binaries = [(ffmpeg_exe, ".")]
datas = []
hiddenimports = [
    "faster_whisper",
    "ctranslate2",
    "onnxruntime",
    "tokenizers",
    "huggingface_hub",
    "av",
    "numpy",
    "imageio_ffmpeg",
    "certifi",
]

# These packages load native libraries / data files dynamically; collect
# everything they ship so the frozen backend does not miss a .dylib/.dll.
for pkg in ("faster_whisper", "ctranslate2", "onnxruntime", "tokenizers",
            "huggingface_hub", "av", "imageio_ffmpeg", "numpy", "certifi"):
    pkg_datas, pkg_binaries, pkg_hidden = collect_all(pkg)
    datas += pkg_datas
    binaries += pkg_binaries
    hiddenimports += pkg_hidden

a = Analysis(
    [BACKEND],
    pathex=[os.path.dirname(BACKEND)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "pytest", "IPython"],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="autocaption-backend",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,  # UPX triggers antivirus false positives; keep it off
    console=True,  # the panel reads NDJSON events from stdout
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,  # native arch of the build runner (arm64/Intel/Win64)
    codesign_identity=None,  # unsigned by choice
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="autocaption-backend",
)
