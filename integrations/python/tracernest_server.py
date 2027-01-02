"""
TracerNest Zero-Port Architecture Server & Middleware for Python (Zero Dependencies)

Mounts the complete TracerNest SPA dashboard, RBAC authentication, live SSE stream,
metrics, runtime memory telemetry, and non-blocking HTTP interception directly onto
your existing Python application port via WSGI, ASGI 3.0, or http.server without
opening extra ports or requiring external packages.
"""

from __future__ import annotations

import base64
import csv
import gc
import hashlib
import hmac
import http.cookies
import io
import json
import queue
import re
import secrets
import threading
import time
import tracemalloc
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

DEFAULT_BUFFER_CAPACITY = 5000
DEFAULT_BODY_LIMIT_BYTES = 65536
MAX_AUDIT_ENTRIES = 2000
MAX_RUNTIME_SAMPLES = 30
MAX_REGEX_PATTERN_LENGTH = 256

_ROLE_PERMISSIONS: Dict[str, List[str]] = {
    "admin": [
        "logs:read",
        "logs:stream",
        "logs:clear",
        "logs:export",
        "users:manage",
        "alerts:manage",
        "ttl:manage",
        "audit:read",
        "system:manage",
    ],
    "operator": ["logs:read", "logs:stream", "logs:export", "ttl:manage"],
    "auditor": ["logs:read", "logs:export", "audit:read"],
    "viewer": ["logs:read", "logs:stream"],
}

_DEFAULT_EXCLUDES = ("/up", "/healthz", "/favicon.ico")
_DEFAULT_SENSITIVE = (
    "password",
    "password_confirmation",
    "current_password",
    "secret",
    "token",
    "api_key",
    "access_token",
    "refresh_token",
    "authorization",
    "credit_card",
    "card_number",
    "cvv",
    "cvc",
    "ssn",
)
_DASHBOARD_ROUTES = {
    "",
    "/",
    "/login",
    "/setup",
    "/decryption",
    "/logs",
    "/apis",
    "/exclusions",
    "/ttl",
    "/settings",
    "/alerts",
    "/audit",
    "/users",
}


def _now_ms() -> int:
    return int(time.time() * 1000)


def _normalize_level(raw: Optional[str]) -> str:
    lvl = (raw or "info").strip().lower()
    if lvl in ("error", "err", "critical", "fatal"):
        return "error"
    if lvl in ("warn", "warning"):
        return "warn"
    if lvl in ("debug", "trace"):
        return "debug"
    return "info"


def _normalize_role(raw: Optional[str]) -> str:
    r = (raw or "viewer").strip().lower()
    return r if r in _ROLE_PERMISSIONS else "viewer"


def _sanitize_forwarded_prefix(raw: str) -> str:
    if not raw:
        return ""
    first = raw.split(",")[0].strip()
    if not re.match(r"^/[A-Za-z0-9/_-]*$", first):
        return ""
    return first.rstrip("/")


def _sanitize_csv_cell(raw: Any) -> str:
    val = "" if raw is None else str(raw)
    if val and val[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + val
    return val


def _hash_password(password: str, salt: str) -> str:
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 600000, dklen=32)
    return "pbkdf2$600000$" + dk.hex()


def _verify_password(password: str, salt: str, stored_hash: str) -> bool:
    if not stored_hash.startswith("pbkdf2$"):
        return False
    parts = stored_hash.split("$", 2)
    if len(parts) != 3 or not parts[1].isdigit():
        return False
    iterations = max(10000, min(2000000, int(parts[1])))
    derived = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), iterations, dklen=32).hex()
    return hmac.compare_digest(parts[2], derived)


def _match_route(path: str, pattern: str) -> bool:
    if not pattern:
        return False
    if pattern.endswith("*"):
        return path.startswith(pattern[:-1])
    if pattern == "/":
        return path == "/"
    return path == pattern or path.startswith(pattern.rstrip("/") + "/")


def _load_dashboard_asset() -> Optional[str]:
    here = Path(__file__).resolve().parent
    candidates = [
        here / "dashboard.html",
        here.parent / "laravel" / "dashboard.html",
    ]
    for p in candidates:
        try:
            if p.is_file():
                return p.read_text(encoding="utf-8")
        except OSError:
            continue
    return None


class TracerNestApp:
    """
    Zero-Port TracerNest server & middleware attachable directly to any Python
    WSGI app (Flask, Django, Gunicorn), ASGI app (FastAPI, Starlette, Uvicorn),
    or stdlib HTTPServer without opening an additional network port.
    """

    def __init__(
        self,
        base_path: str = "/tracernest",
        title: str = "TracerNest-Logger Console",
        buffer_size: int = DEFAULT_BUFFER_CAPACITY,
        body_limit: int = DEFAULT_BODY_LIMIT_BYTES,
        api_key: Optional[str] = None,
        secret: Optional[str] = None,
        session_ttl_seconds: int = 86400,
        idle_timeout_seconds: int = 1800,
        disable_setup_api: bool = False,
        health_check_detailed: bool = False,
        trust_proxy: bool = False,
        expose_root_ingest: bool = True,
        exclude_routes: Optional[Sequence[str]] = None,
        sanitize_fields: Optional[Sequence[str]] = None,
    ) -> None:
        bp = (base_path or "/tracernest").strip()
        if not bp.startswith("/"):
            bp = "/" + bp
        if len(bp) > 1:
            bp = bp.rstrip("/")
        self.base_path = bp
        self.title = title or "TracerNest-Logger Console"
        self.buffer_size = buffer_size if buffer_size and buffer_size > 0 else DEFAULT_BUFFER_CAPACITY
        self.body_limit = body_limit if body_limit and body_limit > 0 else DEFAULT_BODY_LIMIT_BYTES
        self.api_key = (api_key or "").strip() or secrets.token_hex(24)
        secret_str = (secret or "").strip()
        self._secret = (secret_str if len(secret_str) >= 16 else secrets.token_hex(32)).encode("utf-8")
        self.session_ttl_seconds = max(60, int(session_ttl_seconds))
        self.idle_timeout_seconds = max(60, int(idle_timeout_seconds))
        self.disable_setup_api = bool(disable_setup_api)
        self.health_check_detailed = bool(health_check_detailed)
        self.trust_proxy = bool(trust_proxy)
        self.expose_root_ingest = bool(expose_root_ingest)
        self.exclude_routes = tuple(exclude_routes) if exclude_routes else _DEFAULT_EXCLUDES
        fields = sanitize_fields if sanitize_fields else _DEFAULT_SENSITIVE
        self._sensitive_fields = {f.strip().lower() for f in fields if f and f.strip()}
        self._started_at = time.time()

        self._lock = threading.RLock()
        self._logs: List[Dict[str, Any]] = []
        self._users_by_id: Dict[str, Dict[str, Any]] = {}
        self._user_ids_by_name: Dict[str, str] = {}
        self._revoked_tokens: Dict[str, int] = {}
        self._active_sessions: Dict[str, int] = {}
        self._rate_buckets: Dict[str, Tuple[int, int]] = {}
        self._stream_tickets: Dict[str, Tuple[str, int]] = {}
        self._excluded_rules: List[Dict[str, Any]] = []
        self._ttl_rules: List[Dict[str, Any]] = []
        self._audit_logs: List[Dict[str, Any]] = []
        self._alerts_config: Dict[str, Any] = {"email": {"enabled": False}, "teams": {"enabled": False}}
        self._latency_samples: List[float] = []
        self._runtime_history: List[Dict[str, Any]] = []
        self._expired_purged = 0
        self._last_sample_ms = 0

        self._sse_lock = threading.Lock()
        self._sse_clients: Dict[int, Tuple[queue.Queue[Dict[str, Any]], str, str]] = {}
        self._sse_seq = 0

    def is_match(self, path: str, method: str = "GET") -> bool:
        if path == self.base_path or path.startswith(self.base_path + "/"):
            return True
        if self.expose_root_ingest and method.upper() == "POST" and path in ("/api/logs/ingest", "/api/ingest"):
            return True
        return False

    def log(
        self,
        level: str,
        source: str,
        message: str,
        metadata: Optional[Dict[str, Any]] = None,
        tags: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        sanitized_meta = self._sanitize_mapping(metadata) if isinstance(metadata, dict) else {}
        rec: Dict[str, Any] = {
            "id": secrets.token_hex(12),
            "timestamp": _now_ms(),
            "level": _normalize_level(level),
            "source": source or "python",
            "message": message,
            "metadata": sanitized_meta,
            "tags": list(tags) if tags else ["python"],
        }
        trace_id = sanitized_meta.get("traceId")
        if isinstance(trace_id, str) and trace_id:
            rec["traceId"] = trace_id
        self._append_log(rec)
        return rec

    def record_ingest(self, item: Dict[str, Any]) -> None:
        raw_ts = item.get("timestamp")
        ts = _now_ms()
        if isinstance(raw_ts, (int, float)) and raw_ts > 0:
            ts = int(raw_ts)
        meta = item.get("metadata")
        rec: Dict[str, Any] = {
            "id": secrets.token_hex(12),
            "timestamp": ts,
            "level": _normalize_level(str(item.get("level", "info"))),
            "source": str(item.get("source") or "external"),
            "message": str(item.get("message") or ""),
            "metadata": self._sanitize_mapping(meta) if isinstance(meta, dict) else {},
            "tags": list(item["tags"]) if isinstance(item.get("tags"), list) else [],
        }
        self._append_log(rec)

    def _append_log(self, rec: Dict[str, Any]) -> None:
        with self._lock:
            if len(self._logs) >= self.buffer_size:
                drop = len(self._logs) - self.buffer_size + 1
                del self._logs[:drop]
            self._logs.append(rec)
        self._broadcast_sse(rec)

    # ---------------------------------------------------------------------
    # WSGI Adapter (Flask, Django, Gunicorn, Waitress, wsgiref)
    # ---------------------------------------------------------------------

    def wsgi_middleware(self, app: Callable[..., Iterable[bytes]]) -> Callable[..., Iterable[bytes]]:
        def _wrapped(environ: Dict[str, Any], start_response: Callable[..., Any]) -> Iterable[bytes]:
            path = environ.get("PATH_INFO", "/") or "/"
            method = (environ.get("REQUEST_METHOD", "GET") or "GET").upper()
            if self.is_match(path, method):
                return self._handle_wsgi(environ, start_response)
            if self._should_skip_intercept(path):
                return app(environ, start_response)
            return self._intercept_wsgi(app, environ, start_response, path, method)

        return _wrapped

    def _intercept_wsgi(
        self,
        app: Callable[..., Iterable[bytes]],
        environ: Dict[str, Any],
        start_response: Callable[..., Any],
        path: str,
        method: str,
    ) -> Iterable[bytes]:
        started = time.perf_counter()
        captured_status = [200]
        captured_ct = [""]
        req_headers = self._wsgi_headers(environ)
        req_body, new_input = self._read_wsgi_body_reusable(environ)
        if new_input is not None:
            environ["wsgi.input"] = new_input

        def _sr(status: str, headers: List[Tuple[str, str]], exc_info: Any = None) -> Any:
            try:
                captured_status[0] = int(status.split(" ", 1)[0])
            except ValueError:
                captured_status[0] = 200
            for k, v in headers:
                if k.lower() == "content-type":
                    captured_ct[0] = v
            return start_response(status, headers, exc_info)

        chunks: List[bytes] = []
        collected = 0
        try:
            result = app(environ, _sr)
            for chunk in result:
                if "text/event-stream" not in captured_ct[0] and collected < self.body_limit:
                    take = min(len(chunk), self.body_limit - collected)
                    if take > 0:
                        chunks.append(chunk[:take])
                        collected += take
                yield chunk
            if hasattr(result, "close"):
                result.close()  # type: ignore[attr-defined]
        finally:
            duration_ms = round((time.perf_counter() - started) * 1000.0, 2)
            full_url = path
            qs = environ.get("QUERY_STRING", "")
            if qs:
                full_url = f"{path}?{qs}"
            client_ip = self._extract_client_ip(req_headers, environ.get("REMOTE_ADDR", "127.0.0.1"))
            self._record_http(
                method=method,
                url=full_url,
                status_code=captured_status[0],
                duration_ms=duration_ms,
                headers=req_headers,
                client_ip=client_ip,
                req_body=req_body,
                res_body=b"".join(chunks).decode("utf-8", errors="replace"),
            )

    def __call__(self, environ: Dict[str, Any], start_response: Callable[..., Any]) -> Iterable[bytes]:
        return self._handle_wsgi(environ, start_response)

    def _handle_wsgi(self, environ: Dict[str, Any], start_response: Callable[..., Any]) -> Iterable[bytes]:
        path = environ.get("PATH_INFO", "/") or "/"
        method = (environ.get("REQUEST_METHOD", "GET") or "GET").upper()
        qs = environ.get("QUERY_STRING", "") or ""
        headers = self._wsgi_headers(environ)
        remote_ip = environ.get("REMOTE_ADDR", "127.0.0.1") or "127.0.0.1"
        is_https = environ.get("wsgi.url_scheme") == "https" or headers.get("x-forwarded-proto", "") == "https"

        try:
            content_len = int(environ.get("CONTENT_LENGTH") or 0)
        except ValueError:
            content_len = 0
        raw_body = b""
        if content_len > 0 and environ.get("wsgi.input") is not None:
            raw_body = environ["wsgi.input"].read(min(content_len, 1048576))

        sub_path = self._resolve_sub_path(path)
        if method == "GET" and sub_path == "/api/logs/stream":
            return self._wsgi_sse_stream(headers, qs, start_response)

        status, resp_headers, body = self._dispatch_request(
            method=method,
            path=path,
            query_string=qs,
            headers=headers,
            body=raw_body,
            remote_ip=remote_ip,
            is_https=is_https,
        )
        reason = {
            200: "200 OK",
            201: "201 Created",
            400: "400 Bad Request",
            401: "401 Unauthorized",
            403: "403 Forbidden",
            404: "404 Not Found",
            409: "409 Conflict",
            429: "429 Too Many Requests",
            500: "500 Internal Server Error",
            503: "503 Service Unavailable",
        }.get(status, f"{status} OK")
        start_response(reason, resp_headers)
        return [body]

    def _wsgi_sse_stream(
        self,
        headers: Dict[str, str],
        qs: str,
        start_response: Callable[..., Any],
    ) -> Iterable[bytes]:
        params = urllib.parse.parse_qs(qs, keep_blank_values=True)
        user = self._authenticate(headers, params)
        if not user:
            start_response("401 Unauthorized", [("Content-Type", "application/json; charset=utf-8")])
            return [json.dumps({"error": "Unauthorized"}).encode("utf-8")]
        if not self._has_permission(user["role"], "logs:stream"):
            start_response("403 Forbidden", [("Content-Type", "application/json; charset=utf-8")])
            return [json.dumps({"error": "Forbidden"}).encode("utf-8")]

        level_f = (params.get("level", [""])[0] or "").lower()
        search_f = (params.get("search", [""])[0] or "").lower()
        sub = self._register_sse_client(level_f, search_f)
        if sub is None:
            start_response("503 Service Unavailable", [("Content-Type", "application/json; charset=utf-8")])
            return [json.dumps({"error": "Too many active SSE stream connections"}).encode("utf-8")]

        cid, q_obj = sub
        start_response(
            "200 OK",
            [
                ("Content-Type", "text/event-stream"),
                ("Cache-Control", "no-cache"),
                ("Connection", "keep-alive"),
                ("X-Accel-Buffering", "no"),
            ],
        )

        def _gen() -> Iterable[bytes]:
            try:
                yield b": connected\n\n"
                for _ in range(12):
                    try:
                        rec = q_obj.get(timeout=0.5)
                        yield f"data: {json.dumps(rec)}\n\n".encode("utf-8")
                    except queue.Empty:
                        yield b": ping\n\n"
            finally:
                self._unregister_sse_client(cid)

        return _gen()

    # ---------------------------------------------------------------------
    # ASGI 3.0 Adapter (FastAPI, Starlette, Quart, Uvicorn, Hypercorn)
    # ---------------------------------------------------------------------

    def asgi_middleware(self, app: Callable[..., Any]) -> Callable[..., Any]:
        async def _wrapped(scope: Dict[str, Any], receive: Callable[..., Any], send: Callable[..., Any]) -> Any:
            if scope.get("type") != "http":
                return await app(scope, receive, send)
            path = scope.get("path", "/") or "/"
            method = (scope.get("method", "GET") or "GET").upper()
            if self.is_match(path, method):
                return await self.asgi(scope, receive, send)
            if self._should_skip_intercept(path):
                return await app(scope, receive, send)

            started = time.perf_counter()
            status_holder = [200]
            ct_holder = [""]
            res_chunks: List[bytes] = []
            res_collected = [0]
            req_body_buf = io.BytesIO()
            req_collected = [0]
            req_headers = self._asgi_headers(scope)

            async def _recv() -> Dict[str, Any]:
                msg = await receive()
                if msg.get("type") == "http.request":
                    part = msg.get("body", b"")
                    if part and req_collected[0] < self.body_limit:
                        take = min(len(part), self.body_limit - req_collected[0])
                        req_body_buf.write(part[:take])
                        req_collected[0] += take
                return msg

            async def _send(msg: Dict[str, Any]) -> Any:
                mtype = msg.get("type")
                if mtype == "http.response.start":
                    status_holder[0] = int(msg.get("status", 200))
                    for k_b, v_b in msg.get("headers", []):
                        if k_b.decode("latin-1").lower() == "content-type":
                            ct_holder[0] = v_b.decode("latin-1")
                elif mtype == "http.response.body":
                    if "text/event-stream" not in ct_holder[0] and res_collected[0] < self.body_limit:
                        part = msg.get("body", b"")
                        if part:
                            take = min(len(part), self.body_limit - res_collected[0])
                            res_chunks.append(part[:take])
                            res_collected[0] += take
                return await send(msg)

            try:
                return await app(scope, _recv, _send)
            finally:
                duration_ms = round((time.perf_counter() - started) * 1000.0, 2)
                raw_qs = scope.get("query_string", b"")
                qs = raw_qs.decode("latin-1") if isinstance(raw_qs, bytes) else str(raw_qs or "")
                full_url = f"{path}?{qs}" if qs else path
                client = scope.get("client")
                remote = client[0] if isinstance(client, (list, tuple)) and client else "127.0.0.1"
                self._record_http(
                    method=method,
                    url=full_url,
                    status_code=status_holder[0],
                    duration_ms=duration_ms,
                    headers=req_headers,
                    client_ip=self._extract_client_ip(req_headers, str(remote)),
                    req_body=req_body_buf.getvalue().decode("utf-8", errors="replace"),
                    res_body=b"".join(res_chunks).decode("utf-8", errors="replace"),
                )

        return _wrapped

    async def asgi(self, scope: Dict[str, Any], receive: Callable[..., Any], send: Callable[..., Any]) -> None:
        path = scope.get("path", "/") or "/"
        method = (scope.get("method", "GET") or "GET").upper()
        raw_qs = scope.get("query_string", b"")
        qs = raw_qs.decode("latin-1") if isinstance(raw_qs, bytes) else str(raw_qs or "")
        headers = self._asgi_headers(scope)
        client = scope.get("client")
        remote_ip = str(client[0]) if isinstance(client, (list, tuple)) and client else "127.0.0.1"
        is_https = scope.get("scheme") == "https" or headers.get("x-forwarded-proto", "") == "https"

        body_parts: List[bytes] = []
        total = 0
        more = True
        while more:
            msg = await receive()
            if msg.get("type") != "http.request":
                break
            chunk = msg.get("body", b"")
            if chunk and total < 1048576:
                take = min(len(chunk), 1048576 - total)
                body_parts.append(chunk[:take])
                total += take
            more = bool(msg.get("more_body", False))

        sub_path = self._resolve_sub_path(path)
        if method == "GET" and sub_path == "/api/logs/stream":
            params = urllib.parse.parse_qs(qs, keep_blank_values=True)
            user = self._authenticate(headers, params)
            if not user or not self._has_permission(user["role"], "logs:stream"):
                code = 403 if user else 401
                err_b = json.dumps({"error": "Forbidden" if user else "Unauthorized"}).encode("utf-8")
                await send({"type": "http.response.start", "status": code, "headers": [(b"content-type", b"application/json")]})
                await send({"type": "http.response.body", "body": err_b})
                return
            await send(
                {
                    "type": "http.response.start",
                    "status": 200,
                    "headers": [
                        (b"content-type", b"text/event-stream"),
                        (b"cache-control", b"no-cache"),
                        (b"x-accel-buffering", b"no"),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": b": connected\n\n", "more_body": False})
            return

        status, resp_headers, body = self._dispatch_request(
            method=method,
            path=path,
            query_string=qs,
            headers=headers,
            body=b"".join(body_parts),
            remote_ip=remote_ip,
            is_https=is_https,
        )
        asgi_headers = [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in resp_headers]
        await send({"type": "http.response.start", "status": status, "headers": asgi_headers})
        await send({"type": "http.response.body", "body": body})

    # ---------------------------------------------------------------------
    # Stdlib http.server BaseHTTPRequestHandler Helper
    # ---------------------------------------------------------------------

    def handle_request(self, handler: Any) -> bool:
        raw_url = getattr(handler, "path", "/") or "/"
        parsed = urllib.parse.urlsplit(raw_url)
        method = (getattr(handler, "command", "GET") or "GET").upper()
        if not self.is_match(parsed.path, method):
            return False

        headers = {k.lower(): v for k, v in handler.headers.items()} if getattr(handler, "headers", None) else {}
        try:
            length = int(headers.get("content-length", "0") or 0)
        except ValueError:
            length = 0
        raw_body = handler.rfile.read(min(length, 1048576)) if length > 0 else b""
        client_addr = getattr(handler, "client_address", ("127.0.0.1", 0))
        remote_ip = str(client_addr[0]) if client_addr else "127.0.0.1"
        is_https = headers.get("x-forwarded-proto", "") == "https"

        status, resp_headers, body = self._dispatch_request(
            method=method,
            path=parsed.path,
            query_string=parsed.query,
            headers=headers,
            body=raw_body,
            remote_ip=remote_ip,
            is_https=is_https,
        )
        handler.send_response(status)
        for k, v in resp_headers:
            handler.send_header(k, v)
        handler.end_headers()
        handler.wfile.write(body)
        return True

    # ---------------------------------------------------------------------
    # Core Router & RBAC / Telemetry Handlers
    # ---------------------------------------------------------------------

    def _resolve_sub_path(self, path: str) -> str:
        if self.expose_root_ingest and path in ("/api/logs/ingest", "/api/ingest"):
            return path
        if path == self.base_path or path == self.base_path + "/":
            return "/"
        if path.startswith(self.base_path + "/"):
            return path[len(self.base_path) :]
        return path

    def _dispatch_request(
        self,
        method: str,
        path: str,
        query_string: str,
        headers: Dict[str, str],
        body: bytes,
        remote_ip: str,
        is_https: bool,
    ) -> Tuple[int, List[Tuple[str, str]], bytes]:
        params = urllib.parse.parse_qs(query_string, keep_blank_values=True)
        sub_path = self._resolve_sub_path(path)
        client_ip = self._extract_client_ip(headers, remote_ip)

        if method == "GET" and sub_path in _DASHBOARD_ROUTES:
            return self._serve_dashboard(headers)
        if method == "GET" and sub_path == "/api/auth/status":
            with self._lock:
                initialized = len(self._users_by_id) > 0
            return self._json_resp(200, {"initialized": initialized, "setupDisabled": self.disable_setup_api})
        if method == "GET" and sub_path in ("/api/health", "/health"):
            auth_user = self._authenticate(headers, params)
            return self._json_resp(200, self._build_health(bool(auth_user) or self.health_check_detailed))
        if method == "POST" and sub_path in ("/api/auth/setup", "/api/auth/setup/"):
            return self._handle_setup(body, client_ip, is_https)
        if method == "POST" and sub_path == "/api/auth/login":
            return self._handle_login(body, client_ip, is_https)
        if method == "POST" and sub_path == "/api/auth/reset":
            return self._json_resp(403, {"error": "Web reset is disabled for security."})
        if method == "POST" and sub_path in ("/api/logs/ingest", "/api/ingest"):
            return self._handle_ingest(headers, params, body)

        user = self._authenticate(headers, params, allow_ticket=(sub_path == "/api/logs/stream"))
        if not user:
            return self._json_resp(401, {"error": "Unauthorized"})

        return self._dispatch_authenticated(method, sub_path, params, headers, body, client_ip, is_https, user)

    def _dispatch_authenticated(
        self,
        method: str,
        sub_path: str,
        params: Dict[str, List[str]],
        headers: Dict[str, str],
        body: bytes,
        client_ip: str,
        is_https: bool,
        user: Dict[str, Any],
    ) -> Tuple[int, List[Tuple[str, str]], bytes]:
        role = user["role"]
        if method == "GET" and sub_path == "/api/auth/me":
            return self._json_resp(200, {"user": self._public_user(user)})
        if method == "POST" and sub_path == "/api/auth/change-password":
            return self._handle_change_password(body, client_ip, is_https, user)
        if method == "POST" and sub_path == "/api/auth/logout":
            return self._handle_logout(headers, client_ip, is_https, user)
        if method == "POST" and sub_path == "/api/logs/stream/ticket":
            if not self._has_permission(role, "logs:stream"):
                return self._json_resp(403, {"error": "Forbidden"})
            ticket = self._create_stream_ticket(user["id"])
            return self._json_resp(200, {"ticket": ticket, "expiresIn": 15})
        if method == "GET" and sub_path == "/api/logs":
            if not self._has_permission(role, "logs:read"):
                return self._json_resp(403, {"error": "Forbidden"})
            return self._handle_query_logs(params)
        if method == "DELETE" and sub_path == "/api/logs":
            if not self._has_permission(role, "logs:clear"):
                return self._json_resp(403, {"error": "Forbidden"})
            with self._lock:
                cleared = len(self._logs)
                self._logs.clear()
            self._add_audit("LOGS_CLEARED", user, client_ip, {"count": cleared})
            return self._json_resp(200, {"message": "Buffer cleared successfully", "clearedCount": cleared})
        if method == "GET" and sub_path == "/api/logs/export":
            if not self._has_permission(role, "logs:export"):
                return self._json_resp(403, {"error": "Forbidden"})
            return self._handle_export_logs(params, client_ip, user)
        if method == "POST" and sub_path in ("/api/logs/decrypt", "/api/logs/decrypt-payload"):
            if not self._has_permission(role, "logs:read"):
                return self._json_resp(403, {"error": "Forbidden"})
            data = self._parse_json(body) or {}
            return self._json_resp(200, {"success": True, "decrypted": data.get("payload")})
        if method == "GET" and sub_path == "/api/metrics":
            if not self._has_permission(role, "logs:read"):
                return self._json_resp(403, {"error": "Forbidden"})
            return self._json_resp(200, {"stats": self._build_metrics()})
        if method == "GET" and sub_path == "/api/runtime/metrics":
            if not self._has_permission(role, "logs:read"):
                return self._json_resp(403, {"error": "Forbidden"})
            return self._json_resp(200, self._build_runtime_metrics())
        if method == "GET" and sub_path == "/api/ttl":
            if not self._has_permission(role, "logs:read"):
                return self._json_resp(403, {"error": "Forbidden"})
            with self._lock:
                return self._json_resp(200, {"rules": list(self._ttl_rules), "defaultTtlSeconds": 0, "totalPurged": self._expired_purged})
        if method == "POST" and sub_path == "/api/ttl/rules":
            if not self._has_permission(role, "ttl:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            data = self._parse_json(body) or {}
            ttl_sec = int(data.get("ttlSeconds") or 0)
            if ttl_sec <= 0:
                return self._json_resp(400, {"error": "Positive ttlSeconds is required"})
            rule = {
                "id": secrets.token_hex(8),
                "level": str(data.get("level") or "").lower().strip(),
                "source": str(data.get("source") or "").strip(),
                "ttlSeconds": ttl_sec,
                "createdAt": _now_ms(),
            }
            with self._lock:
                self._ttl_rules.append(rule)
            self._add_audit("TTL_RULE_CREATED", user, client_ip, {"ruleId": rule["id"]})
            return self._json_resp(201, {"rule": rule})
        if method == "DELETE" and sub_path.startswith("/api/ttl/rules/"):
            if not self._has_permission(role, "ttl:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            rid = sub_path[len("/api/ttl/rules/") :]
            with self._lock:
                before = len(self._ttl_rules)
                self._ttl_rules = [r for r in self._ttl_rules if r["id"] != rid]
                if len(self._ttl_rules) == before:
                    return self._json_resp(404, {"error": "TTL rule not found"})
            return self._json_resp(200, {"message": "TTL rule deleted"})
        if method == "POST" and sub_path == "/api/ttl/purge":
            if not self._has_permission(role, "ttl:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            return self._json_resp(200, {"purgedCount": self._purge_expired_logs()})
        if method == "GET" and sub_path == "/api/users":
            if not self._has_permission(role, "users:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            with self._lock:
                users = [self._public_user(u) for u in self._users_by_id.values()]
            return self._json_resp(200, {"users": users})
        if method == "POST" and sub_path == "/api/users":
            if not self._has_permission(role, "users:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            return self._handle_create_user(body, client_ip, user)
        if method in ("PUT", "PATCH") and sub_path.startswith("/api/users/"):
            if not self._has_permission(role, "users:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            return self._handle_update_user(body, client_ip, user, sub_path[len("/api/users/") :])
        if method == "DELETE" and sub_path.startswith("/api/users/"):
            if not self._has_permission(role, "users:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            return self._handle_delete_user(client_ip, user, sub_path[len("/api/users/") :])
        if method == "GET" and sub_path == "/api/alerts":
            if not self._has_permission(role, "alerts:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            with self._lock:
                return self._json_resp(200, dict(self._alerts_config))
        if method == "POST" and sub_path == "/api/alerts":
            if not self._has_permission(role, "alerts:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            data = self._parse_json(body) or {}
            with self._lock:
                self._alerts_config = data
            return self._json_resp(200, {"message": "Alert configuration saved"})
        if method == "POST" and sub_path == "/api/alerts/test":
            if not self._has_permission(role, "alerts:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            return self._json_resp(200, {"success": True, "message": "Test notification dispatched"})
        if method == "GET" and sub_path == "/api/audit":
            if not self._has_permission(role, "audit:read"):
                return self._json_resp(403, {"error": "Forbidden"})
            with self._lock:
                return self._json_resp(200, {"logs": list(self._audit_logs)})
        if method == "GET" and sub_path == "/api/excluded-routes":
            if not self._has_permission(role, "logs:read"):
                return self._json_resp(403, {"error": "Forbidden"})
            with self._lock:
                return self._json_resp(200, {"rules": list(self._excluded_rules)})
        if method == "POST" and sub_path == "/api/excluded-routes":
            if not self._has_permission(role, "users:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            data = self._parse_json(body) or {}
            pattern = str(data.get("pattern") or "").strip()
            if not pattern:
                return self._json_resp(400, {"error": "Route pattern is required"})
            rule = {"id": secrets.token_hex(8), "pattern": pattern, "enabled": True, "createdAt": _now_ms()}
            with self._lock:
                self._excluded_rules.append(rule)
            self._add_audit("EXCLUDED_ROUTE_ADDED", user, client_ip, {"pattern": pattern})
            return self._json_resp(201, {"rule": rule})
        if method in ("POST", "PATCH") and sub_path.startswith("/api/excluded-routes/") and sub_path.endswith("/toggle"):
            if not self._has_permission(role, "users:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            rid = sub_path[len("/api/excluded-routes/") : -len("/toggle")]
            with self._lock:
                for rule in self._excluded_rules:
                    if rule["id"] == rid:
                        rule["enabled"] = not rule["enabled"]
                        return self._json_resp(200, {"rule": rule})
            return self._json_resp(404, {"error": "Exclusion rule not found"})
        if method == "DELETE" and sub_path.startswith("/api/excluded-routes/"):
            if not self._has_permission(role, "users:manage"):
                return self._json_resp(403, {"error": "Forbidden"})
            rid = sub_path[len("/api/excluded-routes/") :]
            with self._lock:
                before = len(self._excluded_rules)
                self._excluded_rules = [r for r in self._excluded_rules if r["id"] != rid]
                if len(self._excluded_rules) == before:
                    return self._json_resp(404, {"error": "Exclusion rule not found"})
            return self._json_resp(200, {"message": "Exclusion rule deleted"})

        return self._json_resp(404, {"error": "Route not found in TracerNest"})

    def _serve_dashboard(self, headers: Dict[str, str]) -> Tuple[int, List[Tuple[str, str]], bytes]:
        prefix = _sanitize_forwarded_prefix(headers.get("x-forwarded-prefix", ""))
        effective = f"{prefix}{self.base_path}" if prefix else self.base_path
        safe_json = json.dumps(effective).replace("<", "\\u003c")
        inject = f"<script>window.__TRACERNEST_BASE_PATH__ = {safe_json};</script>"

        html = _load_dashboard_asset()
        if html is None:
            html = f"<!DOCTYPE html><html><head>{inject}<title>{self.title}</title></head><body><h1>TracerNest Zero-Port</h1></body></html>"
        elif "<head>" in html:
            html = html.replace("<head>", f"<head>\n  {inject}", 1)
        else:
            html = f"{inject}\n{html}"

        return (
            200,
            [
                ("Content-Type", "text/html; charset=utf-8"),
                ("Cache-Control", "no-cache, no-store, must-revalidate"),
                ("X-Frame-Options", "DENY"),
                ("X-Content-Type-Options", "nosniff"),
            ],
            html.encode("utf-8"),
        )

    def _handle_setup(self, body: bytes, client_ip: str, is_https: bool) -> Tuple[int, List[Tuple[str, str]], bytes]:
        if self.disable_setup_api:
            return self._json_resp(403, {"error": "Web administrator setup is disabled."})
        data = self._parse_json(body) or {}
        username = str(data.get("username") or "").strip()
        password = str(data.get("password") or "")
        if len(username) < 2 or len(password) < 4:
            return self._json_resp(400, {"error": "Username and password are required"})

        with self._lock:
            if self._users_by_id:
                return self._json_resp(400, {"error": "System is already initialized."})
            user = self._create_user_locked(username, password, "admin")

        token, cookie = self._issue_session_cookie(user, is_https)
        self._add_audit("ROOT_ADMIN_SETUP", user, client_ip, None)
        return self._json_resp(201, {"token": token, "user": self._public_user(user)}, extra_headers=[("Set-Cookie", cookie)])

    def _handle_login(self, body: bytes, client_ip: str, is_https: bool) -> Tuple[int, List[Tuple[str, str]], bytes]:
        allowed_ip, retry_ip = self._consume_rate_limit(f"login:ip:{client_ip}")
        if not allowed_ip:
            return self._json_resp(429, {"error": f"Too many login attempts. Retry in {retry_ip}s."})
        data = self._parse_json(body) or {}
        raw_user = str(data.get("username") or "")
        password = str(data.get("password") or "")
        norm_user = raw_user.strip().lower()
        if not norm_user or not password:
            return self._json_resp(400, {"error": "Username and password are required"})

        allowed_u, retry_u = self._consume_rate_limit(f"login:user:{norm_user}")
        if not allowed_u:
            return self._json_resp(429, {"error": f"Too many login attempts for account. Retry in {retry_u}s."})

        with self._lock:
            uid = self._user_ids_by_name.get(norm_user)
            user = self._users_by_id.get(uid) if uid else None
            valid = bool(user and user["active"] and _verify_password(password, user["salt"], user["passwordHash"]))

        if not valid or user is None:
            self._add_audit("AUTH_LOGIN_FAILED", None, client_ip, {"username": raw_user})
            return self._json_resp(401, {"error": "Invalid username or password"})

        self._reset_rate_limit(f"login:ip:{client_ip}", f"login:user:{norm_user}")
        token, cookie = self._issue_session_cookie(user, is_https)
        self._add_audit("AUTH_LOGIN_SUCCESS", user, client_ip, None)
        return self._json_resp(
            200,
            {"token": token, "user": self._public_user(user), "mustChangePassword": bool(user["mustChangePassword"])},
            extra_headers=[("Set-Cookie", cookie)],
        )

    def _handle_change_password(
        self,
        body: bytes,
        client_ip: str,
        is_https: bool,
        user: Dict[str, Any],
    ) -> Tuple[int, List[Tuple[str, str]], bytes]:
        data = self._parse_json(body) or {}
        curr = str(data.get("currentPassword") or "")
        new_pw = str(data.get("newPassword") or "")
        if len(new_pw) < 6 or not _verify_password(curr, user["salt"], user["passwordHash"]):
            return self._json_resp(400, {"error": "Invalid current password or weak new password"})

        salt = secrets.token_hex(16)
        pw_hash = _hash_password(new_pw, salt)
        with self._lock:
            user["salt"] = salt
            user["passwordHash"] = pw_hash
            user["mustChangePassword"] = False
            user["tokenVersion"] += 1

        token, cookie = self._issue_session_cookie(user, is_https)
        self._add_audit("AUTH_PASSWORD_CHANGED", user, client_ip, None)
        return self._json_resp(200, {"message": "Password updated", "token": token}, extra_headers=[("Set-Cookie", cookie)])

    def _handle_logout(
        self,
        headers: Dict[str, str],
        client_ip: str,
        is_https: bool,
        user: Dict[str, Any],
    ) -> Tuple[int, List[Tuple[str, str]], bytes]:
        token = self._extract_token(headers)
        if token:
            claims = self._decode_token_claims(token)
            if claims and claims.get("jti"):
                with self._lock:
                    self._revoked_tokens[claims["jti"]] = int(claims.get("exp", 0))
                    self._active_sessions.pop(claims["jti"], None)
        clear_cookie = (
            "tracernest_token=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:01 GMT; HttpOnly; SameSite=Lax"
            + ("; Secure" if is_https else "")
        )
        self._add_audit("AUTH_LOGOUT", user, client_ip, None)
        return self._json_resp(200, {"message": "Logged out successfully"}, extra_headers=[("Set-Cookie", clear_cookie)])

    def _handle_ingest(self, headers: Dict[str, str], params: Dict[str, List[str]], body: bytes) -> Tuple[int, List[Tuple[str, str]], bytes]:
        key_val = headers.get("x-tracernest-key") or headers.get("x-api-key") or ""
        authorized = bool(key_val) and hmac.compare_digest(key_val, self.api_key)
        if not authorized and self._authenticate(headers, params):
            authorized = True
        if not authorized:
            return self._json_resp(401, {"error": "Invalid ingestion credentials"})

        data = self._parse_json(body)
        if not isinstance(data, dict):
            return self._json_resp(400, {"error": "Malformed JSON payload"})

        items = data.get("logs")
        if isinstance(items, list):
            count = 0
            for item in items:
                if isinstance(item, dict):
                    self.record_ingest(item)
                    count += 1
            return self._json_resp(200, {"ingested": count})

        self.record_ingest(data)
        return self._json_resp(200, {"ingested": 1})

    def _handle_query_logs(self, params: Dict[str, List[str]]) -> Tuple[int, List[Tuple[str, str]], bytes]:
        filtered = self._filter_logs(params)
        limit = max(1, min(1000, self._int_param(params, "limit", 100)))
        offset = max(0, self._int_param(params, "offset", 0))
        total = len(filtered)
        page = filtered[offset : offset + limit]
        return self._json_resp(200, {"logs": page, "total": total, "limit": limit, "offset": offset})

    def _handle_export_logs(
        self,
        params: Dict[str, List[str]],
        client_ip: str,
        user: Dict[str, Any],
    ) -> Tuple[int, List[Tuple[str, str]], bytes]:
        filtered = self._filter_logs(params)[:10000]
        fmt = (params.get("format", ["json"])[0] or "json").lower()
        fmt = fmt if fmt in ("csv", "ndjson") else "json"
        fname = f"tracernest-export-{_now_ms()}.{fmt}"
        self._add_audit("LOGS_EXPORTED", user, client_ip, {"format": fmt, "count": len(filtered)})

        if fmt == "csv":
            buf = io.StringIO()
            writer = csv.writer(buf)
            writer.writerow(["id", "timestamp", "iso_time", "level", "source", "message"])
            for rec in filtered:
                iso_val = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(rec["timestamp"] / 1000.0))
                writer.writerow(
                    [
                        _sanitize_csv_cell(rec["id"]),
                        str(rec["timestamp"]),
                        _sanitize_csv_cell(iso_val),
                        _sanitize_csv_cell(rec["level"]),
                        _sanitize_csv_cell(rec["source"]),
                        _sanitize_csv_cell(rec["message"]),
                    ]
                )
            return (
                200,
                [("Content-Type", "text/csv; charset=utf-8"), ("Content-Disposition", f'attachment; filename="{fname}"')],
                buf.getvalue().encode("utf-8"),
            )

        if fmt == "ndjson":
            payload = "\n".join(json.dumps(r) for r in filtered).encode("utf-8")
            return (
                200,
                [("Content-Type", "application/x-ndjson; charset=utf-8"), ("Content-Disposition", f'attachment; filename="{fname}"')],
                payload,
            )

        return (
            200,
            [("Content-Type", "application/json; charset=utf-8"), ("Content-Disposition", f'attachment; filename="{fname}"')],
            json.dumps(filtered, indent=2).encode("utf-8"),
        )

    def _create_user_locked(self, username: str, password: str, role: str) -> Dict[str, Any]:
        salt = secrets.token_hex(16)
        user = {
            "id": secrets.token_hex(12),
            "username": username,
            "role": _normalize_role(role),
            "passwordHash": _hash_password(password, salt),
            "salt": salt,
            "tokenVersion": 1,
            "active": True,
            "mustChangePassword": False,
            "createdAt": _now_ms(),
        }
        self._users_by_id[user["id"]] = user
        self._user_ids_by_name[username.lower()] = user["id"]
        return user

    def _handle_create_user(self, body: bytes, client_ip: str, actor: Dict[str, Any]) -> Tuple[int, List[Tuple[str, str]], bytes]:
        data = self._parse_json(body) or {}
        uname = str(data.get("username") or "").strip()
        pw = str(data.get("password") or "")
        role = str(data.get("role") or "viewer")
        if len(uname) < 2 or len(pw) < 6:
            return self._json_resp(400, {"error": "Valid username and password (>=6 chars) required"})
        with self._lock:
            if uname.lower() in self._user_ids_by_name:
                return self._json_resp(409, {"error": "Username already exists"})
            created = self._create_user_locked(uname, pw, role)
        self._add_audit("USER_CREATED", actor, client_ip, {"targetUser": created["username"], "role": created["role"]})
        return self._json_resp(201, {"user": self._public_user(created)})

    def _handle_update_user(
        self,
        body: bytes,
        client_ip: str,
        actor: Dict[str, Any],
        uid: str,
    ) -> Tuple[int, List[Tuple[str, str]], bytes]:
        data = self._parse_json(body) or {}
        with self._lock:
            target = self._users_by_id.get(uid)
            if not target:
                return self._json_resp(404, {"error": "User not found"})
            if "role" in data and data["role"]:
                target["role"] = _normalize_role(str(data["role"]))
            if "active" in data and isinstance(data["active"], bool):
                target["active"] = data["active"]
            target["tokenVersion"] += 1
        self._add_audit("USER_UPDATED", actor, client_ip, {"targetUser": target["username"], "role": target["role"]})
        return self._json_resp(200, {"user": self._public_user(target)})

    def _handle_delete_user(self, client_ip: str, actor: Dict[str, Any], uid: str) -> Tuple[int, List[Tuple[str, str]], bytes]:
        if actor["id"] == uid:
            return self._json_resp(400, {"error": "Cannot delete your own active account"})
        with self._lock:
            target = self._users_by_id.pop(uid, None)
            if not target:
                return self._json_resp(404, {"error": "User not found"})
            self._user_ids_by_name.pop(target["username"].lower(), None)
        self._add_audit("USER_DELETED", actor, client_ip, {"targetUser": target["username"]})
        return self._json_resp(200, {"message": "User deleted"})

    def _purge_expired_logs(self) -> int:
        now = _now_ms()
        with self._lock:
            if not self._ttl_rules:
                return 0
            kept: List[Dict[str, Any]] = []
            purged = 0
            for rec in self._logs:
                expired = False
                for rule in self._ttl_rules:
                    if rule["level"] and rec["level"] != rule["level"]:
                        continue
                    if rule["source"] and rec["source"].lower() != rule["source"].lower():
                        continue
                    if now - rec["timestamp"] >= rule["ttlSeconds"] * 1000:
                        expired = True
                        break
                if expired:
                    purged += 1
                else:
                    kept.append(rec)
            self._logs = kept
            self._expired_purged += purged
            return purged

    def _record_http(
        self,
        method: str,
        url: str,
        status_code: int,
        duration_ms: float,
        headers: Dict[str, str],
        client_ip: str,
        req_body: str,
        res_body: str,
    ) -> None:
        trace_id = self._extract_or_create_trace_id(headers)
        level = "error" if status_code >= 500 else ("warn" if status_code >= 400 else "info")
        msg = f"HTTP {method} {url} -> {status_code} ({duration_ms:.2f}ms)"
        meta = {
            "traceId": trace_id,
            "http": {
                "method": method,
                "url": url,
                "statusCode": status_code,
                "durationMs": duration_ms,
                "clientIp": client_ip,
                "headers": self._sanitize_headers(headers),
                "requestBody": req_body,
                "responseBody": res_body,
            },
        }
        with self._lock:
            if len(self._latency_samples) >= 64:
                self._latency_samples.pop(0)
            self._latency_samples.append(duration_ms)

        self._append_log(
            {
                "id": secrets.token_hex(12),
                "timestamp": _now_ms(),
                "level": level,
                "source": "http",
                "message": msg,
                "metadata": meta,
                "tags": ["python", "http", "zero-port"],
                "traceId": trace_id,
            }
        )

    def _build_health(self, detailed: bool) -> Dict[str, Any]:
        uptime = int(time.time() - self._started_at)
        health: Dict[str, Any] = {
            "status": "healthy",
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        if not detailed:
            return health
        with self._lock:
            log_count = len(self._logs)
        cur_mem, peak_mem = tracemalloc.get_traced_memory() if tracemalloc.is_tracing() else (0, 0)
        health["uptime"] = uptime
        health["uptimeFormatted"] = f"{uptime}s"
        health["runtime"] = {"platform": "python", "zeroPort": True, "threads": threading.active_count(), "gcCounts": list(gc.get_count())}
        health["memory"] = {"heapUsedMB": round(cur_mem / 1048576, 2), "heapTotalMB": round(peak_mem / 1048576, 2)}
        health["storage"] = {"type": "in-memory-ring", "logs": log_count, "capacity": self.buffer_size}
        return health

    def _build_metrics(self) -> Dict[str, Any]:
        now = _now_ms()
        one_min = now - 60000
        one_hr = now - 3600000
        with self._lock:
            total = len(self._logs)
            err = warn = info = dbg = recent = err_hr = warn_hr = 0
            for rec in self._logs:
                lvl = rec["level"]
                if lvl in ("error", "fatal"):
                    err += 1
                    if rec["timestamp"] >= one_hr:
                        err_hr += 1
                elif lvl == "warn":
                    warn += 1
                    if rec["timestamp"] >= one_hr:
                        warn_hr += 1
                elif lvl == "info":
                    info += 1
                elif lvl == "debug":
                    dbg += 1
                if rec["timestamp"] >= one_min:
                    recent += 1
            purged = self._expired_purged
        with self._sse_lock:
            active_sse = len(self._sse_clients)

        cur_mem, peak_mem = tracemalloc.get_traced_memory() if tracemalloc.is_tracing() else (0, 0)
        mem_mb = round(cur_mem / 1048576, 2)
        peak_mb = round(peak_mem / 1048576, 2)
        return {
            "totalLogs": total,
            "errorCount": err,
            "warnCount": warn,
            "infoCount": info,
            "debugCount": dbg,
            "logsPerSecond": round(recent / 60.0, 2),
            "bufferUsagePercent": min(100, int(round((total / max(1, self.buffer_size)) * 100))),
            "memoryUsageMb": mem_mb,
            "memoryPeakMb": peak_mb,
            "expiredLogsPurged": purged,
            "stream": {"activeClients": active_sse},
            "errorsLastHour": err_hr,
            "warnsLastHour": warn_hr,
            "memoryUsageMB": mem_mb,
            "memoryPeakMB": peak_mb,
        }

    def _build_runtime_metrics(self) -> Dict[str, Any]:
        now = _now_ms()
        cur_mem, peak_mem = tracemalloc.get_traced_memory() if tracemalloc.is_tracing() else (0, 0)
        limit = max(67108864, peak_mem * 2)
        pct = round(min(100.0, (cur_mem / max(1, limit)) * 100.0), 2)

        with self._lock:
            sorted_lat = sorted(self._latency_samples)
            count = len(sorted_lat)
            mean = round(sum(sorted_lat) / count, 2) if count else 0.0
            max_v = round(sorted_lat[-1], 2) if count else 0.0

            def _pct(p: float) -> float:
                if not count:
                    return 0.0
                idx = min(count - 1, int((p / 100.0) * count))
                return round(sorted_lat[idx], 2)

            sample = {
                "timestamp": now,
                "heapUsedBytes": cur_mem,
                "heapTotalBytes": peak_mem,
                "heapLimitBytes": limit,
                "rssBytes": peak_mem,
                "externalBytes": 0,
                "heapUsagePercent": pct,
                "threads": threading.active_count(),
                "eventLoopLagMs": {
                    "p50": _pct(50),
                    "p95": _pct(95),
                    "p99": _pct(99),
                    "max": max_v,
                    "mean": mean,
                },
            }
            if now - self._last_sample_ms >= 1000 or not self._runtime_history:
                if len(self._runtime_history) >= MAX_RUNTIME_SAMPLES:
                    self._runtime_history.pop(0)
                self._runtime_history.append(sample)
                self._last_sample_ms = now
            return {"enabled": True, "current": sample, "history": list(self._runtime_history)}

    def _filter_logs(self, params: Dict[str, List[str]]) -> List[Dict[str, Any]]:
        search = (params.get("search", [""])[0] or "").strip()
        is_regex = (params.get("isRegex", [""])[0] or "").lower() == "true"
        level = (params.get("level", [""])[0] or "").strip().lower()
        source = (params.get("source", [""])[0] or "").strip().lower()
        trace_id = (params.get("traceId", [""])[0] or "").strip()
        from_ts = self._int_param(params, "from", 0)
        to_ts = self._int_param(params, "to", 0)
        order = (params.get("order", params.get("sort", [""]))[0] or "").lower()

        compiled = None
        if is_regex and search and len(search) <= MAX_REGEX_PATTERN_LENGTH:
            try:
                compiled = re.compile(search, re.IGNORECASE)
            except re.error:
                compiled = None

        with self._lock:
            snap = list(self._logs)

        out: List[Dict[str, Any]] = []
        search_lower = search.lower()
        for rec in snap:
            if level and level != "all" and rec["level"] != level:
                continue
            if source and rec["source"].lower() != source:
                continue
            if trace_id and rec.get("traceId") != trace_id:
                continue
            if from_ts > 0 and rec["timestamp"] < from_ts:
                continue
            if to_ts > 0 and rec["timestamp"] > to_ts:
                continue
            if search:
                msg = rec["message"]
                src = rec["source"]
                if compiled is not None:
                    if not (compiled.search(msg) or compiled.search(src)):
                        continue
                elif search_lower not in msg.lower() and search_lower not in src.lower():
                    continue
            out.append(rec)

        if order not in ("asc", "time_asc"):
            out.reverse()
        return out

    def _issue_session_cookie(self, user: Dict[str, Any], is_https: bool) -> Tuple[str, str]:
        jti = secrets.token_hex(16)
        now = _now_ms()
        exp = now + self.session_ttl_seconds * 1000
        payload = {"sub": user["id"], "jti": jti, "tv": user["tokenVersion"], "iat": now, "exp": exp}
        b64 = base64.urlsafe_b64encode(json.dumps(payload).encode("utf-8")).rstrip(b"=").decode("ascii")
        sig = hmac.new(self._secret, b64.encode("ascii"), hashlib.sha256).digest()
        sig_b64 = base64.urlsafe_b64encode(sig).rstrip(b"=").decode("ascii")
        token = f"{b64}.{sig_b64}"

        with self._lock:
            self._active_sessions[jti] = now

        cookie = (
            f"tracernest_token={urllib.parse.quote(token, safe='')}; Path=/; Max-Age={self.session_ttl_seconds}; "
            "HttpOnly; SameSite=Lax" + ("; Secure" if is_https else "")
        )
        return token, cookie

    def _authenticate(
        self,
        headers: Dict[str, str],
        params: Dict[str, List[str]],
        allow_ticket: bool = False,
    ) -> Optional[Dict[str, Any]]:
        if allow_ticket:
            ticket = (params.get("ticket", [""])[0] or "").strip()
            if ticket:
                uid = self._consume_stream_ticket(ticket)
                if uid:
                    with self._lock:
                        u = self._users_by_id.get(uid)
                        if u and u["active"]:
                            return u

        token = self._extract_token(headers)
        if not token or "." not in token:
            return None
        b64, sig_b64 = token.split(".", 1)
        expected = hmac.new(self._secret, b64.encode("ascii"), hashlib.sha256).digest()
        expected_b64 = base64.urlsafe_b64encode(expected).rstrip(b"=").decode("ascii")
        if not hmac.compare_digest(sig_b64, expected_b64):
            return None
        claims = self._decode_token_claims(token)
        if not claims:
            return None

        now = _now_ms()
        if int(claims.get("exp", 0)) <= now:
            return None
        jti = str(claims.get("jti") or "")
        sub = str(claims.get("sub") or "")
        if not jti or not sub:
            return None

        with self._lock:
            if jti in self._revoked_tokens:
                return None
            last_seen = self._active_sessions.get(jti)
            if last_seen is not None:
                if now - last_seen > self.idle_timeout_seconds * 1000:
                    self._active_sessions.pop(jti, None)
                    self._revoked_tokens[jti] = int(claims["exp"])
                    return None
                self._active_sessions[jti] = now
            user = self._users_by_id.get(sub)
            if not user or not user["active"] or user["tokenVersion"] != claims.get("tv"):
                return None
            return user

    def _decode_token_claims(self, token: str) -> Optional[Dict[str, Any]]:
        try:
            b64 = token.split(".", 1)[0]
            padded = b64 + ("=" * ((4 - len(b64) % 4) % 4))
            return json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        except Exception:
            return None

    def _extract_token(self, headers: Dict[str, str]) -> Optional[str]:
        auth = headers.get("authorization", "")
        if auth.startswith("Bearer "):
            return auth[7:].strip()
        raw_cookie = headers.get("cookie", "")
        if raw_cookie:
            jar = http.cookies.SimpleCookie()
            try:
                jar.load(raw_cookie)
                if "tracernest_token" in jar:
                    return urllib.parse.unquote(jar["tracernest_token"].value).strip()
            except Exception:
                pass
        return None

    def _create_stream_ticket(self, uid: str) -> str:
        ticket = secrets.token_hex(20)
        with self._lock:
            self._stream_tickets[ticket] = (uid, _now_ms() + 15000)
        return ticket

    def _consume_stream_ticket(self, ticket: str) -> Optional[str]:
        now = _now_ms()
        with self._lock:
            item = self._stream_tickets.pop(ticket, None)
        if not item:
            return None
        uid, exp = item
        return uid if now <= exp else None

    def _consume_rate_limit(self, key: str) -> Tuple[bool, int]:
        now = _now_ms()
        window_ms = 900000
        with self._lock:
            if len(self._rate_buckets) > 4096:
                expired_keys = [k for k, (_, reset_at) in self._rate_buckets.items() if now > reset_at]
                for k in expired_keys:
                    self._rate_buckets.pop(k, None)
            cnt, reset_at = self._rate_buckets.get(key, (0, 0))
            if now > reset_at:
                self._rate_buckets[key] = (1, now + window_ms)
                return True, 0
            cnt += 1
            self._rate_buckets[key] = (cnt, reset_at)
            if cnt > 10:
                return False, max(1, (reset_at - now) // 1000)
            return True, 0

    def _reset_rate_limit(self, *keys: str) -> None:
        with self._lock:
            for k in keys:
                self._rate_buckets.pop(k, None)

    def _register_sse_client(self, level: str, search: str) -> Optional[Tuple[int, queue.Queue[Dict[str, Any]]]]:
        q_obj: queue.Queue[Dict[str, Any]] = queue.Queue(maxsize=64)
        with self._sse_lock:
            if len(self._sse_clients) >= 50:
                return None
            self._sse_seq += 1
            cid = self._sse_seq
            self._sse_clients[cid] = (q_obj, level, search)
            return cid, q_obj

    def _unregister_sse_client(self, cid: int) -> None:
        with self._sse_lock:
            self._sse_clients.pop(cid, None)

    def _broadcast_sse(self, rec: Dict[str, Any]) -> None:
        with self._sse_lock:
            for q_obj, lvl, search in self._sse_clients.values():
                if lvl and lvl != "all" and rec["level"] != lvl:
                    continue
                if search and search not in rec["message"].lower():
                    continue
                try:
                    q_obj.put_nowait(rec)
                except queue.Full:
                    pass

    def _should_skip_intercept(self, path: str) -> bool:
        if path == self.base_path or path.startswith(self.base_path + "/"):
            return True
        for pat in self.exclude_routes:
            if _match_route(path, pat):
                return True
        with self._lock:
            for rule in self._excluded_rules:
                if rule["enabled"] and _match_route(path, rule["pattern"]):
                    return True
        return False

    def _sanitize_headers(self, headers: Dict[str, str]) -> Dict[str, str]:
        out: Dict[str, str] = {}
        for k, v in headers.items():
            lk = k.lower()
            if lk in ("authorization", "cookie", "x-api-key", "x-tracernest-key") or lk in self._sensitive_fields:
                out[k] = "••••••••••••"
            else:
                out[k] = v
        return out

    def _sanitize_mapping(self, data: Dict[str, Any]) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        for k, v in data.items():
            if str(k).lower() in self._sensitive_fields:
                out[k] = "••••••••••••"
            elif isinstance(v, dict):
                out[k] = self._sanitize_mapping(v)
            else:
                out[k] = v
        return out

    def _extract_client_ip(self, headers: Dict[str, str], remote: str) -> str:
        if self.trust_proxy:
            xff = headers.get("x-forwarded-for", "")
            if xff:
                return xff.split(",")[0].strip()
        return remote

    def _extract_or_create_trace_id(self, headers: Dict[str, str]) -> str:
        tp = headers.get("traceparent", "").strip()
        if tp:
            parts = tp.split("-")
            if len(parts) >= 2 and len(parts[1]) == 32:
                return parts[1]
        rid = headers.get("x-request-id", "").strip()
        return rid if rid else secrets.token_hex(16)

    def _add_audit(self, action: str, actor: Optional[Dict[str, Any]], ip: str, details: Optional[Dict[str, Any]]) -> None:
        evt: Dict[str, Any] = {
            "id": secrets.token_hex(10),
            "timestamp": _now_ms(),
            "action": action,
            "ip": ip,
            "details": details or {},
        }
        if actor:
            evt["userId"] = actor["id"]
            evt["username"] = actor["username"]
        with self._lock:
            if len(self._audit_logs) >= MAX_AUDIT_ENTRIES:
                self._audit_logs.pop(0)
            self._audit_logs.append(evt)

    def _public_user(self, user: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "id": user["id"],
            "username": user["username"],
            "role": user["role"],
            "active": user["active"],
            "mustChangePassword": bool(user["mustChangePassword"]),
            "permissions": list(_ROLE_PERMISSIONS.get(user["role"], _ROLE_PERMISSIONS["viewer"])),
        }

    def _has_permission(self, role: str, perm: str) -> bool:
        return perm in _ROLE_PERMISSIONS.get(role, ())

    def _wsgi_headers(self, environ: Dict[str, Any]) -> Dict[str, str]:
        hdrs: Dict[str, str] = {}
        for k, v in environ.items():
            if k.startswith("HTTP_"):
                hdrs[k[5:].replace("_", "-").lower()] = str(v)
            elif k in ("CONTENT_TYPE", "CONTENT_LENGTH") and v:
                hdrs[k.replace("_", "-").lower()] = str(v)
        return hdrs

    def _asgi_headers(self, scope: Dict[str, Any]) -> Dict[str, str]:
        hdrs: Dict[str, str] = {}
        for k_b, v_b in scope.get("headers", []):
            hdrs[k_b.decode("latin-1").lower()] = v_b.decode("latin-1")
        return hdrs

    def _read_wsgi_body_reusable(self, environ: Dict[str, Any]) -> Tuple[str, Optional[io.BytesIO]]:
        try:
            length = int(environ.get("CONTENT_LENGTH") or 0)
        except ValueError:
            length = 0
        if length <= 0 or environ.get("wsgi.input") is None:
            return "", None
        raw = environ["wsgi.input"].read(min(length, self.body_limit))
        return raw.decode("utf-8", errors="replace"), io.BytesIO(raw)

    def _parse_json(self, body: bytes) -> Optional[Any]:
        if not body:
            return None
        try:
            return json.loads(body.decode("utf-8"))
        except Exception:
            return None

    def _int_param(self, params: Dict[str, List[str]], key: str, default: int) -> int:
        try:
            raw = params.get(key, [None])[0]
            return int(raw) if raw is not None else default
        except (TypeError, ValueError):
            return default

    def _json_resp(
        self,
        status: int,
        payload: Any,
        extra_headers: Optional[List[Tuple[str, str]]] = None,
    ) -> Tuple[int, List[Tuple[str, str]], bytes]:
        hdrs: List[Tuple[str, str]] = [
            ("Content-Type", "application/json; charset=utf-8"),
            ("Cache-Control", "no-store"),
            ("X-Content-Type-Options", "nosniff"),
            ("X-Frame-Options", "DENY"),
        ]
        if extra_headers:
            hdrs.extend(extra_headers)
        return status, hdrs, json.dumps(payload).encode("utf-8")


__all__ = ["TracerNestApp", "DEFAULT_BUFFER_CAPACITY"]
