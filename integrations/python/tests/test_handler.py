import json
import logging
import re
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tracernest_handler import TracerNestHandler, __version__  # noqa: E402


class _DummyResponse:
    def __enter__(self) -> "_DummyResponse":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        return None


class TestTracerNestHandler(unittest.TestCase):
    def test_emits_batches_and_flushes_on_close(self) -> None:
        received = []
        headers_seen = {}
        lock = threading.Lock()

        def fake_urlopen(req, timeout=3.0):  # noqa: ARG001
            data = json.loads(req.data.decode("utf-8"))
            with lock:
                headers_seen["x-tracernest-key"] = req.get_header("X-tracernest-key")
                headers_seen["url"] = req.full_url
                received.extend(data.get("logs", []))
            return _DummyResponse()

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            handler = TracerNestHandler(
                endpoint="http://127.0.0.1:4321/tracernest-logger/api/logs/ingest/",
                api_key="test-master-key-0123456789abcdef",
                service="orders-py",
                batch_size=2,
                flush_interval=0.1,
                timeout=1.0,
            )
            logger = logging.getLogger("tracernest.test")
            logger.setLevel(logging.INFO)
            logger.propagate = False
            logger.addHandler(handler)
            try:
                logger.info("order processed")
                logger.warning("retry scheduled")
            finally:
                logger.removeHandler(handler)
                handler.close()

        self.assertTrue(__version__)
        self.assertEqual(headers_seen.get("url"), "http://127.0.0.1:4321/tracernest-logger/api/logs/ingest")
        self.assertEqual(headers_seen.get("x-tracernest-key"), "test-master-key-0123456789abcdef")
        self.assertEqual(len(received), 2)
        self.assertEqual(received[0]["source"], "orders-py")
        self.assertEqual(received[0]["level"], "info")
        self.assertEqual(received[1]["level"], "warning")

    def test_version_matches_pyproject(self) -> None:
        pyproject_text = (Path(__file__).resolve().parents[1] / "pyproject.toml").read_text(encoding="utf-8")
        match = re.search(r'^version\s*=\s*"([^"]+)"', pyproject_text, flags=re.MULTILINE)
        self.assertIsNotNone(match, "pyproject.toml must declare version")
        self.assertEqual(__version__, match.group(1))

    def test_queue_saturation_drops_without_blocking(self) -> None:
        with patch("urllib.request.urlopen", side_effect=OSError("offline")):
            handler = TracerNestHandler(
                endpoint="http://127.0.0.1:4321/tracernest-logger/api/logs/ingest",
                api_key="test-master-key",
                max_queue_size=2,
                flush_interval=0.1,
            )
            try:
                for idx in range(10):
                    rec = logging.LogRecord("sat", logging.ERROR, __file__, 1, f"msg-{idx}", (), None)
                    handler.emit(rec)
            finally:
                handler.close()


if __name__ == "__main__":
    unittest.main()
