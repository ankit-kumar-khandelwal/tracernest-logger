"""
TracerNest Python logging.Handler (Zero External Dependencies)

Non-blocking, bounded-queue handler for Python stdlib `logging` (FastAPI,
Django, Flask, CLI workers) that forwards logs to a TracerNest server.

Usage:
    import logging
    from tracernest_handler import TracerNestHandler

    handler = TracerNestHandler(
        endpoint="http://127.0.0.1:4321/tracernest-logger/api/logs/ingest",
        api_key="your-32-char-master-key",
        service="orders-api",
    )
    logging.getLogger().addHandler(handler)
"""

from __future__ import annotations

import atexit
import json
import logging
import queue
import threading
import time
import urllib.request
from typing import TYPE_CHECKING, Any, Dict, List, Optional

if TYPE_CHECKING:
    from tracernest_server import TracerNestApp

__version__ = "2.1.11"
__all__ = ["TracerNestHandler", "__version__"]


class TracerNestHandler(logging.Handler):
    """Non-blocking Python logging handler backed by a bounded background queue."""

    def __init__(
        self,
        endpoint: Optional[str] = None,
        api_key: str = "",
        service: str = "python",
        max_queue_size: int = 1000,
        batch_size: int = 25,
        flush_interval: float = 1.0,
        timeout: float = 3.0,
        server: Optional["TracerNestApp"] = None,
    ) -> None:
        super().__init__()
        self.endpoint = (endpoint or "").rstrip("/")
        self.api_key = api_key
        self.service = service
        self.server = server
        self.batch_size = max(1, batch_size)
        self.flush_interval = max(0.1, flush_interval)
        self.timeout = timeout
        self._queue: queue.Queue[Optional[Dict[str, Any]]] = queue.Queue(maxsize=max_queue_size)
        self._stop_event = threading.Event()
        self._worker = threading.Thread(target=self._run, name="tracernest-shipper", daemon=True)
        self._worker.start()
        atexit.register(self.close)

    def emit(self, record: logging.LogRecord) -> None:
        try:
            payload: Dict[str, Any] = {
                "level": record.levelname.lower(),
                "source": self.service,
                "message": self.format(record) if self.formatter else record.getMessage(),
                "timestamp": int(record.created * 1000),
                "metadata": {
                    "logger": record.name,
                    "module": record.module,
                    "funcName": record.funcName,
                    "lineno": record.lineno,
                },
                "tags": ["python", self.service],
            }
            if record.exc_info and record.exc_text:
                payload["metadata"]["exception"] = record.exc_text
            try:
                self._queue.put_nowait(payload)
            except queue.Full:
                # Drop newest on saturation to protect host application memory.
                pass
        except Exception:
            self.handleError(record)

    def _run(self) -> None:
        batch: List[Dict[str, Any]] = []
        last_flush = time.monotonic()
        while not self._stop_event.is_set() or not self._queue.empty():
            try:
                item = self._queue.get(timeout=0.2)
                if item is None:
                    break
                batch.append(item)
            except queue.Empty:
                pass

            now = time.monotonic()
            if batch and (len(batch) >= self.batch_size or (now - last_flush) >= self.flush_interval):
                self._send_batch(batch)
                batch = []
                last_flush = now

        if batch:
            self._send_batch(batch)

    def _send_batch(self, batch: List[Dict[str, Any]]) -> None:
        if self.server is not None:
            for item in batch:
                try:
                    self.server.record_ingest(item)
                except Exception:
                    pass
            if not self.endpoint:
                return
        if not self.endpoint:
            return
        try:
            body = json.dumps({"logs": batch}).encode("utf-8")
            req = urllib.request.Request(
                self.endpoint,
                data=body,
                method="POST",
                headers={
                    "Content-Type": "application/json",
                    "x-tracernest-key": self.api_key,
                },
            )
            with urllib.request.urlopen(req, timeout=self.timeout):
                pass
        except Exception:
            # Fail silently so telemetry outages never impact the host service.
            pass

    def close(self) -> None:
        if not self._stop_event.is_set():
            self._stop_event.set()
            try:
                self._queue.put_nowait(None)
            except queue.Full:
                pass
            if self._worker.is_alive():
                self._worker.join(timeout=2.0)
        super().close()
