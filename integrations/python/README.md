# TracerNest Logger — Python Zero-Port & `logging.Handler` Integration

Zero-dependency Python integration providing:
- **Zero-Port WSGI & ASGI Middleware + Embedded Dashboard (`TracerNestApp`)**: Mount the TracerNest SPA dashboard, RBAC authentication, live SSE stream, metrics, runtime memory telemetry, and non-blocking HTTP interception directly on your existing Flask, Django, FastAPI, Starlette, or `http.server` port—without opening extra ports or installing third-party dependencies.
- **Non-Blocking `logging.Handler` (`TracerNestHandler`)**: Forward Python stdlib logs either directly to an in-process `TracerNestApp` (`server=tracer`) or over HTTP batches to `POST /api/logs/ingest`.

## Installation

Install directly from the release wheel (or copy `tracernest_handler.py`, `tracernest_server.py`, and `dashboard.html` into your project):

```bash
pip install https://github.com/ankit-kumar-khandelwal/tracernest-logger/releases/download/integrations%2Fpython%2Fv2.1.8/tracernest_logger-2.1.8-py3-none-any.whl
```

## Quick Start (Zero-Port Architecture — Single Port)

### Flask / Django (WSGI)
```python
import logging
from tracernest_server import TracerNestApp
from tracernest_handler import TracerNestHandler

tracer = TracerNestApp(base_path="/tracernest")
logging.getLogger().addHandler(TracerNestHandler(service="orders-api", server=tracer))

# Wrap Flask / Django app on the same port (visit /tracernest):
app.wsgi_app = tracer.wsgi_middleware(app.wsgi_app)
```

### FastAPI / Starlette (ASGI)
```python
from tracernest_server import TracerNestApp

tracer = TracerNestApp(base_path="/tracernest")
app = tracer.asgi_middleware(app)  # Same Uvicorn/FastAPI port, zero extra ports
```

### Remote Ingest Mode (`logging.Handler` Only)
```python
import logging
from tracernest_handler import TracerNestHandler

handler = TracerNestHandler(
    endpoint="http://127.0.0.1:4321/tracernest-logger/api/logs/ingest",
    api_key="your-32-char-master-key",
    service="orders-api",
)
logging.getLogger().addHandler(handler)
```
