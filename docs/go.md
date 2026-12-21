# TracerNest for Go (`integrations/go/v2`)

**Zero-Port Observability, Embedded SPA Dashboard, HTTP Interception, RBAC & Structured `log/slog` Telemetry for Go (`>= 1.21`).**

> **Zero External Dependencies:** Uses strictly the Go standard library (`net/http`, `embed`, `log/slog`, `runtime`, `crypto/hmac`, `crypto/sha256`, `crypto/subtle`, `crypto/rand`, `sync`). Zero third-party packages in `go.mod`.

---

## Architecture Overview (Zero-Port Model)

In Go applications (`net/http`, Chi, Echo, Gin `WrapH`, Gorilla Mux, or `http.ServeMux`), TracerNest mounts directly inside your existing HTTP server port—**no secondary monitoring daemon or extra firewall port is required**:

```text
Incoming HTTP Request (e.g. :8080)
       │
       ▼
  tracernest.Server.Middleware(mux)
       │
       ├──► /tracernest & /tracernest/api/* ──► Embedded Dashboard UI (//go:embed)
       │                                        + RBAC Auth, SSE Live Stream, Metrics,
       │                                        + Runtime MemStats & Goroutine Monitor
       │
       └──► Application Routes (/api/*) ───────► Host Go HTTP Handler
                                                    │ (non-blocking post-response capture)
                                                    ▼
                                            Bounded Ring Buffer (default: 5,000 logs)
                                            + W3C Trace Context + Sensitive Data Masking
```

You can also ship `log/slog` structured logs directly into the in-process `Server` (`tn.SlogHandler(...)`) or forward logs over HTTP (`tracernest.NewHandler(Config{Endpoint: ...})`) when aggregating multiple Go microservices into a central collector.

---

## Installation

Install the Go v2 submodule tagged to match the TracerNest release (`v2.1.11`):

```bash
go get github.com/ankit-kumar-khandelwal/tracernest-logger/integrations/go/v2@v2.1.11
```

Verify the installed module version in code via `tracernest.Version` (`"2.1.11"`).

---

## Quick Start

### 1. Zero-Port Single-Server Setup (`net/http` Middleware + `slog`)

```go
package main

import (
	"log/slog"
	"net/http"

	tracernest "github.com/ankit-kumar-khandelwal/tracernest-logger/integrations/go/v2"
)

func main() {
	// Zero-Port TracerNest server (default BasePath: "/tracernest", BufferSize: 5000)
	tn := tracernest.NewServer(tracernest.ServerConfig{
		BasePath: "/tracernest",
		Title:    "Orders API Telemetry",
	})

	// Zero-hop in-process structured logger
	slogHandler := tn.SlogHandler("orders-service")
	defer slogHandler.Close()
	logger := slog.New(slogHandler)
	logger.Info("service booted", "version", tracernest.Version)

	mux := http.NewServeMux()
	mux.HandleFunc("/api/orders", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"created"}`))
	})

	// Serves both your Go API and http://localhost:8080/tracernest on port 8080
	_ = http.ListenAndServe(":8080", tn.Middleware(mux))
}
```

### 2. Reverse Proxy & Sub-Path Mounting

When running behind Nginx, Caddy, Traefik, or AWS ALB at a sub-path prefix, enable `TrustProxy` so TracerNest extracts real client IPs from `X-Forwarded-For` and reads sanitized `X-Forwarded-Prefix` headers for dashboard routing:

```go
tn := tracernest.NewServer(tracernest.ServerConfig{
	BasePath:   "/tracernest",
	TrustProxy: true,
	ExcludeRoutes: []string{
		"/up",
		"/healthz",
		"/metrics",
		"/internal/*",
	},
})
```

### 3. Using `Mount` on an `http.ServeMux`

```go
mux := http.NewServeMux()
handler := tn.Mount(mux, appRouter)
_ = http.ListenAndServe(":8080", handler)
```

### 4. Standalone Microservice Log Shipper (`slog.Handler` -> HTTP Ingest)

If you prefer forwarding logs from a worker or sidecar process to an existing TracerNest collector (Node.js, Laravel, Go, or Python):

```go
h := tracernest.NewHandler(tracernest.Config{
	Endpoint:      "http://127.0.0.1:4321/tracernest-logger/api/logs/ingest",
	APIKey:        "your-32-char-master-key",
	Service:       "billing-worker",
	MinLevel:      slog.LevelInfo,
	QueueCapacity: 1000,
	HTTPTimeout:   3 * time.Second,
})
defer h.Close()

logger := slog.New(h)
logger.Info("invoice settled", "invoiceId", "inv_9001")
```

When `QueueCapacity` saturates during a log burst or if the collector is unreachable, `Handler.Handle` drops newest records non-blockingly rather than stalling application goroutines.

---

## Configuration Reference

### `ServerConfig` (Zero-Port Server & Middleware)

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `BasePath` | `string` | `"/tracernest"` | URL prefix where the embedded dashboard and APIs mount on the host port. |
| `Title` | `string` | `"TracerNest-Logger Console"` | Display title shown in the dashboard UI. |
| `BufferSize` | `int` | `5000` | Production-safe bounded ring-buffer capacity for retained logs. |
| `BodyLimit` | `int` | `65536` | Maximum request/response body bytes captured per HTTP request (64 KB). |
| `APIKey` | `string` | CSPRNG hex | Key validated via `x-tracernest-key` / `x-api-key` for `/api/logs/ingest`. |
| `Secret` | `string` | CSPRNG hex | HMAC-SHA256 signing secret for `HttpOnly` session cookies and tokens. |
| `SessionTTL` | `time.Duration` | `24h` | Absolute session lifetime before forced re-authentication. |
| `IdleTimeout` | `time.Duration` | `30m` | Sliding idle session timeout enforced server-side. |
| `DisableSetupAPI` | `bool` | `false` | Disables web `POST /api/auth/setup` once provisioned or in locked deployments. |
| `HealthCheckDetailed` | `bool` | `false` | Exposes detailed runtime/memory info on unauthenticated health checks when `true`. |
| `TrustProxy` | `bool` | `false` | Trusts `X-Forwarded-For` and `X-Forwarded-Proto` when behind a reverse proxy. |
| `ExposeRootIngest` | `*bool` | `true` | Also exposes root `POST /api/logs/ingest` and `POST /api/ingest` aliases. |
| `ExcludeRoutes` | `[]string` | `["/up", "/healthz", "/favicon.ico"]` | Paths or wildcard suffixes (`"/internal/*"`) skipped by HTTP capture. |
| `SanitizeFields` | `[]string` | `["password", "token", ...]` | Header and JSON metadata keys masked with `••••••••••••`. |

### `Config` (`slog.Handler`)

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `Endpoint` | `string` | `""` | Remote `POST /api/logs/ingest` URL (optional when `Server` is attached). |
| `APIKey` | `string` | `""` | Collector API key sent via `x-tracernest-key`. |
| `Service` | `string` | `"go"` | Source/service identifier recorded on every log entry. |
| `Server` | `*Server` | `nil` | Optional in-process Zero-Port `Server` target (`tn.SlogHandler(...)`). |
| `MinLevel` | `slog.Level` | `slog.LevelInfo` | Minimum `slog` severity forwarded. |
| `QueueCapacity` | `int` | `1000` | Bounded channel depth before non-blocking drop on saturation. |
| `HTTPTimeout` | `time.Duration` | `3s` | Per-batch HTTP client timeout for remote ingest mode. |

---

## Mounted Zero-Port Endpoints

All endpoints are served under your configured `BasePath` (default `/tracernest`):

| Method | Sub-Path | Purpose | Auth / RBAC Role |
| :--- | :--- | :--- | :--- |
| `GET` | `/`, `/login`, `/setup`, `/logs`, `/settings`, `/users`, etc. | Embedded SPA dashboard (`//go:embed dashboard.html`) | Public |
| `GET` | `/api/auth/status` | Setup initialization state check | Public |
| `POST` | `/api/auth/setup` | First-time root administrator creation | Uninitialized only |
| `POST` | `/api/auth/login` | Credential verification + `HttpOnly` cookie session | Public (rate-limited) |
| `POST` | `/api/auth/logout` | Immediately revokes active session JTI & clears cookie | Authenticated |
| `POST` | `/api/auth/change-password` | Rotates password & invalidates prior `tokenVersion` | Authenticated |
| `GET` | `/api/auth/me` | Active operator profile and RBAC permissions | Authenticated |
| `GET` | `/api/health`, `/health` | Liveness + Go `runtime.MemStats` / goroutines / capacity | Public / Authenticated |
| `GET` | `/api/metrics` | Throughput, severity counters, heap usage, active SSE clients | `logs:read` |
| `GET` | `/api/runtime/metrics` | Live Go `MemStats`, goroutine count & p50/p95/p99 latency stats | `logs:read` |
| `GET` | `/api/logs` | Search/filter (`search`, `isRegex` RE2, `level`, `source`, `traceId`, pagination) | `logs:read` |
| `DELETE` | `/api/logs` | Clear log ring buffer (recorded in audit log) | `logs:clear` |
| `GET` | `/api/logs/export` | Download logs as JSON, NDJSON, or formula-safe CSV | `logs:export` |
| `POST` | `/api/logs/stream/ticket` | Single-use 15s SSE ticket | `logs:stream` |
| `GET` | `/api/logs/stream` | Real-time Server-Sent Events (`http.Flusher`) log stream | `logs:stream` |
| `POST` | `/api/logs/ingest`, `/api/ingest` | JSON single/batch log ingestion | `x-tracernest-key` / Auth |
| `GET/POST/DELETE` | `/api/ttl*`, `/api/users*`, `/api/excluded-routes*`, `/api/alerts*`, `/api/audit` | Retention rules, RBAC user lifecycle, dynamic exclusions, alerts & security audit trail | Role-gated (`ttl:manage`, `users:manage`, `alerts:manage`, `audit:read`) |

---

## Security Controls & Guarantees

- **RBAC Enforcement:** Every authenticated route enforces `admin`, `operator`, `auditor`, or `viewer` permissions.
- **Session Hardening:** Signed HMAC-SHA256 `HttpOnly; SameSite=Lax` cookies (`tracernest_token`), explicit `revokedTokens` tracking on logout, `tokenVersion` invalidation on password/role/active updates, plus idle (`30m`) and absolute (`24h`) expiration.
- **Data Protection:** Request headers (`authorization`, `cookie`, `x-api-key`, `x-tracernest-key`) and configured JSON fields are masked with `••••••••••••` before storage; CSV exports neutralize leading `=`, `+`, `-`, `@`, `\t`, `\r` cells.
- **Concurrency & ReDoS Safety:** Lock-guarded state with value-copied user snapshots (`-race` verified) and Go RE2 linear-time regex evaluation capped at 256 characters.

---

## Verification & Testing

Run module verification, static analysis, and the full test suite inside `integrations/go`:

```bash
cd integrations/go
go mod verify
go vet ./...
go test -v -race ./...
```
