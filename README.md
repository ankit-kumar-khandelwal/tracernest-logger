<div align="center">

# TracerNest

### Stop guessing what's happening inside your backend. See it with TracerNest.

**Zero-dependency, Zero-Port self-hosted observability and operations dashboard for Node.js, Laravel PHP, Go, and Python backends — secured out of the box with complete Role-Based Access Control (RBAC) and hardened User Login Security.**

_Unified visibility into application logs, HTTP request/response payloads, live SSE streams, runtime memory diagnostics, retention policies, and audit trails — mounted directly inside your existing backend port with **0 runtime dependencies**._

<br />

[![npm version](https://img.shields.io/npm/v/tracernest-logger?style=flat-square)](https://www.npmjs.com/package/tracernest-logger)
[![npm downloads](https://img.shields.io/npm/dm/tracernest-logger?style=flat-square)](https://www.npmjs.com/package/tracernest-logger)
[![Socket Security](https://socket.dev/api/badge/npm/package/tracernest-logger)](https://socket.dev/npm/package/tracernest-logger)
[![OpenSSF Baseline](https://www.bestpractices.dev/projects/17647/baseline)](https://www.bestpractices.dev/projects/17647)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-10B981.svg?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-10B981.svg?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/package.json)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22.5.0-38BDF8.svg?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/package.json)
[![Laravel Version](https://img.shields.io/badge/laravel-13%20%7C%2012%20%7C%2011-FF2D20.svg?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/laravel.md)
[![Go Version](https://img.shields.io/badge/go-%3E%3D1.21-00ADD8.svg?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/go.md)
[![Python Version](https://img.shields.io/badge/python-%3E%3D3.9-3776AB.svg?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/python.md)
[![GitHub Stars](https://img.shields.io/github/stars/ankit-kumar-khandelwal/tracernest-logger?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/ankit-kumar-khandelwal/tracernest-logger?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/network/members)

[**npm Package**](https://www.npmjs.com/package/tracernest-logger) &bull; [**Go Integration**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/go.md) &bull; [**Python Integration**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/python.md) &bull; [**Laravel Guide**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/laravel.md) &bull; [**Documentation**](#documentation-architecture) &bull; [**Security**](#security--privacy)

</div>

---

## Supported Stacks & Zero-Port Matrix

Every first-party TracerNest runtime integration follows **strict zero-dependency** and **Zero-Port Architecture** principles, enforcing a production-safe **`5,000`-log default buffer/retention cap** and full **RBAC + User Login Security**:

| Platform / Stack | Zero-Port Dashboard & HTTP Middleware | Structured Logger Adapter | Runtime Dependencies | Persistence / Storage | Dedicated Guide |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Node.js (`>=22.5.0`)** (Express, Fastify, NestJS, Native `http`, ESM/CJS) | `tracer.middleware()`, `tracernestFastify()`, `TracerNestInterceptor`, `tracer.attach(server)` | `console`, `logStream()` (Morgan/Pino), `winstonTransport()` | **`0`** (`dependencies: {}`) | Encrypted SQLite WAL, MySQL, PostgreSQL/TimescaleDB + NDJSON Archiver | [Getting Started](docs/getting-started.md) · [Deployment](docs/DEPLOYMENT.md) |
| **Laravel PHP (`13 \| 12 \| 11`)** (FPM, Nginx, `artisan serve`, Octane) | `TracerNestMiddleware` (`terminate()`) + `TracerNestController` + session-lock-free `routes.php` | `TracerNestMonologHandler` (`Monolog 3`) | **`0`** (Zero `node_modules` in prod) | MySQL / SQLite / PostgreSQL (`config/database.php`) or remote HTTP | [Laravel Guide](docs/laravel.md) |
| **Go (`>=1.21`)** (`net/http`, `ServeMux`, Chi, Gin, Echo) | `tracernest.NewServer(...).Middleware(mux)` with `//go:embed dashboard.html` | `tn.SlogHandler()` / `tracernest.NewHandler()` (`log/slog.Handler`) | **`0`** (Go stdlib only) | In-process ring buffer (`5000` default) + W3C Trace Context | [Go Guide](docs/go.md) · [Go README](integrations/go/README.md) |
| **Python (`>=3.9`)** (Flask, Django, FastAPI, Starlette, `http.server`) | `TracerNestApp` (`wsgi_middleware`, `asgi_middleware`, `handle_request`) + bundled `dashboard.html` | `TracerNestHandler` (`logging.Handler`, in-process or HTTP batch) | **`0`** (`dependencies = []`) | In-process ring buffer (`5000` default) + W3C Trace Context | [Python Guide](docs/python.md) · [Python README](integrations/python/README.md) |

---

## Table of Contents

- [Supported Stacks & Zero-Port Matrix](#supported-stacks--zero-port-matrix)
- [30-Second Quick Starts (All Stacks)](#30-second-quick-starts-all-stacks)
  - [Node.js (Express / Fastify / NestJS / Winston & Morgan)](#nodejs-express--fastify--nestjs--winston--morgan)
  - [Laravel 13 / 12 / 11 (PHP 8.2+)](#laravel-13--12--11-php-82)
  - [Go (`integrations/go/v2`)](#go-integrationsgov2)
  - [Python (`integrations/python/`)](#python-integrationspython)
- [Why TracerNest & Zero-Port Architecture](#why-tracernest--zero-port-architecture)
- [Dashboard, RBAC & User Login Security](#dashboard-rbac--user-login-security)
- [Core Capabilities & Lifecycle](#core-capabilities--lifecycle)
- [Database Backends & Deployment](#database-backends--deployment)
- [Configuration & Default Safety Caps](#configuration--default-safety-caps)
- [Privacy-First Usage Telemetry](#privacy-first-usage-telemetry)
- [Security & Supply-Chain Verification](#security--supply-chain-verification)
- [Documentation Architecture](#documentation-architecture)
- [Versioning, Community & License](#versioning-community--license)

---

## 30-Second Quick Starts (All Stacks)

### Node.js (Express / Fastify / NestJS / Winston & Morgan)

```bash
npm install tracernest-logger
```

```typescript
import express from "express";
import { TracerNestLogger } from "tracernest-logger";

const app = express();
const tracer = new TracerNestLogger({
  path: "/tracernest",
  bufferSize: 5000,       // Production-safe default: 5000 logs
  maxPersistedLogs: 5000, // Production-safe default SQL retention cap
  telemetry: false,       // Opt-in privacy-first stats (disabled by default)
});

// Mount FIRST (before body parsers & app routes) — runs on the exact same port!
app.use(tracer.middleware());
app.use(express.json());
app.get("/api/users", (_req, res) => res.json({ status: "ok" }));

app.listen(3000, () => {
  console.log("App & Dashboard live at http://localhost:3000/tracernest");
});
```

<details>
<summary>Fastify, NestJS, Drop-In Loggers (Winston/Morgan/Pino), and W3C Trace Context / Runtime Monitor</summary>

```typescript
// Fastify (zero extra port)
import Fastify from "fastify";
import { TracerNestLogger, tracernestFastify } from "tracernest-logger";

const fastify = Fastify();
const tracer = new TracerNestLogger({ path: "/tracernest" });
fastify.register(tracernestFastify(tracer));
```

```typescript
// NestJS (zero extra port)
import { TracerNestLogger, TracerNestInterceptor, TracerNestMiddleware } from "tracernest-logger";

const tracer = new TracerNestLogger({ path: "/tracernest" });
app.useGlobalInterceptors(new TracerNestInterceptor(tracer));
```

```typescript
// Existing Winston / Morgan / Pino log streams
app.use(morgan("combined", { stream: tracer.logStream("info") }));
// Or Winston: new winston.transports.Stream({ stream: tracer.logStream() })
```

```typescript
// Full Trace Context, Streaming NDJSON Archival & V8 Runtime Monitor
const advanced = new TracerNestLogger({
  path: "/tracernest",
  traceContext: { enabled: true, baggage: { maxBytes: 8192 } },
  archive: { enabled: true, directory: "./logs/archive", interval: "daily", compression: "gzip", batchSize: 1000 },
  runtimeMonitor: { enabled: true, samplingIntervalMs: 2000 },
});
```

</details>

---

### Laravel 13 / 12 / 11 (PHP 8.2+)

```bash
# Method 1: Composer (Auto-Discovered ServiceProvider)
composer require tracernest/tracernest-logger

# Method 2: npm Automated Installer
npm install tracernest-logger
npx tracernest-install-laravel
```

Start your Laravel app (`php artisan serve`, FrankenPHP, Herd, or Nginx/PHP-FPM) and visit **`http://localhost:8000/tracernest`**:
- Runs completely inside your existing Laravel port with **zero extra background daemons** and **zero `node_modules` required in production**.
- Uses non-blocking `terminate()` middleware interception, `StartSession`-free API routes, instant `cli-server` SSE rollover, 2-second micro-cached `/api/metrics`/`/api/health`/`/api/runtime/metrics`, and strict `'unsafe-inline'`-free `script-src 'self' 'nonce-...'` + `/dashboard.css` loading (`v2.1.15`).
- _When upgrading an existing Laravel installation, run `npx tracernest-install-laravel --force` to refresh published controller, middleware, routes, and `resources/views/tracernest/dashboard.html` files (pass `--view=your_folder_name/file_name` to store the view in a custom folder under `resources/views/`)._

> Full setup, `.env` options table, Monolog 3 channel config, Octane tuning, and 35+ endpoint route catalog: [**`docs/laravel.md`**](docs/laravel.md).

---

### Go (`integrations/go/v2`)

```bash
go get github.com/ankit-kumar-khandelwal/tracernest-logger/integrations/go/v2@v2.1.15
```

```go
package main

import (
	"log/slog"
	"net/http"

	tracernest "github.com/ankit-kumar-khandelwal/tracernest-logger/integrations/go/v2"
)

func main() {
	tn := tracernest.NewServer(tracernest.ServerConfig{BasePath: "/tracernest"})
	h := tn.SlogHandler("billing-service")
	defer h.Close()

	slog.New(h).Info("service started", "version", tracernest.Version)

	mux := http.NewServeMux()
	mux.HandleFunc("/api/orders", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	// Dashboard at http://localhost:8080/tracernest + HTTP telemetry on port 8080
	_ = http.ListenAndServe(":8080", tn.Middleware(mux))
}
```

> Complete Zero-Port `net/http` & `ServeMux` guide, `slog` remote batch shipper, and `-race` test instructions: [**`docs/go.md`**](docs/go.md) · [**`integrations/go/README.md`**](integrations/go/README.md).

---

### Python (`integrations/python/`)

```bash
pip install https://github.com/ankit-kumar-khandelwal/tracernest-logger/releases/download/integrations%2Fpython%2Fv2.1.15/tracernest_logger-2.1.15-py3-none-any.whl
```

```python
import logging
from tracernest_server import TracerNestApp
from tracernest_handler import TracerNestHandler

tracer = TracerNestApp(base_path="/tracernest")
logging.getLogger().addHandler(TracerNestHandler(service="orders-api", server=tracer))

# WSGI (Flask / Django / Gunicorn):
app.wsgi_app = tracer.wsgi_middleware(app.wsgi_app)

# OR ASGI 3.0 (FastAPI / Starlette / Uvicorn):
# app = tracer.asgi_middleware(app)
```

> Complete Flask/Django WSGI, FastAPI/Starlette ASGI 3.0, stdlib `ThreadingHTTPServer`, remote `TracerNestHandler`, and stdlib packaging guide: [**`docs/python.md`**](docs/python.md) · [**`integrations/python/README.md`**](integrations/python/README.md).

---

### .NET / ASP.NET Core (`integrations/dotnet`)

Targets **.NET 8.0+**. Captures HTTP requests, exceptions, and `ILogger` output directly inside your ASP.NET Core pipeline, stores logs in SQLite with AES-256-GCM encrypted request/response bodies, and serves the live dashboard on your existing port.

#### 1. Install the NuGet Package

```bash
dotnet add package TracerNest.Logger
```

#### 2. Register & Mount in `Program.cs`

```csharp
var builder = WebApplication.CreateBuilder(args);

builder.Services.AddTracerNest(options =>
{
    options.BasePath = "/tracernest";
    options.DataDirectory = ".tracernest"; // relative to ContentRoot; add .tracernest/ to .gitignore
    options.EncryptionKey = builder.Configuration["TracerNest:EncryptionKey"]; // 16+ chars (optional; auto-generated in .master.key)
    options.ExcludePaths.Add("/health");
    options.ExcludePaths.Add("/api/payments/*");
});

var app = builder.Build();

// If behind Nginx / ALB / Cloudflare, place UseForwardedHeaders() BEFORE UseTracerNest()
app.UseTracerNest();   // Must be registered before endpoints you want to record
app.MapGet("/", () => "Hello");
app.MapTracerNest();   // Mounts dashboard & REST/SSE APIs at /tracernest
app.Run();
```

Run the app in `Development` and open **`http://localhost:<port>/tracernest`** to create the initial administrator account.

#### 3. Production Access (Closed by Default Outside `Development`)

Outside `Development`, `/tracernest` returns **`404 Not Found`** until you explicitly configure one of the following access controls:

```csharp
// Option A: ASP.NET Core authorization policy
app.MapTracerNest().RequireAuthorization("OpsTeam");

// Option B: Custom authorization callback
builder.Services.AddTracerNest(options =>
{
    options.Authorize = context => ValueTask.FromResult(context.User.IsInRole("ops"));
});

// Option C: Rely on TracerNest's built-in RBAC sign-in using configured initial admin credentials
builder.Services.AddTracerNest(options =>
{
    options.InitialAdminUsername = "admin";
    options.InitialAdminPassword = builder.Configuration["TracerNest:AdminPassword"];
    // To recover a lost password, set ResetInitialAdminPassword = true, restart once, then remove it.
});
```

#### 4. Key `TracerNestOptions` & `ILogger` Configuration

| Option | Default | Purpose |
|---|---|---|
| `BasePath` | `/tracernest` | Dashboard & API base path (non-root literal path) |
| `DataDirectory` | `.tracernest` | SQLite database & `.master.key` directory (relative to ContentRoot) |
| `EncryptionKey` | Auto-generated | 16+ char AES-256-GCM key for request/response bodies |
| `CaptureBodies` / `MaxBodyBytes` | `true` / `64 KB` | Capture redacted text bodies up to size limit |
| `CaptureLogs` | `true` | Capture `ILogger` output (note: `Console.WriteLine` is not captured) |
| `SlowRequestThreshold` | `500 ms` | Requests at/above threshold are tagged `slow` |
| `MaxPersistedLogs` | `5000` | Maximum SQLite rows before oldest entries are pruned |
| `TtlRules` / `DefaultTtl` | Debug `1h`, 2xx/3xx HTTP `24h` | Automated log retention & expiration |
| `ExcludePaths` | Empty | Paths skipped from capture (e.g. `/`, `/health`, `/pay/*`, `/internal/**`) |
| `SensitiveFields` / `SensitiveHeaders` / `RedactionPatterns` | Built-in lists | Additional fields, headers, and regexes to redact before storage |
| `IngestApiKey` | Master key | Key for `POST {BasePath}/api/logs/ingest` (`x-tracernest-key` or `Bearer`) |

Control `ILogger` capture verbosity in `appsettings.json` under the `TracerNest` provider key:

```json
{
  "Logging": {
    "TracerNest": {
      "LogLevel": {
        "Default": "Information"
      }
    }
  }
}
```

#### 5. Building & Testing from Source

```bash
cd integrations/dotnet
dotnet test TracerNest.sln
dotnet pack src/TracerNest.Logger/TracerNest.Logger.csproj -c Release -o nupkgs
```

> Full .NET 8 options reference, security notes, and Node.js parity details: [**`integrations/dotnet/README.md`**](integrations/dotnet/README.md).

---

## Why TracerNest & Zero-Port Architecture

Traditional observability tools either ship sensitive payloads to third-party SaaS vendors or force you to expose a secondary monitoring port (adding load-balancer target groups, firewall rules, and container port conflicts).

**TracerNest is embedded directly inside your application's HTTP pipeline on your existing port:**

```text
Incoming Request
       │
       ▼
┌────────────────────────────────────────────────────────────────────────┐
│              Host Application Server (Single Existing Port)            │
│                 (Node.js / Laravel PHP / Go / Python / .NET)           │
│                                                                        │
│                      Path / Prefix Check                               │
│                         ┌───────────┴───────────┐                      │
│                         ▼                       ▼                      │
│                    /tracernest               /api/*                    │
│             ┌─────────────────┐     ┌─────────────────────┐            │
│             │  Embedded SPA   │     │ Host App Handlers   │            │
│             │  RBAC Console   │     └──────────┬──────────┘            │
│             └────────▲────────┘                ▼                       │
│                      │              ┌─────────────────────┐            │
│                      │              │ Post-Response Hook  │            │
│                      │              │ & Redaction Engine  │            │
│                      │              └──────────┬──────────┘            │
│                      │                         ▼                       │
│                      │  SSE Stream  ┌─────────────────────┐            │
│                      └──────────────┤  Bounded Storage    │            │
│                                     │ (5,000 Default Cap) │            │
│                                     └─────────────────────┘            │
└────────────────────────────────────────────────────────────────────────┘
```

_(An optional standalone listener `npx tracernest-server --port 8001` / `tracer.listen(8001)` is also available when you want a dedicated central collector receiving `POST /api/logs/ingest` events across polyglot microservices.)_

---

## Dashboard, RBAC & User Login Security

TracerNest's embedded SPA dashboard works identically across Node.js, Laravel, Go, and Python—**protected end-to-end by full Role-Based Access Control (RBAC) and User Login Security**:

- **4 Built-In RBAC Roles:**
  - `admin` — Full control (`logs:*`, `users:manage`, `alerts:manage`, `ttl:manage`, `audit:read`, `system:manage`).
  - `operator` — Live stream, inspect, export, and manage TTL retention (`logs:read`, `logs:stream`, `logs:export`, `ttl:manage`).
  - `auditor` — Inspect logs, export compliance records, and inspect security audit trails (`logs:read`, `logs:export`, `audit:read`).
  - `viewer` — Read-only log & live stream visibility (`logs:read`, `logs:stream`).
- **Hardened User Login & Session Lifecycle (`v2.1.5+`):**
  - **HttpOnly Signed Cookies (`tracernest_token`):** Migrated cleanly away from browser `sessionStorage` to signed `HttpOnly; SameSite=Lax` cookies (`Secure` over HTTPS).
  - **Explicit Server-Side Revocation:** `POST /api/auth/logout` immediately revokes the active session JTI; changing passwords, modifying user roles, or deactivating accounts bumps `tokenVersion` and invalidates prior sessions (`401 Unauthorized`).
  - **Idle & Absolute Timeouts:** Enforces configurable idle inactivity limits (`1800s` / `30m` default) and absolute session expiry (`86400s` / `24h` default).
  - **Dual Login Rate Limiting:** Independent per-IP and per-account throttling defends against distributed brute-force attempts.
  - **CLI Admin Recovery (`npx tracernest-reset-admin`):** Supports `--clear` to reset all existing users & active sessions, custom `--username` / `--password` setup (even on empty user tables), or interactive recovery (`v2.1.12`).
  - **Responsive Full Inspect Log Modal (`v2.1.5`, closes [#71](https://github.com/ankit-kumar-khandelwal/tracernest-logger/issues/71)):** Adapts cleanly to compact viewport heights without overlapping tabs or clipped payload panels.
  - **Collapsible Sidebar & Custom Date Filters (`v2.1.15`):** Supports an icon-only left sidebar toggle (`#94`) alongside expanded time presets and a custom date filter popover (`#95`).

---

## Core Capabilities & Lifecycle

1. **Application & Request Telemetry:** Captures structured application logs, HTTP methods, routes, status codes, execution latencies, client/real IPs, headers, and request/response payloads with automatic circular reference safety and regex/key redaction (`••••••••••••`).
2. **Real-Time SSE Streaming & Exports:** Pushes live logs over Server-Sent Events (`POST /api/logs/stream/ticket` + `GET /api/logs/stream`) and exports JSON, NDJSON, or CSV (with spreadsheet formula neutralization).
3. **Health & Runtime Diagnostics:** Built-in `/api/health`, `/api/metrics`, and `/api/runtime/metrics` tracking heap/RSS memory, V8 event-loop / Go goroutines / Python GC stats, and latency percentiles (p50/p95/p99/max/mean).
4. **Automated TTL Retention & Archival:** Configure rule-based log expiration (`/api/ttl`), immediate manual purges, and compressed daily NDJSON archiving in Node.js.
5. **Security Audit Trail & Alerts:** Immutable operator audit logs (`/api/audit`) and TLS-enforced Email / Microsoft Teams alert dispatchers.

---

## Database Backends & Deployment

| Storage / Deployment Target | Configuration Highlights | Deep-Dive Guide |
| :--- | :--- | :--- |
| **SQLite WAL (Node.js Default)** | Zero-config `node:sqlite` encrypted storage in `dataDir` (`./.tracernest`) with `0600` `.master.key` persistence. | [`docs/configuration.md`](docs/configuration.md) |
| **MySQL / MariaDB** | Pass an existing `mysql2` pool or connection credentials (`dialect: "mysql"`); auto-migrates prior SQLite logs. | [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) |
| **PostgreSQL & TimescaleDB** | Zero-dependency `node:tls` Wire v3 client (`dialect: "postgres"`) with automated TimescaleDB hypertable chunking & retention policies. | [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) |
| **Docker & Helm / Kubernetes** | Production recipes in `deploy/docker/` and `deploy/helm/tracernest-logger/` (`v2.1.12`). Set a static 32+ char `masterKey`. | [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) |
| **Laravel Database Mode** | Zero-`node_modules` standalone PHP files (`config/tracernest.php`, `app/Http/...`, `routes/tracernest.php`). | [`docs/laravel.md`](docs/laravel.md) |

---

## Configuration & Default Safety Caps

All integrations enforce a **production-safe `5,000`-log default capacity cap** (`bufferSize` / `maxPersistedLogs` / `buffer_size` / `max_persisted_logs` / `BufferSize` / `buffer_size`) when no custom capacity is configured, plus `64 KB`–`512 KB` body caps so unexpected traffic spikes cannot exhaust memory.

> For all Node.js options (`masterKey`, `encryptionKey`, `sessionDurationSeconds`, `sessionIdleTimeoutSeconds`, `trustProxy`, `excludeRoutes`, `sensitiveHeaders`, `sensitiveFieldKeys`, `gracefulShutdown`, `archive`, `runtimeMonitor`), see [`docs/configuration.md`](docs/configuration.md).

---

## Privacy-First Usage Telemetry

TracerNest includes an optional, **strictly opt-in** usage telemetry client (disabled by default across Node.js and Laravel; absent from Python zero-env runtime):
- Collects **only** a random CSPRNG `installationId`, `packageVersion`, `runtimeVersion`, `framework`, `storageAdapter`, and `environment` — **never** application logs, HTTP paths, payloads, IPs, hostnames, or credentials.
- Set `telemetry: true` / `TRACERNEST_TELEMETRY=true` to opt in, or `telemetry: false` / `TRACERNEST_TELEMETRY=false` to disable silently.
- Supports instant remote erasure via `tracer.deleteTelemetryData()` / `TracerNestTelemetry::deleteRemoteData()`. See [`docs/telemetry.md`](docs/telemetry.md) and [`docs/privacy-policy.md`](docs/privacy-policy.md).

---

## Security & Supply-Chain Verification

- **AES-256-GCM Encrypted Payloads & Zero `node:net`:** Encrypts captured request/response bodies at rest and enforces `node:tls` (`rejectUnauthorized: true`) on remote DB/SMTP sockets.
- **Zero Runtime Dependencies (`0`):** Audited statically on [Socket.dev](https://socket.dev/npm/package/tracernest-logger), with minimal `networkAccess` / `filesystemAccess` boundaries (`socket.yml`), CodeQL hardening, and dependency-free ClusterFuzzLite harnesses ([`.clusterfuzzlite/README.md`](.clusterfuzzlite/README.md)).
- **Cryptographic Provenance & OpenSSF Posture:** Published via OIDC `npm publish --provenance`, OSSF Scorecard CI ([`.github/workflows/scorecard.yml`](.github/workflows/scorecard.yml)), OpenSSF Best Practices Baseline (`17647`), `SPDX-2.3` SBOM ([`sbom.spdx.json`](sbom.spdx.json)), `OpenVEX v0.2.0` ([`vex.json`](vex.json)), and STRIDE Threat Model ([`THREAT_MODEL.md`](THREAT_MODEL.md)).

<details>
<summary>Socket.dev Capability Matrix & Recommended <code>socket.yml</code> Override</summary>

| Capability | Modules | Architectural Safeguards |
| :--- | :--- | :--- |
| **`networkAccess`** | `logvault.ts`, `handler.ts`, `pg-client.ts`, `alert-dispatcher.ts`, `telemetry-client.ts` | Local `node:http` mount; TLS-verified PostgreSQL/SMTP (`node:tls`, zero `node:net`); SSRF-hardened HTTPS Teams webhooks; opt-in-only anonymous telemetry. |
| **`filesystemAccess`** | `sql-store.ts`, `install-laravel.ts`, `server.ts` | Encrypted SQLite WAL, `.sql` exports, and `0600` `.master.key` inside configured `dataDir`. |
| **`urlStrings`** | `assets/*.svg`, `constants.ts` | Air-gapped UI (`CSP default-src 'self'`) with static SVG namespace strings only. |

```yaml
# socket.yml
project:
  ignore:
    - package: "tracernest-logger"
      issue: "networkAccess"
      reason: "Self-hosted HTTP observability, TLS PostgreSQL client, and operator-configured SMTP/Teams alerting."
    - package: "tracernest-logger"
      issue: "filesystemAccess"
      reason: "Local SQLite WAL persistence, .sql backups, and 0600 .master.key storage inside configured dataDir."
```

</details>

---

## Documentation Architecture

| Category | Guide | Topics Covered |
| :--- | :--- | :--- |
| **Core & Node.js** | [**Introduction & Design Goals**](docs/introduction.md) | Problem context, design invariants, and core architecture |
| | [**Getting Started Guide**](docs/getting-started.md) | Express, Fastify, NestJS, native `node:http`, and CLI setup |
| | [**Configuration Reference**](docs/configuration.md) | Complete options catalog, retention, encryption, and proxies |
| | [**Application Logging**](docs/application-logging.md) | Console capture, Winston/Morgan/Pino adapters, ring buffer |
| | [**API Observability**](docs/api-observability.md) | HTTP request/response interception, circular safety, exclusions |
| | [**Health & Diagnostics**](docs/health-monitoring.md) | Dual-tier health probes, V8 runtime & latency monitoring |
| **Stack Integrations** | [**Go Integration Guide**](docs/go.md) | Zero-Port `net/http` middleware, `//go:embed` UI, `slog.Handler` |
| | [**Python Integration Guide**](docs/python.md) | Zero-Port WSGI (Flask/Django), ASGI 3.0 (FastAPI), `http.server`, `logging.Handler` |
| | [**Laravel 13/12/11 Guide**](docs/laravel.md) | Composer / Artisan setup, Monolog 3, Octane, 35+ route catalog |
| | [**ASP.NET Core Guide**](integrations/dotnet/README.md) | `ILogger` provider, request middleware, SQLite storage, production access |
| **Operations & Security** | [**Production Deployment**](docs/DEPLOYMENT.md) | Docker, Kubernetes/Helm, MySQL, PostgreSQL/TimescaleDB, Nginx |
| | [**Security & Privacy**](docs/security.md) | RBAC, session revocation, OSPS controls, and hardening checklist |
| | [**Architecture Overview**](ARCHITECTURE.md) & [**Deep Dive**](docs/architecture.md) | End-to-end pipeline, storage engine, and CI/CD topology |
| | [**Production Debugging**](docs/production-debugging.md), [**Upgrade**](docs/upgrade.md) & [**Troubleshooting**](docs/troubleshooting.md) | Incident playbooks, upgrades, and common operational fixes |
| | [**Telemetry Guide**](docs/telemetry.md) & [**Privacy Policy**](docs/privacy-policy.md) | Strictly opt-in collector schema and data erasure controls |

---

## Versioning, Community & License

- **Current Release:** **`2.1.15`** (Semantic Versioning — see [CHANGELOG.md](CHANGELOG.md) and [ROADMAP.md](ROADMAP.md))
- **Security & Governance:** [SECURITY.md](SECURITY.md) · [THREAT_MODEL.md](THREAT_MODEL.md) · [sbom.spdx.json](sbom.spdx.json) · [vex.json](vex.json) · [GOVERNANCE.md](GOVERNANCE.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [DCO](DCO) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) · [ACCESSIBILITY.md](ACCESSIBILITY.md)
- **Contact:** Maintainer (`ankit@tracernest.online`) · General (`info@tracernest.online`) · Support (`support@tracernest.online`) · Security (`security@tracernest.online`)
- **License:** [Apache License, Version 2.0](LICENSE)
