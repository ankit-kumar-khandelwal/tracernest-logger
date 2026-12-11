# TracerNest Logger — Python `logging.Handler` Integration

Zero-dependency, non-blocking `logging.Handler` for Python standard library `logging` (FastAPI, Django, Flask, CLI workers) that batches structured logs to TracerNest via `POST /api/logs/ingest`.

## Installation

Install from the release wheel or drop `tracernest_handler.py` directly into your project:

```bash
pip install https://github.com/ankit-kumar-khandelwal/tracernest-logger/releases/download/integrations%2Fpython%2Fv2.1.7/tracernest_logger-2.1.7-py3-none-any.whl
```

## Quick Start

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
