<div align="center">

# TracerNest Logger — Python Integration (`integrations/python/`)

**Zero-Dependency, Zero-Port WSGI / ASGI / `http.server` Observability, Embedded Dashboard, RBAC & `logging.Handler` Telemetry for Python (`>= 3.9`).**

[![Python Version](https://img.shields.io/badge/python-%3E%3D3.9-3776AB.svg?style=flat-square)](pyproject.toml)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-10B981.svg?style=flat-square)](pyproject.toml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-10B981.svg?style=flat-square)](../../LICENSE)
[![OpenSSF Baseline](https://www.bestpractices.dev/projects/17647/baseline)](https://www.bestpractices.dev/projects/17647)

[**Full Python Guide**](../../docs/python.md) &bull; [**Main Repository**](https://github.com/ankit-kumar-khandelwal/tracernest-logger) &bull; [**Security Policy**](../../SECURITY.md)

</div>

---

## Capabilities

- **Zero-Port Architecture (WSGI, ASGI 3.0 & `http.server`):** Attach `TracerNestApp` directly to Flask, Django, Gunicorn, FastAPI, Starlette, Uvicorn, or Python's stdlib `ThreadingHTTPServer` to serve the bundled TracerNest dashboard (`dashboard.html`) and telemetry APIs on your existing port.
- **Zero External Dependencies & Zero `os.environ` Reads:** Built 100% with Python standard library modules (`dependencies = []`, explicit constructor arguments, and stdlib wheel/sdist packaging in `build_dist.py`).
- **RBAC & Hardened User Login Security:** Enforces `admin`, `operator`, `auditor`, and `viewer` permissions across all endpoints with 600,000-round PBKDF2-HMAC-SHA256 passwords, `HttpOnly; SameSite=Lax` cookie sessions, idle (`30m`) + absolute (`24h`) timeouts, logout/password-change revocation, and dual login throttling.
- **Production-Safe Defaults & Runtime Telemetry:** Bounded `5000`-log ring buffer, `64 KB` body capture limit, sensitive field masking (`••••••••••••`), W3C Trace Context extraction, `tracemalloc`/`gc` memory & latency percentiles (`/api/runtime/metrics`), live SSE log streaming, and formula-safe CSV export.

---

## Installation

```bash
pip install https://github.com/ankit-kumar-khandelwal/tracernest-logger/releases/download/integrations%2Fpython%2Fv2.1.11/tracernest_logger-2.1.11-py3-none-any.whl
```

_Or copy `tracernest_handler.py`, `tracernest_server.py`, and `dashboard.html` directly into your project._

---

## Quick Start

### Option A: Flask / Django (WSGI Zero-Port)

```python
import logging
from flask import Flask
from tracernest_server import TracerNestApp
from tracernest_handler import TracerNestHandler

app = Flask(__name__)
tracer = TracerNestApp(base_path="/tracernest")
logging.getLogger().addHandler(TracerNestHandler(service="orders-api", server=tracer))

app.wsgi_app = tracer.wsgi_middleware(app.wsgi_app)  # Dashboard live at /tracernest
```

### Option B: FastAPI / Starlette (ASGI 3.0 Zero-Port)

```python
from fastapi import FastAPI
from tracernest_server import TracerNestApp

tracer = TracerNestApp(base_path="/tracernest")
api = FastAPI()

app = tracer.asgi_middleware(api)  # Same Uvicorn port, zero extra ports
```

### Option C: Remote Shipper (`logging.Handler` -> `POST /api/logs/ingest`)

```python
import logging
from tracernest_handler import TracerNestHandler

handler = TracerNestHandler(
    endpoint="http://127.0.0.1:4321/tracernest-logger/api/logs/ingest",
    api_key="your-32-char-master-key",
    service="orders-worker",
)
logging.getLogger().addHandler(handler)
```

---

## Configuration Summary

| Parameter (`TracerNestApp`) | Default | Purpose |
| :--- | :--- | :--- |
| `base_path` | `"/tracernest"` | URL prefix for embedded dashboard & APIs |
| `buffer_size` | `5000` | Production-safe log ring-buffer capacity |
| `body_limit` | `65536` | Request/response body capture byte limit |
| `session_ttl_seconds` / `idle_timeout_seconds` | `86400` / `1800` | Absolute (24h) and sliding idle (30m) expiry |
| `exclude_routes` | `("/up", "/healthz", "/favicon.ico")` | Paths or wildcards excluded from capture |
| `sanitize_fields` | `("password", "token", ...)` | Header and JSON keys masked cleanly |
| `trust_proxy` | `False` | Enables `X-Forwarded-For` / `X-Forwarded-Prefix` parsing |

---

## Verification & Zero-Dependency Build

```bash
cd integrations/python
python -m unittest discover -s tests -v
python build_dist.py build --version 2.1.11
python build_dist.py verify
```

> See the complete WSGI/ASGI/HTTPServer examples, endpoint catalog, and security details in [`docs/python.md`](../../docs/python.md).
