#!/usr/bin/env python3
"""
Assemble one downloadable release zip per platform.

Layout inside the zip (what the end user sees after extracting):
    AutoCaptionAR-<label>/
        1-INSTALL.bat          (Windows)  or  1-INSTALL.command (macOS)
        auto-caption-premiere/ (CEP panel + backend-dist/ frozen backend)
        اقرأني.txt              (Arabic install guide, plain text)
        README.txt
        LICENSES/THIRD-PARTY-LICENSES.txt

Usage:
    python scripts/package_release.py --label windows \
        --backend-dist dist/autocaption-backend \
        --version 1.1.0 --out-dir dist-release
"""
from __future__ import annotations

import argparse
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PANEL_SRC = ROOT / "auto-caption-premiere"

# Development-only files that must not ship to end users.
PANEL_EXCLUDES = {"tests", "__pycache__", ".DS_Store"}


def copy_panel(dest: Path) -> None:
    def ignore(_dir: str, names: list[str]) -> set[str]:
        return {n for n in names if n in PANEL_EXCLUDES}

    shutil.copytree(PANEL_SRC, dest, ignore=ignore)


def main() -> int:
    parser = argparse.ArgumentParser(description="Package one Auto Caption AR release zip")
    parser.add_argument("--label", required=True,
                        help="windows | mac-arm64 | mac-intel")
    parser.add_argument("--backend-dist", required=True,
                        help="PyInstaller onedir output dir (dist/autocaption-backend)")
    parser.add_argument("--version", default=None,
                        help="ignored if the panel manifest carries a version")
    parser.add_argument("--out-dir", default="dist-release")
    args = parser.parse_args()

    # The panel manifest is the single source of truth for the version,
    # so the zip name always matches the shipped panel even when CI
    # passes a stale --version.
    import re
    manifest = (PANEL_SRC / "CSXS" / "manifest.xml").read_text(encoding="utf-8")
    m = re.search(r'ExtensionBundleVersion="([^"]+)"', manifest)
    version = m.group(1) if m else (args.version or "0.0.0")

    backend_dist = Path(args.backend_dist).resolve()
    exe_name = "autocaption-backend.exe" if args.label == "windows" else "autocaption-backend"
    if not (backend_dist / exe_name).is_file():
        print(f"error: frozen backend not found: {backend_dist / exe_name}", file=sys.stderr)
        return 1

    is_windows = args.label == "windows"
    bundle_name = f"AutoCaptionAR-{args.label}"
    out_dir = (ROOT / args.out_dir).resolve()
    staging = out_dir / "staging" / bundle_name
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True)

    # Panel + frozen backend inside it (backend-dist/autocaption-backend/...)
    panel_dest = staging / "auto-caption-premiere"
    copy_panel(panel_dest)
    shutil.copytree(backend_dist, panel_dest / "backend-dist" / "autocaption-backend")

    # Installer at the top level so the user sees exactly one thing to run.
    if is_windows:
        shutil.copy2(ROOT / "installers" / "windows" / "install.bat", staging / "1-INSTALL.bat")
    else:
        installer = staging / "1-INSTALL.command"
        shutil.copy2(ROOT / "installers" / "mac" / "install.command", installer)
        installer.chmod(0o755)
        backend_exe = panel_dest / "backend-dist" / "autocaption-backend" / "autocaption-backend"
        backend_exe.chmod(0o755)

    # Docs + license notices
    shutil.copy2(ROOT / "INSTALL.md", staging / "اقرأني.txt")
    shutil.copy2(ROOT / "README.md", staging / "README.txt")
    (staging / "LICENSES").mkdir()
    shutil.copy2(ROOT / "LICENSES" / "THIRD-PARTY-LICENSES.txt",
                 staging / "LICENSES" / "THIRD-PARTY-LICENSES.txt")

    zip_path = out_dir / f"{bundle_name}-v{version}.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for file in sorted(staging.rglob("*")):
            if file.is_file():
                zf.write(file, file.relative_to(staging.parent))
    print(zip_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
