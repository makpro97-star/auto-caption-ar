"""Retry/backoff/error-mapping tests for backend model download (mocked)."""
import importlib.util
import pathlib
import unittest

SPEC = importlib.util.spec_from_file_location(
    "transcribe", pathlib.Path(__file__).parent.parent / "backend" / "transcribe.py"
)
T = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(T)
T.download_model_from_github = lambda *a, **k: None  # HF-path tests stay offline


class FakeResponse:
    def __init__(self, status, headers=None):
        self.status_code = status
        self.headers = headers or {}


class HfError(Exception):
    def __init__(self, status, headers=None):
        super().__init__(f"{status} Too Many Requests for url https://huggingface.co/api/models/x")
        self.response = FakeResponse(status, headers)


def loader(behavior):
    """behavior: list of exceptions to raise on online attempts, then success."""
    calls = {"local": 0, "online": 0}
    events, sleeps = [], []

    def model_cls(name, local_files_only=False, **kw):
        if local_files_only:
            calls["local"] += 1
            raise RuntimeError("not cached")
        calls["online"] += 1
        if behavior:
            raise behavior.pop(0)
        return "MODEL"

    result = None
    error = None
    try:
        result = T.load_whisper_model(
            model_cls, "medium", "cpu", "int8", "/cache",
            emit_fn=lambda ev, **p: events.append(p.get("message", "")),
            sleep_fn=sleeps.append,
            jitter_fn=lambda: 0,
        )
    except Exception as exc:  # noqa: BLE001 - test helper
        error = exc
    return result, error, calls, events, sleeps


class RetryTests(unittest.TestCase):
    def test_cached_model_uses_local_only_no_network(self):
        def model_cls(name, local_files_only=False, **kw):
            assert local_files_only
            return "CACHED"

        self.assertEqual(
            T.load_whisper_model(model_cls, "small", "cpu", "int8", "/c"), "CACHED"
        )

    def test_429_retries_with_backoff_then_succeeds(self):
        result, error, calls, events, sleeps = loader([HfError(429), HfError(429)])
        self.assertEqual(result, "MODEL")
        self.assertIsNone(error)
        self.assertEqual(calls["online"], 3)
        self.assertEqual(sleeps, [5.0, 10.0])
        self.assertTrue(any("إعادة محاولة" in e and "429" in e for e in events))

    def test_retry_after_header_respected(self):
        result, _, _, _, sleeps = loader([HfError(429, {"Retry-After": "17"})])
        self.assertEqual(result, "MODEL")
        self.assertEqual(sleeps, [17.0])

    def test_5xx_and_network_are_transient(self):
        self.assertTrue(T.is_transient_download_error(HfError(503)))
        self.assertTrue(T.is_transient_download_error(ConnectionError("connection reset")))
        self.assertFalse(T.is_transient_download_error(ValueError("bad model name")))

    def test_final_429_maps_to_arabic_error_with_diagnostics(self):
        result, error, calls, _, sleeps = loader([HfError(429)] * 10)
        self.assertIsNone(result)
        self.assertEqual(calls["online"], 5)
        self.assertEqual(sleeps, [5.0, 10.0, 20.0, 40.0])
        self.assertIsInstance(error, T.ModelDownloadError)
        msg = str(error)
        self.assertIn("خادم النماذج مشغول", msg)
        self.assertIn("انتظر كم دقيقة", msg)
        self.assertIn("small", msg)
        self.assertIn("تشخيص:", msg)
        self.assertIn("429", msg)

    def test_non_transient_error_not_retried(self):
        result, error, calls, _, sleeps = loader([ValueError("bad model name")])
        self.assertIsNone(result)
        self.assertEqual(calls["online"], 1)
        self.assertEqual(sleeps, [])
        self.assertIsInstance(error, ValueError)


if __name__ == "__main__":
    unittest.main()


# --- GitHub-hosted model download ---
import hashlib
import io
import json as _json
import pathlib as _pl
import tempfile
import zipfile as _zf

# Reload a pristine module (the one above has github stubbed out)
_spec2 = importlib.util.spec_from_file_location(
    "transcribe2", _pl.Path(__file__).parent.parent / "backend" / "transcribe.py"
)
T2 = importlib.util.module_from_spec(_spec2)
_spec2.loader.exec_module(T2)


def _model_zip(model="tiny"):
    buf = io.BytesIO()
    with _zf.ZipFile(buf, "w", _zf.ZIP_STORED) as z:
        z.writestr(f"{model}/model.bin", b"BIN" * 100)
        z.writestr(f"{model}/config.json", "{}")
        z.writestr(f"{model}/tokenizer.json", "{}")
    return buf.getvalue()


class FakeResp(io.BytesIO):
    def __init__(self, data, status=200):
        super().__init__(data)
        self.status = status
        self.headers = {"Content-Length": str(len(data))}


def fake_opener(files, ranges=None):
    def opener(req, timeout=None):
        url = req.full_url if hasattr(req, "full_url") else req
        name = url.rsplit("/", 1)[-1]
        data = files[name]
        rng = req.headers.get("Range") if hasattr(req, "headers") else None
        if rng and ranges is not None:
            ranges.append(rng)
            start = int(rng.split("=")[1].rstrip("-"))
            return FakeResp(data[start:], status=206)
        return FakeResp(data)
    return opener


class GithubDownloadTests(unittest.TestCase):
    def _setup(self, parts_data, model="tiny"):
        manifest = {"models": {model: {"parts": [
            {"name": n, "size": len(d), "sha256": hashlib.sha256(d).hexdigest()}
            for n, d in parts_data
        ]}}}
        files = {"models-manifest.json": _json.dumps(manifest).encode()}
        files.update(dict(parts_data))
        return files

    def test_download_extract_and_cache(self):
        z = _model_zip()
        files = self._setup([("tiny.zip", z)])
        with tempfile.TemporaryDirectory() as td:
            out = T2.download_model_from_github("tiny", td, lambda *a, **k: None, fake_opener(files))
            self.assertEqual(_pl.Path(out, "model.bin").read_bytes(), b"BIN" * 100)
            # second call: cached, opener must not be needed
            out2 = T2.download_model_from_github(
                "tiny", td, lambda *a, **k: None,
                lambda *a, **k: (_ for _ in ()).throw(AssertionError("network!")),
            )
            self.assertEqual(out, out2)

    def test_resume_partial(self):
        z = _model_zip()
        files = self._setup([("tiny.zip", z)])
        ranges = []
        with tempfile.TemporaryDirectory() as td:
            _pl.Path(td, "tiny.zip.part").write_bytes(z[:50])
            out = T2.download_model_from_github(
                "tiny", td, lambda *a, **k: None, fake_opener(files, ranges))
            self.assertEqual(ranges, ["bytes=50-"])
            self.assertTrue(_pl.Path(out, "model.bin").exists())

    def test_checksum_mismatch_raises_arabic(self):
        z = bytearray(_model_zip()); z[10] ^= 1
        files = self._setup([("tiny.zip", _model_zip())])
        files["tiny.zip"] = bytes(z)
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(T2.ModelDownloadError):
                T2.download_model_from_github("tiny", td, lambda *a, **k: None, fake_opener(files))

    def test_split_parts_large(self):
        z = _model_zip("large-v3")
        half = len(z) // 2
        files = self._setup(
            [("large-v3.zip.001", z[:half]), ("large-v3.zip.002", z[half:])],
            model="large-v3",
        )
        with tempfile.TemporaryDirectory() as td:
            out = T2.download_model_from_github(
                "large-v3", td, lambda *a, **k: None, fake_opener(files))
            self.assertTrue(_pl.Path(out, "model.bin").exists())

    def test_manifest_unavailable_returns_none_for_hf_fallback(self):
        def opener(req, timeout=None):
            raise OSError("404")
        with tempfile.TemporaryDirectory() as td:
            self.assertIsNone(
                T2.download_model_from_github("small", td, lambda *a, **k: None, opener))


# --- Audio decode: FFmpeg -> float32 array, never PyAV (metadata_errors) ---
import math as _math
import struct as _struct
import wave as _wave


def _write_wav(path, seconds=1.0, rate=16000):
    with _wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(b"".join(
            _struct.pack("<h", int(12000 * _math.sin(2 * _math.pi * 440 * i / rate)))
            for i in range(int(seconds * rate))
        ))


class DecodeTests(unittest.TestCase):
    def test_decode_wav_to_float32_mono_16k(self):
        import numpy as np
        with tempfile.TemporaryDirectory() as td:
            wav = _pl.Path(td) / "a.wav"
            _write_wav(wav, 1.0)
            audio = T2.decode_audio_to_float32(str(wav))
            self.assertEqual(audio.dtype, np.float32)
            self.assertAlmostEqual(audio.size, 16000, delta=800)
            self.assertLessEqual(float(abs(audio).max()), 1.0)
            self.assertGreater(float(abs(audio).max()), 0.1)

    def test_decode_without_ffmpeg_uses_wav_fallback(self):
        with tempfile.TemporaryDirectory() as td:
            wav = _pl.Path(td) / "a.wav"
            _write_wav(wav, 0.5)
            audio = T2.decode_audio_to_float32(str(wav), ffmpeg="")
            self.assertAlmostEqual(audio.size, 8000, delta=400)

    def test_transcription_never_passes_path_metadata_errors_regression(self):
        # Simulate faster-whisper/PyAV: path input explodes, array works.
        class FakeModel:
            def transcribe(self, audio, **kw):
                if isinstance(audio, str):
                    raise TypeError(
                        "open() got an unexpected keyword argument 'metadata_errors'"
                    )
                assert kw["language"] == "ar" and kw["vad_filter"] is True
                return iter([]), type("I", (), {"duration": audio.size / 16000})()

        with tempfile.TemporaryDirectory() as td:
            wav = _pl.Path(td) / "a.wav"
            _write_wav(wav, 0.5)
            segments, info = T2.run_transcription(
                FakeModel(), str(wav), language="ar", vad_filter=True)
            self.assertEqual(list(segments), [])
            self.assertAlmostEqual(info.duration, 0.5, delta=0.1)


class CudaFallbackTests(unittest.TestCase):
    def test_auto_without_cuda_libs_uses_cpu_int8(self):
        self.assertEqual(
            T.resolve_device_and_compute("auto", "auto", cuda_ok=False),
            ("cpu", "int8"),
        )

    def test_auto_with_usable_cuda_uses_gpu(self):
        self.assertEqual(
            T.resolve_device_and_compute("auto", "auto", cuda_ok=True),
            ("cuda", "float16"),
        )

    def test_cuda_libs_missing_when_loader_fails(self):
        def loader(name):
            raise OSError(f"{name} not found")

        self.assertFalse(T.cuda_libs_loadable(loader=loader))

    def test_cublas_missing_error_falls_back_to_cpu(self):
        calls, events = [], []

        def attempt(device, compute):
            calls.append((device, compute))
            if device == "cuda":
                raise RuntimeError(
                    "Library cublas64_12.dll is not found or cannot be loaded"
                )
            return "SEGMENTS"

        result, device, compute = T.run_with_cpu_fallback(
            attempt, "cuda", "float16",
            emit_fn=lambda ev, **p: events.append(p.get("message", "")),
        )
        self.assertEqual((result, device, compute), ("SEGMENTS", "cpu", "int8"))
        self.assertEqual(calls, [("cuda", "float16"), ("cpu", "int8")])
        self.assertTrue(any("المعالج" in m for m in events))

    def test_non_cuda_error_does_not_fall_back(self):
        def attempt(device, compute):
            raise ValueError("bad audio")

        with self.assertRaises(ValueError):
            T.run_with_cpu_fallback(attempt, "cuda", "float16",
                                    emit_fn=lambda *a, **k: None)
