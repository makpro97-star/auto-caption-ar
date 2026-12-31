"""Retry/backoff/error-mapping tests for backend model download (mocked)."""
import importlib.util
import pathlib
import unittest

SPEC = importlib.util.spec_from_file_location(
    "transcribe", pathlib.Path(__file__).parent.parent / "backend" / "transcribe.py"
)
T = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(T)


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
