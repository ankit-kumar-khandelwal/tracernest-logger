# TracerNest for Python (`integrations/python/`)

**Zero-Port Observability, Embedded SPA Dashboard, WSGI / ASGI / `http.server` Middleware, RBAC & `logging.Handler` Telemetry for Python (`>= 3.9`).**

> **Zero External Dependencies:** Implemented strictly with the Python standard library (`http`, `urllib.request`, `threading`, `queue`, `logging`, `hashlib`, `hmac`, `secrets`, `json`, `csv`, `tracemalloc`, `gc`). Zero PyPI runtime dependencies (`dependencies = []`) and zero environment-variable access.

---

## Architecture Overview (Zero-Port Model)

Wrap any WSGI (`Flask`, `Django`, `Gunicorn`, `Waitress`), ASGI (`FastAPI`, `Starlette`, `Quart`, `Uvicorn`), or stdlib `http.server` app with `TracerNestApp` to serve both your application and the authenticated TracerNest console on **one port**:

```text
Incoming HTTP Request (e.g. :8000)
       │
       ▼
  TracerNestApp (wsgi_middleware / asgi_middleware / handle_request)
       │
       ├──► /tracernest & /tracernest/api/* ──► Bundled Dashboard UI (dashboard.html)
       │                                        + RBAC Auth, SSE Live Stream, Metrics,
       │                                        + tracemalloc/GC & Latency Percentiles
       │
       └──► Application Routes (/api/*) ───────► Host Python App (Flask / FastAPI / Django)
                                                    │ (non-blocking post-response capture)
                                                    ▼
                                            Bounded Ring Buffer (default: 5,000 logs)
                                            + W3C Trace Context + Sensitive Data Masking
```

Python `logging` records can flow straight into the in-process `TracerNestApp` (`TracerNestHandler(..., server=tracer)`) with zero network calls, or batch asynchronously over HTTP (`TracerNestHandler(endpoint=..., api_key=...)`) to a standalone collector.

---

## Installation

### Option 1: Install from GitHub Release Wheel

```bash
pip install https://github.com/ankit-kumar-khandelwal/tracernest-logger/releases/download/integrations%2Fpython%2Fv2.1.10/tracernest_logger-2.1.10-py3-none-any.whl
```

### Option 2: Zero-Dependency Drop-In

Copy [`tracernest_handler.py`](../integrations/python/tracernest_handler.py), [`tracernest_server.py`](../integrations/python/tracernest_server.py), and [`dashboard.html`](../integrations/python/dashboard.html) into your Python service directory.

---

## Quick Start by Framework

### 1. Flask / Django / Gunicorn (WSGI Zero-Port)

```python
import logging
from flask import Flask
from tracernest_server import TracerNestApp
from tracernest_handler import TracerNestHandler

app = Flask(__name__)
tracer = TracerNestApp(
    base_path="/tracernest",
    title="Orders API Telemetry",
    buffer_size=5000,
)

# Attach stdlib logging directly to the in-process Zero-Port server
logging.getLogger().addHandler(TracerNestHandler(service="orders-flask", server=tracer))

@app.get("/api/orders")
def list_orders():
    logging.info("listing orders")
    return {"orders": []}

# Mount Zero-Port dashboard + HTTP capture directly on Flask's existing port
app.wsgi_app = tracer.wsgi_middleware(app.wsgi_app)
```

For **Django** (`wsgi.py`):

```python
from django.core.wsgi import get_wsgi_application
from tracernest_server import TracerNestApp

tracer = TracerNestApp(base_path="/tracernest", trust_proxy=True)
application = tracer.wsgi_middleware(get_wsgi_application())
```

### 2. FastAPI / Starlette / Uvicorn (ASGI 3.0 Zero-Port)

```python
import logging
from fastapi import FastAPI
from tracernest_server import TracerNestApp
from tracernest_handler import TracerNestHandler

tracer = TracerNestApp(base_path="/tracernest", title="FastAPI Telemetry")
logging.getLogger().addHandler(TracerNestHandler(service="orders-fastapi", server=tracer))

api = FastAPI()

@api.get("/api/orders")
async def orders():
    return {"ok": True}

# Wrap ASGI app on the exact same Uvicorn port (http://127.0.0.1:8000/tracernest)
app = tracer.asgi_middleware(api)
```

### 3. Python Standard Library `ThreadingHTTPServer`

```python
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from tracernest_server import TracerNestApp

tracer = TracerNestApp(base_path="/tracernest")

class AppHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if tracer.handle_request(self):
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    do_POST = do_DELETE = do_PUT = do_PATCH = do_GET

ThreadingHTTPServer(("127.0.0.1", 8000), AppHandler).serve_forever()
```

### 4. Standalone Microservice Log Shipper (`logging.Handler` -> HTTP Ingest)

```python
import logging
from tracernest_handler import TracerNestHandler

handler = TracerNestHandler(
    endpoint="http://127.0.0.1:4321/tracernest-logger/api/logs/ingest",
    api_key="your-32-char-master-key",
    service="orders-worker",
    max_queue_size=1000,
    batch_size=25,
    flush_interval=1.0,
)
logging.getLogger().addHandler(handler)
```

When `max_queue_size` saturates or the collector is down, `TracerNestHandler` drops newest records cleanly so host worker threads never block.

---

## Configuration Reference

### `TracerNestApp` (Zero-Port Server & Middleware)

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `base_path` | `str` | `"/tracernest"` | URL mount path for the dashboard SPA and API suite. |
| `title` | `str` | `"TracerNest-Logger Console"` | Dashboard UI title. |
| `buffer_size` | `int` | `5000` | Production-safe bounded log ring-buffer capacity. |
| `body_limit` | `int` | `65536` | Max request/response body capture bytes (64 KB). |
| `api_key` | `Optional[str]` | CSPRNG hex | Key validated on `x-tracernest-key` / `x-api-key` for ingest APIs. |
| `secret` | `Optional[str]` | CSPRNG hex | HMAC-SHA256 signing secret (>= 16 chars; CSPRNG generated if omitted). |
| `session_ttl_seconds` | `int` | `86400` | Absolute session expiry (24h default). |
| `idle_timeout_seconds` | `int` | `1800` | Sliding idle session timeout (30m default). |
| `disable_setup_api` | `bool` | `False` | Disables web `/api/auth/setup` when pre-provisioned or locked down. |
| `health_check_detailed` | `bool` | `False` | Returns runtime/memory stats on unauthenticated health requests when `True`. |
| `trust_proxy` | `bool` | `False` | Uses `X-Forwarded-For` / `X-Forwarded-Proto` behind reverse proxies. |
| `expose_root_ingest` | `bool` | `True` | Also exposes root `POST /api/logs/ingest` and `POST /api/ingest`. |
| `exclude_routes` | `Optional[Sequence[str]]` | `("/up", "/healthz", "/favicon.ico")` | Paths or wildcard prefixes (`"/internal/*"`) skipped by HTTP capture. |
| `sanitize_fields` | `Optional[Sequence[str]]` | `("password", "token", ...)` | Header and JSON keys masked with `••••••••••••`. |

### `TracerNestHandler` (`logging.Handler`)

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `endpoint` | `Optional[str]` | `None` | Remote `POST /api/logs/ingest` URL (optional when `server` is supplied). |
| `api_key` | `str` | `""` | Collector API key sent via `x-tracernest-key`. |
| `service` | `str` | `"python"` | Service label attached to emitted records and tags. |
| `server` | `Optional[TracerNestApp]` | `None` | Optional in-process Zero-Port server for zero-hop logging. |
| `max_queue_size` | `int` | `1000` | Bounded queue capacity before non-blocking drop. |
| `batch_size` | `int` | `25` | Max log batch size per HTTP flush. |
| `flush_interval` | `float` | `1.0` | Seconds between periodic flushes. |
| `timeout` | `float` | `3.0` | HTTP request timeout in remote mode. |

---

## Mounted Zero-Port Endpoints

Every route mounts cleanly under `base_path` (default `/tracernest`):

- **UI Dashboard:** `GET /`, `/login`, `/setup`, `/decryption`, `/logs`, `/apis`, `/exclusions`, `/ttl`, `/settings`, `/alerts`, `/audit`, `/users` (`window.__TRACERNEST_BASE_PATH__` + sanitized `X-Forwarded-Prefix` support)
- **Authentication & RBAC:** `GET /api/auth/status`, `POST /api/auth/setup`, `POST /api/auth/login`, `POST /api/auth/logout`, `POST /api/auth/change-password`, `POST /api/auth/reset` (`403`), `GET /api/auth/me`
- **Telemetry & Runtime:** `GET /api/health` (`tracemalloc` + GC + thread counts), `GET /api/metrics`, `GET /api/runtime/metrics` (p50/p95/p99/max/mean latency + memory history), `GET /api/logs`, `DELETE /api/logs`, `GET /api/logs/export` (`json`, `ndjson`, formula-safe `csv`), `POST /api/logs/stream/ticket`, `GET /api/logs/stream` (SSE), `POST /api/logs/ingest`, `POST /api/ingest`
- **Operations & Security:** `/api/ttl*`, `/api/users*`, `/api/excluded-routes*`, `/api/alerts*`, `/api/audit`

---

## Security Controls & Zero-Dependency Packaging

- **Zero Runtime Dependencies & Zero `os.environ` Reads:** Safe for air-gapped containers and strict supply-chain scanners; configuration is passed explicitly into `TracerNestApp` and `TracerNestHandler`.
- **Password & Session Security:** Credentials hashed using `hashlib.pbkdf2_hmac("sha256", ..., 600000)` with 16-byte `secrets.token_hex` salts and verified via `hmac.compare_digest`. Sessions use `HttpOnly; SameSite=Lax` signed cookies (`tracernest_token`) with explicit logout revocation, idle/absolute timeouts, per-IP + per-account rate limiting, and `tokenVersion` invalidation.
- **Stdlib Wheel/Sdist Builder ([`build_dist.py`](../integrations/python/build_dist.py)):** Builds PEP 427/517 `.whl` and `.tar.gz` archives and verifies SHA-256 `RECORD` checksums without installing `pip`, `build`, or `twine`.

---

## Verification & Packaging Tests

```bash
cd integrations/python
python -m unittest discover -s tests -v

# Optional: build & verify wheel + sdist using Python stdlib only
python build_dist.py build --version 2.1.10
python build_dist.py verify
```
