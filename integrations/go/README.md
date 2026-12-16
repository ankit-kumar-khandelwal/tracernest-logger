<div align="center">

# TracerNest Logger — Go Integration (`integrations/go/v2`)

**Zero-Dependency, Zero-Port HTTP Observability, Embedded Dashboard, RBAC & `log/slog.Handler` Telemetry for Go (`>= 1.21`).**

[![Go Version](https://img.shields.io/badge/go-%3E%3D1.21-00ADD8.svg?style=flat-square)](go.mod)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-10B981.svg?style=flat-square)](go.mod)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-10B981.svg?style=flat-square)](../../LICENSE)
[![OpenSSF Baseline](https://www.bestpractices.dev/projects/17647/baseline)](https://www.bestpractices.dev/projects/17647)

[**Full Go Guide**](../../docs/go.md) &bull; [**Main Repository**](https://github.com/ankit-kumar-khandelwal/tracernest-logger) &bull; [**Security Policy**](../../SECURITY.md)

</div>

---

## Capabilities

- **Zero-Port Architecture:** Mounts the embedded TracerNest SPA dashboard (`//go:embed dashboard.html`) and full REST/SSE telemetry suite on your existing `net/http` server port (`/tracernest`). No secondary port or sidecar process required.
- **Zero External Dependencies:** Uses only the Go standard library (`net/http`, `embed`, `log/slog`, `runtime`, `crypto/*`, `sync`). Zero third-party entries in `go.mod`.
- **RBAC & Hardened User Login Security:** Enforces `admin`, `operator`, `auditor`, and `viewer` permissions across every endpoint with salted iterated HMAC-SHA256 passwords, `HttpOnly; SameSite=Lax` cookie sessions, idle (`30m`) + absolute (`24h`) expiry, immediate logout/password-change token revocation, and dual login rate limiting.
- **Production-Safe Defaults:** Bounded in-memory ring buffer (`5000` logs default), `64 KB` body capture limit, automatic sensitive header/JSON masking (`••••••••••••`), W3C Trace Context (`traceparent` / `X-Request-Id`), linear Go RE2 regex filtering, and formula-safe CSV exports.
- **Live Runtime Diagnostics:** Tracks Go `runtime.MemStats`, goroutine counts, throughput, and p50/p95/p99/max request latency via `/api/runtime/metrics`.

---

## Installation

```bash
go get github.com/ankit-kumar-khandelwal/tracernest-logger/integrations/go/v2@v2.1.10
```

---

## Quick Start

### Option A: Zero-Port Single-Server Setup (`net/http` Middleware + `slog`)

```go
package main

import (
	"log/slog"
	"net/http"

	tracernest "github.com/ankit-kumar-khandelwal/tracernest-logger/integrations/go/v2"
)

func main() {
	tn := tracernest.NewServer(tracernest.ServerConfig{
		BasePath: "/tracernest", // Open http://localhost:8080/tracernest (zero extra ports)
		Title:    "Billing Service Telemetry",
	})

	slogHandler := tn.SlogHandler("billing-service")
	defer slogHandler.Close()

	logger := slog.New(slogHandler)
	logger.Info("service started", "version", tracernest.Version)

	mux := http.NewServeMux()
	mux.HandleFunc("/api/orders", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	_ = http.ListenAndServe(":8080", tn.Middleware(mux))
}
```

### Option B: Remote Shipper (`log/slog.Handler` -> `POST /api/logs/ingest`)

```go
h := tracernest.NewHandler(tracernest.Config{
	Endpoint: "http://127.0.0.1:4321/tracernest-logger/api/logs/ingest",
	APIKey:   "your-32-char-master-key",
	Service:  "billing-worker",
})
defer h.Close()

logger := slog.New(h)
logger.Info("invoice created", "invoiceId", "inv_123")
```

---

## Configuration Summary

| Option (`ServerConfig`) | Default | Purpose |
| :--- | :--- | :--- |
| `BasePath` | `"/tracernest"` | URL mount path for dashboard & APIs |
| `BufferSize` | `5000` | Production-safe log ring-buffer capacity |
| `BodyLimit` | `65536` | Request/response body capture byte cap |
| `SessionTTL` / `IdleTimeout` | `24h` / `30m` | Absolute and sliding session timeouts |
| `ExcludeRoutes` | `["/up", "/healthz", "/favicon.ico"]` | Routes excluded from HTTP interception |
| `SanitizeFields` | `["password", "token", ...]` | Headers and JSON keys masked cleanly |
| `TrustProxy` | `false` | Enables `X-Forwarded-For` / `X-Forwarded-Prefix` support |

---

## Verification

```bash
cd integrations/go
go mod verify
go vet ./...
go test -v -race ./...
```

> See the complete endpoint catalog, reverse-proxy guide, and security controls in [`docs/go.md`](../../docs/go.md).
