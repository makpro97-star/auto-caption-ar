#!/usr/bin/env python3
"""
Auto Caption AR - Local Faster-Whisper Transcription Backend
Outputs newline-delimited JSON (NDJSON) events in UTF-8 to stdout so the
Premiere Pro CEP panel can display real-time progress and Arabic captions.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional


# Force UTF-8 stdout/stderr on Windows so Arabic text never fails with cp1252.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def emit(event: str, **payload: Any) -> None:
    msg = {"event": event, **payload}
    print(json.dumps(msg, ensure_ascii=False), flush=True)


def _usable_exe(candidate: Optional[str]) -> Optional[str]:
    if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
        return candidate
    return None


def find_ffmpeg() -> Optional[str]:
    """Find FFmpeg without relying on the minimal PATH GUI apps inherit.

    Order: explicit env override, the ffmpeg binary bundled next to the
    frozen backend executable (release builds), PATH, the imageio-ffmpeg
    wheel (development), then common Homebrew / manual install locations.
    """
    for env_name in ("AUTO_CAPTION_FFMPEG", "IMAGEIO_FFMPEG_EXE"):
        found = _usable_exe(os.environ.get(env_name))
        if found:
            return found
    exe_name = "ffmpeg.exe" if sys.platform == "win32" else "ffmpeg"
    bundle_dirs = []
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        bundle_dirs.append(Path(meipass))
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).resolve().parent
        bundle_dirs.extend([exe_dir, exe_dir.parent])
    for bundle_dir in bundle_dirs:
        found = _usable_exe(str(bundle_dir / exe_name))
        if found:
            return found
        found = _usable_exe(str(bundle_dir / "ffmpeg" / exe_name))
        if found:
            return found
        # Versioned names from imageio-ffmpeg (ffmpeg-win-x86_64-v7.1.exe…)
        try:
            for candidate in sorted(bundle_dir.glob("ffmpeg*")):
                found = _usable_exe(str(candidate))
                if found:
                    return found
        except OSError:
            pass
    found = _usable_exe(shutil.which("ffmpeg"))
    if found:
        return found
    try:
        import imageio_ffmpeg  # type: ignore

        found = _usable_exe(imageio_ffmpeg.get_ffmpeg_exe())
        if found:
            return found
    except Exception:
        pass
    for candidate in (
        "/opt/homebrew/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
        "/opt/local/bin/ffmpeg",
    ):
        found = _usable_exe(candidate)
        if found:
            return found
    return None


def model_download_root() -> Optional[str]:
    """Keep downloaded Whisper models in a predictable per-user cache."""
    override = os.environ.get("AUTO_CAPTION_MODEL_CACHE")
    if override:
        root = Path(override).expanduser()
    elif sys.platform == "darwin":
        root = Path.home() / "Library" / "Caches" / "AutoCaptionAR" / "models"
    elif sys.platform == "win32":
        local_app_data = os.environ.get("LOCALAPPDATA")
        base = Path(local_app_data) if local_app_data else Path.home() / "AppData" / "Local"
        root = base / "AutoCaptionAR" / "models"
    else:
        root = Path.home() / ".cache" / "AutoCaptionAR" / "models"
    try:
        root.mkdir(parents=True, exist_ok=True)
        return str(root)
    except OSError:
        return None


def detect_cuda() -> bool:
    """True when an NVIDIA GPU is visible (libs may still be missing)."""
    try:
        import ctranslate2  # type: ignore

        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


def _add_cuda_dll_directories() -> None:
    """Expose pip-installed NVIDIA libs / CUDA toolkit to the DLL loader."""
    if sys.platform != "win32" or not hasattr(os, "add_dll_directory"):
        return
    candidates: List[Path] = []
    cuda_path = os.environ.get("CUDA_PATH")
    if cuda_path:
        candidates.append(Path(cuda_path) / "bin")
    try:
        import site

        for base in site.getsitepackages() + [site.getusersitepackages()]:
            nvidia = Path(base) / "nvidia"
            if nvidia.is_dir():
                candidates.extend(sorted(nvidia.glob("*/bin")))
    except Exception:
        pass
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass))
    if getattr(sys, "frozen", False):
        candidates.append(Path(sys.executable).resolve().parent)
    for candidate in candidates:
        try:
            if candidate.is_dir():
                os.add_dll_directory(str(candidate))
        except OSError:
            pass


def cuda_libs_loadable(loader: Any = None) -> bool:
    """True only if cuBLAS *and* cuDNN actually load on this machine.

    An NVIDIA GPU alone is not enough: ctranslate2 needs cublas64_12.dll
    and cudnn64_9.dll, which we deliberately do not bundle (multi-GB).
    Without them CUDA model load dies with a raw DLL error, so auto mode
    must stay on CPU.
    """
    if loader is None:
        import ctypes

        _add_cuda_dll_directories()
        loader = ctypes.WinDLL if sys.platform == "win32" else ctypes.CDLL
    if sys.platform == "win32":
        groups = (("cublas64_12.dll",), ("cudnn64_9.dll", "cudnn64_8.dll"))
    elif sys.platform.startswith("linux"):
        groups = (("libcublas.so.12",), ("libcudnn.so.9", "libcudnn.so.8"))
    else:
        return False
    for names in groups:
        for name in names:
            try:
                loader(name)
                break
            except Exception:
                continue
        else:
            return False
    return True


def cuda_usable() -> bool:
    """GPU present AND CUDA libraries loadable: safe to choose CUDA."""
    return detect_cuda() and cuda_libs_loadable()


_CUDA_ERROR_MARKERS = (
    "cublas", "cudnn", "cuda", "cudart", "nvrtc",
    ".dll is not found", "cannot be loaded",
)


def is_cuda_runtime_error(exc: BaseException) -> bool:
    text = f"{type(exc).__name__}: {exc}".lower()
    return any(marker in text for marker in _CUDA_ERROR_MARKERS)


def run_environment_check() -> int:
    ffmpeg_path = find_ffmpeg()
    fw_installed = False
    fw_version = None
    fw_error = ""
    try:
        import faster_whisper  # type: ignore

        fw_installed = True
        fw_version = getattr(faster_whisper, "__version__", "unknown")
    except Exception as exc:  # surfaced in --check so CI logs show the cause
        fw_error = f"{type(exc).__name__}: {exc}"

    cuda_available = detect_cuda() if fw_installed else False

    # Exercise the real decode path (FFmpeg -> float32 array) so a broken
    # audio decoder is caught by the CI smoke test, not by the user.
    decode_ok = False
    decode_error = ""
    try:
        import struct
        import wave as _wave

        with tempfile.TemporaryDirectory() as _td:
            _wav = os.path.join(_td, "smoke.wav")
            with _wave.open(_wav, "wb") as _wf:
                _wf.setnchannels(1)
                _wf.setsampwidth(2)
                _wf.setframerate(16000)
                _wf.writeframes(b"".join(
                    struct.pack("<h", int(8000 * ((i % 16) / 16 - 0.5)))
                    for i in range(16000)
                ))
            _audio = decode_audio_to_float32(_wav)
            decode_ok = bool(getattr(_audio, "size", 0) > 8000)
    except Exception as exc:
        decode_error = f"{type(exc).__name__}: {exc}"

    # In CI only (never on a user's install check): exercise the real CPU
    # transcription path end to end with the tiny model, so device/library
    # failures are caught by the build, not by the user.
    cpu_transcribe_ok: Optional[bool] = None
    cpu_transcribe_error = ""
    if os.environ.get("CI") and fw_installed and decode_ok:
        try:
            import struct
            import wave as _wave

            from faster_whisper import WhisperModel  # type: ignore

            with tempfile.TemporaryDirectory() as _td:
                _wav = os.path.join(_td, "smoke.wav")
                with _wave.open(_wav, "wb") as _wf:
                    _wf.setnchannels(1)
                    _wf.setsampwidth(2)
                    _wf.setframerate(16000)
                    _wf.writeframes(b"\x00\x00" * 16000)
                _model = load_whisper_model(
                    WhisperModel, "tiny", "cpu", "int8", _td
                )
                _segments, _info = run_transcription(
                    _model, _wav, language="ar", beam_size=1,
                    word_timestamps=False,
                )
                list(_segments)  # consume: lazy errors surface here
            cpu_transcribe_ok = True
        except Exception as exc:
            cpu_transcribe_ok = False
            cpu_transcribe_error = f"{type(exc).__name__}: {exc}"

    emit(
        "check",
        frozen=bool(getattr(sys, "frozen", False)),
        python=sys.executable,
        python_version=sys.version.split()[0],
        faster_whisper_installed=fw_installed,
        faster_whisper_version=fw_version,
        faster_whisper_error=fw_error,
        cuda_available=cuda_available,
        cuda_libs_ok=cuda_libs_loadable() if cuda_available else False,
        ffmpeg_installed=bool(ffmpeg_path),
        ffmpeg_path=ffmpeg_path or "",
        decode_ok=decode_ok,
        decode_error=decode_error,
        cpu_transcribe_ok=cpu_transcribe_ok,
        cpu_transcribe_error=cpu_transcribe_error,
    )
    if cpu_transcribe_ok is False:
        print(
            "::error::CPU transcription smoke failed "
            f"error={cpu_transcribe_error!r}",
            flush=True,
        )
        return 1
    if not fw_installed or not ffmpeg_path or not decode_ok:
        # GitHub Actions turns this into a visible annotation, which is how
        # CI smoke-test failures get diagnosed without log access.
        print(
            "::error::backend check failed "
            f"faster_whisper={fw_installed} error={fw_error!r} "
            f"ffmpeg={ffmpeg_path!r} decode_ok={decode_ok} decode_error={decode_error!r} "
            f"frozen={bool(getattr(sys, 'frozen', False))}",
            flush=True,
        )
    return 0


def build_atempo_filter(speed: float) -> str:
    """Build chained ffmpeg atempo filters for arbitrary positive speed."""
    if speed <= 0 or abs(speed - 1.0) < 0.001:
        return ""
    filters: List[str] = []
    remaining = float(speed)
    while remaining > 2.0:
        filters.append("atempo=2.0")
        remaining /= 2.0
    while remaining < 0.5:
        filters.append("atempo=0.5")
        remaining /= 0.5
    filters.append(f"atempo={remaining:.4f}")
    return ",".join(filters)


def run_ffmpeg(cmd: List[str]) -> None:
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        tail = "\n".join(proc.stderr.strip().splitlines()[-8:])
        raise RuntimeError(f"فشل FFmpeg في معالجة الصوت:\n{tail}")


def extract_single_clip_wav(
    input_path: str,
    output_wav: str,
    start: Optional[float] = None,
    duration: Optional[float] = None,
) -> str:
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        if (start is not None and start > 0) or (duration is not None and duration > 0):
            raise RuntimeError(
                "FFmpeg غير متاح داخل الإضافة. أعد تثبيت الإضافة من ملف التثبيت الرسمي."
            )
        return input_path

    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error"]
    if start is not None and start > 0:
        cmd += ["-ss", f"{start:.4f}"]
    cmd += ["-i", input_path]
    if duration is not None and duration > 0:
        cmd += ["-t", f"{duration:.4f}"]
    cmd += ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", output_wav]
    run_ffmpeg(cmd)
    return output_wav


def mix_manifest_clips_to_wav(manifest_path: str, output_wav: str) -> tuple[str, float]:
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError(
            "FFmpeg غير متاح داخل الإضافة. أعد تثبيت الإضافة من ملف التثبيت الرسمي."
        )

    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    clips: List[Dict[str, Any]] = manifest.get("clips", [])
    range_start = float(manifest.get("rangeStart", 0.0) or 0.0)
    range_end = float(manifest.get("rangeEnd", 0.0) or 0.0)

    valid_clips = [c for c in clips if c.get("mediaPath") and os.path.exists(c["mediaPath"])]
    if not valid_clips:
        raise RuntimeError("لم يتم العثور على أي ملف وسائط صالح من التايملاين.")

    # Fast path for a single clip with simple offset
    if range_end <= range_start:
        range_end = max(float(c.get("end", 0.0)) for c in valid_clips)
    total_duration = max(0.1, range_end - range_start)

    # Deduplicate input files so FFmpeg opens each source file only once
    unique_inputs: List[str] = []
    input_index_map: Dict[str, int] = {}
    for clip in valid_clips:
        p = clip["mediaPath"]
        if p not in input_index_map:
            input_index_map[p] = len(unique_inputs)
            unique_inputs.append(p)

    # Build individual clipped WAV intermediates when there are many clips so we
    # don't hit OS command-line length or file-descriptor limits.
    if len(valid_clips) > 20:
        emit("status", message=f"جاري تجهيز {len(valid_clips)} كليب صوتي...", progress=8)
        temp_dir = Path(output_wav).parent / "clip_parts"
        temp_dir.mkdir(parents=True, exist_ok=True)
        part_args: List[str] = []
        filter_parts: List[str] = []
        mix_labels: List[str] = []
        valid_idx = 0

        for clip in valid_clips:
            c_start = float(clip.get("start", 0.0))
            c_end = float(clip.get("end", 0.0))
            in_pt = float(clip.get("inPoint", 0.0))
            speed = float(clip.get("speed", 1.0) or 1.0)
            if c_end <= c_start:
                continue

            overlap_start = max(c_start, range_start)
            overlap_end = min(c_end, range_end)
            if overlap_end <= overlap_start:
                continue

            clip_offset = overlap_start - c_start
            src_start = max(0.0, in_pt + clip_offset * speed)
            out_dur = overlap_end - overlap_start
            src_dur = out_dur * speed
            delay_ms = max(0, int(round((overlap_start - range_start) * 1000)))

            part_wav = str(temp_dir / f"part_{valid_idx}.wav")
            cmd_part = [
                ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{src_start:.4f}",
                "-t",
                f"{src_dur:.4f}",
                "-i",
                clip["mediaPath"],
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
            ]
            atempo = build_atempo_filter(speed)
            if atempo:
                cmd_part += ["-af", atempo]
            cmd_part += ["-c:a", "pcm_s16le", part_wav]
            run_ffmpeg(cmd_part)

            part_args += ["-i", part_wav]
            label = f"a{valid_idx}"
            filter_parts.append(
                f"[{valid_idx}:a]adelay={delay_ms}|{delay_ms},apad=whole_dur={total_duration:.4f}[{label}]"
            )
            mix_labels.append(f"[{label}]")
            valid_idx += 1

        if valid_idx == 0:
            raise RuntimeError("لا يوجد صوت فعّال ضمن النطاق المحدد.")

        filter_complex = ";".join(filter_parts)
        if valid_idx == 1:
            map_label = mix_labels[0]
        else:
            filter_complex += (
                f";{''.join(mix_labels)}amix=inputs={valid_idx}:duration=longest:dropout_transition=0:normalize=0,"
                f"atrim=0:{total_duration:.4f}[mixed]"
            )
            map_label = "[mixed]"

        cmd_mix = [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            *part_args,
            "-filter_complex",
            filter_complex,
            "-map",
            map_label,
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            output_wav,
        ]
        run_ffmpeg(cmd_mix)
        return output_wav, range_start

    # Direct single-pass filter_complex for <= 20 clips
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error"]
    for p in unique_inputs:
        cmd += ["-i", p]

    filter_parts = []
    mix_labels = []
    valid_idx = 0

    for clip in valid_clips:
        c_start = float(clip.get("start", 0.0))
        c_end = float(clip.get("end", 0.0))
        in_pt = float(clip.get("inPoint", 0.0))
        speed = float(clip.get("speed", 1.0) or 1.0)
        if c_end <= c_start:
            continue

        overlap_start = max(c_start, range_start)
        overlap_end = min(c_end, range_end)
        if overlap_end <= overlap_start:
            continue

        clip_offset = overlap_start - c_start
        src_start = max(0.0, in_pt + clip_offset * speed)
        out_dur = overlap_end - overlap_start
        src_end = src_start + out_dur * speed
        delay_ms = max(0, int(round((overlap_start - range_start) * 1000)))
        in_idx = input_index_map[clip["mediaPath"]]

        chain = [
            f"atrim=start={src_start:.4f}:end={src_end:.4f}",
            "asetpts=PTS-STARTPTS",
        ]
        atempo = build_atempo_filter(speed)
        if atempo:
            chain.append(atempo)
        chain.append("aformat=sample_fmts=s16:sample_rates=16000:channel_layouts=mono")
        if delay_ms > 0:
            chain.append(f"adelay={delay_ms}|{delay_ms}")
        chain.append(f"apad=whole_dur={total_duration:.4f}")

        label = f"a{valid_idx}"
        filter_parts.append(f"[{in_idx}:a]{','.join(chain)}[{label}]")
        mix_labels.append(f"[{label}]")
        valid_idx += 1

    if valid_idx == 0:
        raise RuntimeError("لا يوجد صوت فعّال ضمن النطاق المحدد.")

    filter_complex = ";".join(filter_parts)
    if valid_idx == 1:
        map_label = mix_labels[0]
    else:
        filter_complex += (
            f";{''.join(mix_labels)}amix=inputs={valid_idx}:duration=longest:dropout_transition=0:normalize=0,"
            f"atrim=0:{total_duration:.4f}[mixed]"
        )
        map_label = "[mixed]"

    cmd += [
        "-filter_complex",
        filter_complex,
        "-map",
        map_label,
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        output_wav,
    ]
    run_ffmpeg(cmd)
    return output_wav, range_start


class ModelDownloadError(RuntimeError):
    """Model could not be downloaded; message is user-facing Arabic."""


def _http_status(exc: BaseException) -> Optional[int]:
    for obj in (exc, getattr(exc, "response", None)):
        code = getattr(obj, "status_code", None)
        if isinstance(code, int):
            return code
    m = re.search(r"\b(429|5\d\d)\b", str(exc))
    return int(m.group(1)) if m else None


def _retry_after_seconds(exc: BaseException) -> Optional[float]:
    headers = getattr(getattr(exc, "response", None), "headers", None) or {}
    try:
        value = headers.get("Retry-After") or headers.get("retry-after")
        return min(120.0, float(value)) if value is not None else None
    except (TypeError, ValueError):
        return None


def is_transient_download_error(exc: BaseException) -> bool:
    status = _http_status(exc)
    if status == 429 or (status is not None and 500 <= status < 600):
        return True
    name = type(exc).__name__.lower()
    if any(k in name for k in ("connection", "timeout", "temporarily", "incomplete", "chunked")):
        return True
    text = str(exc).lower()
    return any(
        k in text
        for k in (
            "too many requests",
            "connection error",
            "connection reset",
            "timed out",
            "timeout",
            "temporary failure",
            "name resolution",
            "network is unreachable",
            "eof occurred",
        )
    )


def arabic_download_error(exc: BaseException, model_name: str) -> str:
    status = _http_status(exc)
    if status == 429:
        head = (
            f"تعذّر تنزيل نموذج {model_name}: خادم النماذج مشغول هسه ورفض الطلب "
            "لأنه وصل حد الطلبات (429). انتظر كم دقيقة وجرّب مرة ثانية، "
            "أو اختر نموذجاً أصغر مثل small."
        )
    elif status is not None and 500 <= status < 600:
        head = (
            f"تعذّر تنزيل نموذج {model_name}: خادم النماذج عنده عطل مؤقت "
            f"({status}). انتظر كم دقيقة وجرّب مرة ثانية، أو اختر نموذجاً أصغر."
        )
    else:
        head = (
            f"تعذّر تنزيل نموذج {model_name}. تأكد من اتصال الإنترنت وجرّب مرة "
            "ثانية، أو اختر نموذجاً أصغر مثل small."
        )
    return f"{head}\nتشخيص: {type(exc).__name__}: {exc}"


def _https_opener():
    """urlopen with certifi CA bundle when available (frozen Windows builds
    can lack a usable default CA store, silently breaking GitHub download)."""
    try:
        import certifi
        ctx = ssl.create_default_context(cafile=certifi.where())
    except Exception:
        ctx = ssl.create_default_context()
    def _open(req, timeout=60):
        return urllib.request.urlopen(req, timeout=timeout, context=ctx)
    return _open


MODELS_BASE_URL = os.environ.get(
    "AUTO_CAPTION_MODELS_URL",
    "https://github.com/makpro97-star/auto-caption-ar/releases/download/models-v1",
)
GITHUB_MODELS = ("tiny", "base", "small", "medium", "large-v3-turbo", "large-v3")


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _download_with_resume(url: str, dest: Path, label: str, emit_fn: Any,
                          opener: Any = urllib.request.urlopen) -> None:
    """Download url to dest, resuming a .part file, emitting Arabic progress."""
    for attempt in range(1, 4):
        try:
            _download_once(url, dest, label, emit_fn, opener)
            return
        except Exception as exc:
            emit_fn("status", message=f"تشخيص: تنزيل {dest.name} محاولة {attempt}/3 فشلت: {type(exc).__name__}: {exc}", progress=15)
            if attempt >= 3:
                raise
            time.sleep(5 * attempt)


def _download_once(url: str, dest: Path, label: str, emit_fn: Any,
                   opener: Any) -> None:
    part = dest.with_suffix(dest.suffix + ".part")
    existing = part.stat().st_size if part.exists() else 0
    headers = {"User-Agent": "AutoCaptionAR"}
    if existing:
        headers["Range"] = f"bytes={existing}-"
    req = urllib.request.Request(url, headers=headers)
    with opener(req, timeout=60) as resp:
        status = getattr(resp, "status", 200)
        if existing and status != 206:
            existing = 0  # server ignored Range: restart
        total = existing + int(resp.headers.get("Content-Length") or 0)
        mode = "ab" if existing else "wb"
        done = existing
        last_pct = -1
        with open(part, mode) as f:
            while True:
                chunk = resp.read(1024 * 256)
                if not chunk:
                    break
                f.write(chunk)
                done += len(chunk)
                if total:
                    pct = int(done * 100 / total)
                    if pct >= last_pct + 5 or pct == 100:
                        last_pct = pct
                        emit_fn(
                            "status",
                            message=f"دا ينزّل نموذج {label} من GitHub... {pct}%",
                            progress=15,
                        )
    part.replace(dest)


def download_model_from_github(model_name: str, download_root: Optional[str],
                               emit_fn: Any = emit,
                               opener: Any = None, sleep_fn: Any = time.sleep) -> Optional[str]:
    """Fetch model zip(s) from our GitHub models release; return local dir.

    Returns None when GitHub hosting is unavailable (caller falls back to
    HuggingFace). Raises ModelDownloadError on checksum mismatch.
    """
    if opener is None:
        opener = _https_opener()
    if model_name not in GITHUB_MODELS or not download_root:
        emit_fn("status", message=f"تشخيص: تخطّي GitHub (نموذج={model_name}، مجلد={download_root})", progress=15)
        return None
    root = Path(download_root)
    model_dir = root / model_name
    if (model_dir / "model.bin").exists() and (model_dir / "config.json").exists():
        return str(model_dir)
    emit_fn("status", message=f"دا يجرّب تنزيل نموذج {model_name} من GitHub...", progress=15)
    parts = None
    last_exc = None
    for attempt in range(1, 4):
        try:
            with opener(f"{MODELS_BASE_URL}/models-manifest.json", timeout=60) as resp:
                manifest = json.loads(resp.read().decode("utf-8"))
            parts = manifest["models"][model_name]["parts"]
            break
        except Exception as exc:
            last_exc = exc
            emit_fn("status", message=f"تشخيص: قائمة نماذج GitHub محاولة {attempt}/3 فشلت: {type(exc).__name__}: {exc}", progress=15)
            if attempt < 3:
                sleep_fn(5 * attempt)
    if not parts:
        emit_fn("status", message=f"تشخيص: GitHub غير متاح ({type(last_exc).__name__}: {last_exc})، الرجوع لـHuggingFace", progress=15)
        return None
    root.mkdir(parents=True, exist_ok=True)
    zip_path = root / f"{model_name}.zip"
    try:
        if len(parts) == 1:
            _download_with_resume(
                f"{MODELS_BASE_URL}/{parts[0]['name']}", zip_path, model_name, emit_fn, opener
            )
            if _sha256_file(zip_path) != parts[0]["sha256"]:
                zip_path.unlink(missing_ok=True)
                raise ModelDownloadError(
                    f"ملف نموذج {model_name} وصل تالفاً (فحص السلامة فشل). جرّب مرة ثانية."
                )
        else:
            with open(zip_path, "wb") as out:
                for part_info in parts:
                    part_path = root / part_info["name"]
                    _download_with_resume(
                        f"{MODELS_BASE_URL}/{part_info['name']}", part_path,
                        model_name, emit_fn, opener,
                    )
                    if _sha256_file(part_path) != part_info["sha256"]:
                        part_path.unlink(missing_ok=True)
                        raise ModelDownloadError(
                            f"جزء من نموذج {model_name} وصل تالفاً (فحص السلامة فشل). جرّب مرة ثانية."
                        )
                    with open(part_path, "rb") as pf:
                        shutil.copyfileobj(pf, out, 1024 * 1024)
                    part_path.unlink(missing_ok=True)
        tmp_dir = root / f".{model_name}.extracting"
        shutil.rmtree(tmp_dir, ignore_errors=True)
        tmp_dir.mkdir(parents=True)
        with zipfile.ZipFile(zip_path) as zf:
            zf.extractall(tmp_dir)
        # Zip contains a top folder named after the model, or flat files.
        inner = tmp_dir / model_name
        src = inner if inner.is_dir() else tmp_dir
        shutil.rmtree(model_dir, ignore_errors=True)
        shutil.move(str(src), str(model_dir))
        shutil.rmtree(tmp_dir, ignore_errors=True)
        return str(model_dir)
    except ModelDownloadError:
        raise
    except Exception as exc:
        emit_fn("status", message=f"تشخيص: تنزيل GitHub فشل ({type(exc).__name__}: {exc})، الرجوع لـHuggingFace", progress=15)
        return None
    finally:
        zip_path.unlink(missing_ok=True)


def load_whisper_model(
    model_cls: Any,
    model_name: str,
    device: str,
    compute_type: str,
    download_root: Optional[str],
    emit_fn: Any = emit,
    sleep_fn: Any = time.sleep,
    jitter_fn: Any = lambda: random.uniform(0, 3),
    max_attempts: int = 5,
) -> Any:
    """Load model, preferring cache (no network), retrying transient HF errors."""
    kwargs: Dict[str, Any] = {
        "device": device,
        "compute_type": compute_type,
        "download_root": download_root,
    }
    if not os.path.isdir(model_name):
        # Already downloaded? Use it without touching the network at all.
        try:
            return model_cls(model_name, local_files_only=True, **kwargs)
        except TypeError:
            pass  # older faster-whisper without local_files_only
        except Exception:
            pass  # not cached yet (or incomplete): fall through to download
        # Preferred download route: our GitHub models release (no HF limits).
        github_dir = download_model_from_github(model_name, download_root, emit_fn)
        if github_dir:
            return model_cls(github_dir, **kwargs)

    last_exc: Optional[BaseException] = None
    for attempt in range(1, max_attempts + 1):
        try:
            return model_cls(model_name, **kwargs)
        except Exception as exc:
            last_exc = exc
            if not is_transient_download_error(exc) or attempt >= max_attempts:
                break
            wait = _retry_after_seconds(exc)
            if wait is None:
                wait = min(60.0, 5.0 * (2 ** (attempt - 1))) + jitter_fn()
            status = _http_status(exc)
            reason = f"الخادم مشغول ({status})" if status else "انقطع الاتصال"
            emit_fn(
                "status",
                message=(
                    f"الموديل {model_name} دا ينزّل، {reason}، "
                    f"إعادة محاولة {attempt + 1} من {max_attempts} "
                    f"بعد {int(round(wait))} ثانية..."
                ),
                progress=15,
            )
            sleep_fn(wait)
    assert last_exc is not None
    if is_transient_download_error(last_exc):
        raise ModelDownloadError(arabic_download_error(last_exc, model_name)) from last_exc
    raise last_exc


def decode_audio_to_float32(audio_path: str, ffmpeg: Optional[str] = None) -> Any:
    """Decode any audio file to a mono 16 kHz float32 numpy array via FFmpeg.

    Passing a file path to faster-whisper makes it decode with PyAV, whose
    bundled version rejects the ``metadata_errors`` kwarg faster-whisper
    passes to ``av.open`` (TypeError on Windows release builds). Decoding
    ourselves with the bundled FFmpeg and handing faster-whisper a numpy
    array avoids PyAV entirely.
    """
    import numpy as np  # bundled with faster-whisper

    if ffmpeg is None:
        ffmpeg = find_ffmpeg()
    if ffmpeg:
        proc = subprocess.run(
            [ffmpeg, "-v", "error", "-i", audio_path,
             "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        if proc.returncode != 0 or not proc.stdout:
            tail = proc.stderr.decode("utf-8", "replace").strip().splitlines()[-4:]
            raise RuntimeError(
                "تعذّر فك ترميز الصوت بـFFmpeg:\n" + "\n".join(tail)
            )
        return np.frombuffer(proc.stdout, dtype=np.float32).copy()

    # No FFmpeg: only our own extracted WAV can be read with the stdlib.
    if audio_path.lower().endswith(".wav"):
        import wave

        with wave.open(audio_path, "rb") as wf:
            channels, width, rate = wf.getnchannels(), wf.getsampwidth(), wf.getframerate()
            raw = wf.readframes(wf.getnframes())
        if width != 2:
            raise RuntimeError("صيغة الصوت غير مدعومة بدون FFmpeg داخل الإضافة.")
        audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
        if channels > 1:
            audio = audio.reshape(-1, channels).mean(axis=1)
        if rate != 16000 and audio.size:
            idx = np.linspace(0, audio.size - 1, int(audio.size * 16000 / rate))
            audio = np.interp(idx, np.arange(audio.size), audio).astype(np.float32)
        if not audio.size:
            raise RuntimeError("ملف الصوت فارغ.")
        return audio

    raise RuntimeError(
        "FFmpeg غير متاح داخل الإضافة لفك ترميز الصوت. "
        "أعد تثبيت الإضافة من ملف التثبيت الرسمي."
    )


def run_transcription(model: Any, audio_path: str, **transcribe_kwargs: Any) -> Any:
    """Transcribe via a decoded numpy array, never a path (PyAV bug)."""
    audio = decode_audio_to_float32(audio_path)
    return model.transcribe(audio, **transcribe_kwargs)


def resolve_device_and_compute(
    device: str, compute_type: str, cuda_ok: Optional[bool] = None
) -> tuple[str, str]:
    chosen_device = device
    if chosen_device == "auto":
        # GPU alone is not enough: without loadable cuBLAS/cuDNN the CUDA
        # path dies on a missing DLL, so auto stays on CPU int8.
        if cuda_ok is None:
            cuda_ok = cuda_usable()
        chosen_device = "cuda" if cuda_ok else "cpu"

    chosen_compute = compute_type
    if chosen_compute == "auto":
        chosen_compute = "float16" if chosen_device == "cuda" else "int8"

    return chosen_device, chosen_compute


def run_with_cpu_fallback(
    attempt_fn: Any,
    device: str,
    compute_type: str,
    emit_fn: Any = emit,
) -> tuple[Any, str, str]:
    """Run attempt_fn(device, compute); on any CUDA failure retry on CPU.

    Covers model load and transcription (segments are consumed inside
    attempt_fn, so a lazy-generator CUDA error is caught here too).
    The user sees an Arabic status line, never a raw DLL error.
    """
    try:
        return attempt_fn(device, compute_type), device, compute_type
    except Exception as exc:
        if device != "cuda" or not is_cuda_runtime_error(exc):
            raise
        emit_fn(
            "status",
            message=(
                "مكتبات كرت الشاشة (CUDA) غير متوفرة على هذا الجهاز، "
                "راح أكمّل على المعالج (CPU) تلقائياً بدون أي تثبيت إضافي..."
            ),
            progress=15,
        )
        return attempt_fn("cpu", "int8"), "cpu", "int8"


def main() -> int:
    parser = argparse.ArgumentParser(description="Auto Caption AR - Faster-Whisper backend")
    parser.add_argument("--check", action="store_true", help="Check Python, faster-whisper, CUDA, and FFmpeg")
    parser.add_argument("--input", type=str, help="Path to input audio/video file")
    parser.add_argument("--manifest", type=str, help="Path to JSON clip manifest exported from Premiere")
    parser.add_argument("--start", type=float, default=None, help="Trim start offset in seconds (single input)")
    parser.add_argument("--duration", type=float, default=None, help="Trim duration in seconds (single input)")
    parser.add_argument("--time-offset", type=float, default=0.0, help="Seconds added to every emitted timestamp")
    parser.add_argument("--model", type=str, default="small", help="Faster-Whisper model name or local path")
    parser.add_argument("--language", type=str, default="ar", help="Language code (ar, en, auto, ...)")
    parser.add_argument("--device", type=str, default="auto", choices=["auto", "cpu", "cuda"])
    parser.add_argument(
        "--compute-type",
        type=str,
        default="auto",
        choices=["auto", "int8", "float16", "float32", "int8_float16"],
    )
    parser.add_argument("--beam-size", type=int, default=5)
    parser.add_argument("--vad", action="store_true", help="Enable Silero VAD filter")
    parser.add_argument("--prompt", type=str, default="", help="Optional initial prompt for dialect/names")
    parser.add_argument("--no-word-timestamps", action="store_true", help="Disable word-level timestamps")
    parser.add_argument("--task", type=str, default="transcribe", choices=["transcribe", "translate"])
    args = parser.parse_args()

    if args.check:
        return run_environment_check()

    if not args.input and not args.manifest:
        emit("error", message="يرجى تحديد ملف صوتي (--input) أو ملف تخطيط تايملاين (--manifest).")
        return 1

    try:
        from faster_whisper import WhisperModel  # type: ignore
    except ImportError:
        emit(
            "error",
            message=(
                "مكتبة faster-whisper غير متاحة. "
                "أعد تثبيت الإضافة من ملف التثبيت الرسمي."
            ),
        )
        return 1

    temp_dir = tempfile.mkdtemp(prefix="auto_caption_ar_")
    try:
        temp_wav = os.path.join(temp_dir, "audio_16k.wav")
        time_offset = float(args.time_offset or 0.0)

        emit("status", message="جاري استخراج وتجهيز الصوت...", progress=5)

        if args.manifest:
            audio_path, manifest_offset = mix_manifest_clips_to_wav(args.manifest, temp_wav)
            if time_offset == 0.0:
                time_offset = manifest_offset
        else:
            if not os.path.exists(args.input):
                raise RuntimeError(f"ملف الوسائط غير موجود: {args.input}")
            audio_path = extract_single_clip_wav(args.input, temp_wav, args.start, args.duration)

        device, compute_type = resolve_device_and_compute(args.device, args.compute_type)
        download_root = None if os.path.isdir(args.model) else model_download_root()
        language = None if not args.language or args.language == "auto" else args.language
        initial_prompt = args.prompt.strip() or None
        word_timestamps = not args.no_word_timestamps

        def attempt(dev: str, comp: str) -> Dict[str, Any]:
            """Load + transcribe fully buffered, so a CUDA failure at any
            point can fall back to CPU without duplicate captions."""
            emit(
                "status",
                message=f"جاري تحميل نموذج {args.model} ({dev.upper()} / {comp})...",
                progress=15,
            )
            model = load_whisper_model(
                WhisperModel, args.model, dev, comp, download_root
            )
            emit("status", message="جاري تحويل الصوت إلى نص...", progress=22)
            segments_iter, info = run_transcription(
                model, audio_path,
                language=language,
                task=args.task,
                beam_size=max(1, args.beam_size),
                vad_filter=bool(args.vad),
                vad_parameters={"min_silence_duration_ms": 400} if args.vad else None,
                initial_prompt=initial_prompt,
                word_timestamps=word_timestamps,
                condition_on_previous_text=True,
            )
            duration = float(getattr(info, "duration", 0.0) or 0.0)
            collected: List[Dict[str, Any]] = []
            for idx, seg in enumerate(segments_iter, start=1):
                seg_start = round(float(seg.start) + time_offset, 3)
                seg_end = round(float(seg.end) + time_offset, 3)
                seg_text = (seg.text or "").strip()
                if not seg_text:
                    continue
                words_list: List[Dict[str, Any]] = []
                if word_timestamps and getattr(seg, "words", None):
                    for w in seg.words:
                        w_text = (getattr(w, "word", "") or "").strip()
                        if not w_text:
                            continue
                        words_list.append(
                            {
                                "word": w_text,
                                "start": round(float(w.start) + time_offset, 3),
                                "end": round(float(w.end) + time_offset, 3),
                            }
                        )
                collected.append(
                    {
                        "id": idx,
                        "start": seg_start,
                        "end": max(seg_start + 0.1, seg_end),
                        "text": seg_text,
                        "words": words_list,
                    }
                )
                if duration > 0:
                    pct = min(98, 22 + int(round((float(seg.end) / duration) * 76)))
                    emit("status", message="جاري تحويل الصوت إلى نص...", progress=pct)
            return {
                "segments": collected,
                "duration": duration,
                "language": getattr(info, "language", language or "auto"),
                "language_probability": float(
                    getattr(info, "language_probability", 0.0) or 0.0
                ),
            }

        result, device, compute_type = run_with_cpu_fallback(
            attempt, device, compute_type
        )
        collected_segments = result["segments"]
        duration = result["duration"]
        detected_lang = result["language"]

        emit(
            "meta",
            language=detected_lang,
            language_probability=round(result["language_probability"], 3),
            duration=round(duration, 3),
            device=device,
            compute_type=compute_type,
        )
        for seg_obj in collected_segments:
            pct = 98
            if duration > 0:
                pct = min(98, 22 + int(round(((seg_obj["end"] - time_offset) / duration) * 76)))
            emit("segment", segment=seg_obj, progress=pct)

        emit(
            "done",
            segments=collected_segments,
            language=detected_lang,
            duration=round(duration, 3),
            progress=100,
        )
        return 0
    except KeyboardInterrupt:
        emit("error", message="تم إلغاء العملية.")
        return 130
    except Exception as exc:
        if is_cuda_runtime_error(exc):
            emit(
                "error",
                message=(
                    "تعذّر استخدام كرت الشاشة (مكتبات CUDA غير متوفرة)، "
                    "وتعذّر الإكمال على المعالج أيضاً. جرّب اختيار CPU "
                    "من الإعدادات أو أعد المحاولة."
                ),
            )
        else:
            emit("error", message=str(exc))
        return 1
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
