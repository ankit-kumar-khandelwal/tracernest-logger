import asyncio
import io
import json
import logging
import re
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from build_dist import build_distributions, verify_distributions  # noqa: E402
from tracernest_handler import TracerNestHandler, __version__  # noqa: E402
from tracernest_server import DEFAULT_BUFFER_CAPACITY, TracerNestApp  # noqa: E402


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

    def test_zero_dependency_wheel_and_sdist_build(self) -> None:
        py_dir = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as tmp_dir:
            whl, sdist = build_distributions(py_dir, Path(tmp_dir))
            self.assertTrue(whl.exists())
            self.assertTrue(sdist.exists())
            verified_ver = verify_distributions(Path(tmp_dir))
            self.assertEqual(verified_ver, __version__)

    def test_zero_port_wsgi_dashboard_middleware_and_rbac(self) -> None:
        tracer = TracerNestApp(base_path="/tracernest")
        self.assertEqual(tracer.buffer_size, DEFAULT_BUFFER_CAPACITY)
        self.assertEqual(DEFAULT_BUFFER_CAPACITY, 5000)

        def host_wsgi_app(environ, start_response):
            path = environ.get("PATH_INFO", "/")
            start_response("200 OK", [("Content-Type", "application/json")])
            return [json.dumps({"path": path}).encode("utf-8")]

        wrapped = tracer.wsgi_middleware(host_wsgi_app)

        # Direct in-process zero-port logging handler
        in_proc_handler = TracerNestHandler(service="orders-py", batch_size=1, flush_interval=0.05, server=tracer)
        py_logger = logging.getLogger("tracernest.zeroport")
        py_logger.setLevel(logging.INFO)
        py_logger.propagate = False
        py_logger.addHandler(in_proc_handler)
        try:
            py_logger.info("in-process log message")
        finally:
            py_logger.removeHandler(in_proc_handler)
            in_proc_handler.close()

        def call_wsgi(method: str, path: str, body: bytes = b"", headers: dict | None = None):
            status_box = []
            headers_box = []
            env = {
                "REQUEST_METHOD": method,
                "PATH_INFO": path,
                "QUERY_STRING": "",
                "REMOTE_ADDR": "127.0.0.1",
                "wsgi.url_scheme": "http",
                "CONTENT_LENGTH": str(len(body)),
                "wsgi.input": io.BytesIO(body),
            }
            for k, v in (headers or {}).items():
                env["HTTP_" + k.upper().replace("-", "_")] = v

            def sr(status, resp_headers, exc_info=None):
                status_box.append(int(status.split(" ", 1)[0]))
                headers_box.extend(resp_headers)

            resp_bytes = b"".join(wrapped(env, sr))
            return status_box[0], dict(headers_box), resp_bytes

        # 1. Host route intercepted & Authorization redacted; /up excluded
        s1, _, _ = call_wsgi("GET", "/api/orders", headers={"Authorization": "Bearer secret-jwt"})
        self.assertEqual(s1, 200)
        s_up, _, _ = call_wsgi("GET", "/up")
        self.assertEqual(s_up, 200)

        # 2. Dashboard served on exact same host app port under /tracernest
        s_dash, hdrs_dash, body_dash = call_wsgi("GET", "/tracernest")
        self.assertEqual(s_dash, 200)
        self.assertIn("text/html", hdrs_dash.get("Content-Type", ""))
        self.assertIn('window.__TRACERNEST_BASE_PATH__ = "/tracernest"', body_dash.decode("utf-8"))

        # 3. Admin setup + cookie + logs + metrics + runtime metrics + logout revocation
        s_setup, hdrs_setup, body_setup = call_wsgi(
            "POST",
            "/tracernest/api/auth/setup",
            body=json.dumps({"username": "admin", "password": "strongpassword123"}).encode("utf-8"),
        )
        self.assertEqual(s_setup, 201)
        self.assertIn("HttpOnly", hdrs_setup.get("Set-Cookie", ""))
        token = json.loads(body_setup.decode("utf-8"))["token"]

        s_logs, _, body_logs = call_wsgi("GET", "/tracernest/api/logs", headers={"Authorization": f"Bearer {token}"})
        self.assertEqual(s_logs, 200)
        logs_text = body_logs.decode("utf-8")
        self.assertIn("/api/orders", logs_text)
        self.assertIn("in-process log message", logs_text)
        self.assertNotIn("/up", logs_text)
        self.assertNotIn("secret-jwt", logs_text)

        for ep in ("/tracernest/api/metrics", "/tracernest/api/runtime/metrics", "/tracernest/api/health"):
            code, _, _ = call_wsgi("GET", ep, headers={"Authorization": f"Bearer {token}"})
            self.assertEqual(code, 200)

        s_out, _, _ = call_wsgi("POST", "/tracernest/api/auth/logout", headers={"Authorization": f"Bearer {token}"})
        self.assertEqual(s_out, 200)
        s_revoked, _, _ = call_wsgi("GET", "/tracernest/api/auth/me", headers={"Authorization": f"Bearer {token}"})
        self.assertEqual(s_revoked, 401)

    def test_zero_port_asgi_middleware(self) -> None:
        tracer = TracerNestApp(base_path="/tracernest")

        async def host_asgi_app(scope, receive, send):
            await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"text/plain")]})
            await send({"type": "http.response.body", "body": b"pong"})

        wrapped = tracer.asgi_middleware(host_asgi_app)

        async def run_scenario():
            async def invoke(path: str):
                sent = []

                async def recv():
                    return {"type": "http.request", "body": b"", "more_body": False}

                async def send(msg):
                    sent.append(msg)

                await wrapped({"type": "http", "method": "GET", "path": path, "headers": [], "query_string": b""}, recv, send)
                return sent

            app_res = await invoke("/ping")
            dash_res = await invoke("/tracernest")
            return app_res, dash_res

        app_res, dash_res = asyncio.run(run_scenario())
        self.assertEqual(app_res[0]["status"], 200)
        self.assertEqual(dash_res[0]["status"], 200)
        self.assertIn(b"__TRACERNEST_BASE_PATH__", dash_res[1]["body"])
        self.assertTrue(any(entry.get("message", "").startswith("HTTP GET /ping -> 200") for entry in tracer._logs))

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
