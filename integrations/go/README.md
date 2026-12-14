# TracerNest Logger — Go `slog` & Zero-Port Integration (`integrations/go/v2`)

Zero-dependency Go integration featuring:
- **Zero-Port HTTP Middleware & Embedded Dashboard**: Mount the full TracerNest SPA dashboard, RBAC auth, live SSE stream, metrics, runtime memory monitor, and non-blocking HTTP request/response interception directly on your existing Go `net/http` port (`tracernest.NewServer(...).Middleware(mux)`).
- **Non-Blocking `log/slog.Handler`**: Forward structured Go logs either directly into your in-process zero-port `Server` or remotely to `POST /api/logs/ingest`.

## Installation

```bash
go get github.com/ankit-kumar-khandelwal/tracernest-logger/integrations/go/v2@v2.1.8
```

## Quick Start (Zero-Port Architecture — Single Port)

```go
package main

import (
	"log/slog"
	"net/http"

	tracernest "github.com/ankit-kumar-khandelwal/tracernest-logger/integrations/go/v2"
)

func main() {
	tn := tracernest.NewServer(tracernest.ServerConfig{
		BasePath: "/tracernest", // Open http://localhost:8080/tracernest — zero extra ports!
	})

	logger := slog.New(tn.SlogHandler("billing-service"))
	logger.Info("service booted")

	mux := http.NewServeMux()
	mux.HandleFunc("/api/orders", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	_ = http.ListenAndServe(":8080", tn.Middleware(mux))
}
```

## Remote Ingest Mode (`slog.Handler` Only)

```go
h := tracernest.NewHandler(tracernest.Config{
	Endpoint: "http://127.0.0.1:4321/tracernest-logger/api/logs/ingest",
	APIKey:   "your-32-char-master-key",
	Service:  "billing-service",
})
defer h.Close()

logger := slog.New(h)
logger.Info("invoice created", "invoiceId", "inv_123")
```
