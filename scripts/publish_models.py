#!/usr/bin/env python3
"""Publish Whisper models as GitHub Release assets (models-v1).

Runs in CI with GITHUB_TOKEN (contents: write). Downloads each model from
HuggingFace once (with retry/backoff for 429), zips it, splits assets over
GitHub's 2 GB limit, uploads to the models-v1 release, and finally uploads
models-manifest.json with sizes + sha256 for the backend to verify.
Skips models whose assets already exist, so re-runs are cheap.
Models are MIT-licensed Systran/deepdml faster-whisper conversions.
"""
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

REPO = os.environ.get("GITHUB_REPOSITORY", "makpro97-star/auto-caption-ar")
TOKEN = os.environ["GITHUB_TOKEN"]
TAG = "models-v1"
# GitHub's asset-upload API returns 400 for ~1.5 GB single assets from CI
# (small at 486 MB worked; medium/turbo/large parts did not), so split every
# model into <=450 MB parts. The backend reassembles parts from the manifest.
SPLIT_BYTES = 450_000_000
MODELS = {
    "tiny": ("Systran/faster-whisper-tiny", ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]),
    "base": ("Systran/faster-whisper-base", ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]),
    "small": ("Systran/faster-whisper-small", ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]),
    "medium": ("Systran/faster-whisper-medium", ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]),
    "large-v3-turbo": ("deepdml/faster-whisper-large-v3-turbo-ct2", ["config.json", "model.bin", "preprocessor_config.json", "tokenizer.json", "vocabulary.json"]),
    "large-v3": ("Systran/faster-whisper-large-v3", ["config.json", "model.bin", "preprocessor_config.json", "tokenizer.json", "vocabulary.json"]),
}


def api(method, url, data=None, headers=None, raw=False, timeout=120):
    req = urllib.request.Request(url, method=method)
    req.add_header("Authorization", f"Bearer {TOKEN}")
    req.add_header("Accept", "application/vnd.github+json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    body = data if raw else (json.dumps(data).encode() if data is not None else None)
    if body is not None and not raw:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, data=body, timeout=timeout) as resp:
        return json.loads(resp.read() or b"{}")


def get_or_create_release():
    try:
        return api("GET", f"https://api.github.com/repos/{REPO}/releases/tags/{TAG}")
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise
    return api("POST", f"https://api.github.com/repos/{REPO}/releases", {
        "tag_name": TAG,
        "name": "Whisper models (Auto Caption AR)",
        "body": "MIT-licensed faster-whisper models (Systran/deepdml conversions), "
                "hosted here so the panel downloads them without HuggingFace rate limits.",
        "prerelease": False,
    })


def download_hf(repo, filename, dest: Path):
    # Alternate the official host with the hf-mirror CDN: CI runner IPs are
    # frequently 429 rate-limited by huggingface.co after the first models.
    hosts = ["huggingface.co", "hf-mirror.com"]
    for attempt in range(1, 9):
        url = f"https://{hosts[(attempt - 1) % 2]}/{repo}/resolve/main/{filename}"
        try:
            existing = dest.stat().st_size if dest.exists() else 0
            req = urllib.request.Request(url, headers={"User-Agent": "AutoCaptionAR-CI"})
            if existing:
                req.add_header("Range", f"bytes={existing}-")
            with urllib.request.urlopen(req, timeout=120) as resp:
                mode = "ab" if existing and resp.status == 206 else "wb"
                with open(dest, mode) as f:
                    while chunk := resp.read(1024 * 1024):
                        f.write(chunk)
            return
        except Exception as exc:
            wait = min(60, 5 * 2 ** (attempt - 1))
            print(f"::warning::HF download {repo}/{filename} attempt {attempt} failed: {exc}; retry in {wait}s", flush=True)
            if attempt == 8:
                raise
            time.sleep(wait)


def sha256(path: Path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def upload_asset(release, path: Path, existing):
    if path.name in existing:
        api("DELETE", f"https://api.github.com/repos/{REPO}/releases/assets/{existing[path.name]}")
    url = release["upload_url"].replace("{?name,label}", f"?name={path.name}")
    size = path.stat().st_size
    print(f"uploading {path.name} ({size/1e6:.0f} MB)", flush=True)
    for attempt in range(1, 4):
        try:
            # Parts are <=450 MB; read whole part (urllib file-object bodies
            # send chunked encoding that GitHub's upload API rejects 400).
            with open(path, "rb") as f:
                data = f.read()
            api("POST", url, data=data, raw=True, timeout=1800,
                headers={"Content-Type": "application/octet-stream",
                         "Content-Length": str(size)})
            return
        except Exception as exc:
            print(f"::warning::upload {path.name} attempt {attempt} failed: {exc}", flush=True)
            if attempt == 3:
                raise
            time.sleep(20 * attempt)
            # A failed attempt may have created a partial asset; remove it.
            try:
                fresh = get_or_create_release()
                for a in fresh.get("assets", []):
                    if a["name"] == path.name:
                        api("DELETE", f"https://api.github.com/repos/{REPO}/releases/assets/{a['id']}")
            except Exception:
                pass


def main():
    work = Path("models-work")
    work.mkdir(exist_ok=True)
    release = get_or_create_release()
    existing = {a["name"]: a["id"] for a in release.get("assets", [])}
    manifest = {"models": {}}
    failures = []
    # Recover manifest entries for already-published models from the old manifest
    if "models-manifest.json" in existing:
        try:
            req = urllib.request.Request(
                f"https://github.com/{REPO}/releases/download/{TAG}/models-manifest.json")
            with urllib.request.urlopen(req, timeout=60) as resp:
                manifest = json.loads(resp.read())
        except Exception as exc:
            print(f"::warning::old manifest unreadable: {exc}", flush=True)

    for model, (repo, files) in MODELS.items():
        try:
            entry = manifest["models"].get(model)
            if entry and all(p["name"] in existing for p in entry["parts"]):
                print(f"{model}: already published, skipping", flush=True)
                continue
            print(f"=== {model} from {repo}", flush=True)
            model_dir = work / model
            model_dir.mkdir(exist_ok=True)
            for filename in files:
                dest = model_dir / filename
                if not dest.exists() or dest.stat().st_size == 0:
                    download_hf(repo, filename, dest)
            zip_path = work / f"{model}.zip"
            with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_STORED) as z:
                for filename in files:
                    z.write(model_dir / filename, f"{model}/{filename}")
            for filename in files:
                (model_dir / filename).unlink()
            parts = []
            if zip_path.stat().st_size <= SPLIT_BYTES:
                parts = [zip_path]
            else:
                idx = 1
                with open(zip_path, "rb") as f:
                    while True:
                        part = work / f"{model}.zip.{idx:03d}"
                        written = 0
                        with open(part, "wb") as out:
                            while written < SPLIT_BYTES:
                                chunk = f.read(min(1024 * 1024, SPLIT_BYTES - written))
                                if not chunk:
                                    break
                                out.write(chunk)
                                written += len(chunk)
                        if written == 0:
                            part.unlink()
                            break
                        parts.append(part)
                        idx += 1
                zip_path.unlink()
            manifest["models"][model] = {"parts": [
                {"name": p.name, "size": p.stat().st_size, "sha256": sha256(p)} for p in parts
            ]}
            for part in parts:
                upload_asset(release, part, existing)
                part.unlink()
            # Refresh manifest after each model so partial progress is usable
            manifest_path = work / "models-manifest.json"
            manifest_path.write_text(json.dumps(manifest, indent=1))
            release = get_or_create_release()
            existing = {a["name"]: a["id"] for a in release.get("assets", [])}
            upload_asset(release, manifest_path, existing)
        except Exception as exc:
            print(f"::error::{model} failed: {exc}", flush=True)
            manifest["models"].pop(model, None)
            failures.append(model)
    print("models release complete:", json.dumps(manifest)[:500], flush=True)
    if failures:
        print("::error::failed models:", ", ".join(failures), flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
