# TracerNest Logger Architecture

> **Package:** `tracernest-logger` (`v2.1.11`) · **License:** Apache-2.0 · **Runtime:** Node.js `>=22.5.0` (Zero Third-Party Runtime Dependencies)  
> **Quick Navigation:** [Overview & Design Invariants](#1-overview--design-invariants) · [System Topology](#2-system-topology) · [Initialization Lifecycle](#3-initialization-lifecycle) · [Core Ingestion & Tracing Pipeline](#4-core-ingestion--tracing-pipeline) · [Storage & Encryption Engine](#5-storage--encryption-engine) · [Security, RBAC & Anti-Abuse](#6-security-rbac--anti-abuse) · [Embedded Dashboard & Server](#7-embedded-dashboard--server) · [Alerting & Lifecycle Management](#8-alerting--lifecycle-management) · [Framework Adapters & Laravel Bridge](#9-framework-adapters--laravel-bridge) · [Opt-In Telemetry Collector](#10-opt-in-telemetry-collector) · [Deployment & Supply-Chain Security](#11-deployment--supply-chain-security)

---

## 1. Overview & Design Invariants

**TracerNest Logger** (`tracernest-logger`) is an embedded, self-hosted observability, HTTP tracing, console log interception, and incident response platform built directly onto Node.js built-in primitives (`node:http`, `node:https`, `node:tls`, `node:crypto`, `node:sqlite`, `node:fs`, `node:zlib`, `node:stream/promises`).

Three architectural invariants govern every subsystem in this repository:

1. **Zero Runtime Dependencies (`dependencies: {}`):** Both [`package.json`](package.json) and [`integrations/laravel/composer.json`](integrations/laravel/composer.json) enforce zero third-party runtime packages (`node >=22.5.0` for Node.js, `php >=8.1` for Laravel). Cryptographic operations, HTTP/TLS wire protocol clients (PostgreSQL Wire v3, SMTP TLS, Teams webhooks), regex evaluation, and SQLite persistence use standard runtime APIs only—eliminating transitive dependency supply-chain exposure.
2. **Host Application Non-Interference:** Telemetry ingestion, terminal interception, storage writes, archival, and alert dispatching wrap external I/O in defensive isolation and `.unref()`ed background timers so logging failures never block, crash, or keep a host event loop alive during exit.
3. **Privacy-First & Explicit Opt-In:** PII/secret redaction runs prior to ring-buffer insertion and SQL storage, usage telemetry is strictly **disabled by default** (`telemetry.enabled !== true`), and dashboard assets are self-contained (zero CDN calls).

---

## 2. System Topology

TracerNest operates either **embedded** inside the host Node.js application process (mounted on an Express, Fastify, NestJS, or `node:http` server) or **standalone** via [`src/bin/server.ts`](src/bin/server.ts), plus a PHP/Laravel bridge and an optional external Cloudflare Worker usage telemetry collector.

```mermaid
flowchart TD
    App["Host Application (Express / Fastify / NestJS / node:http)"]
    Stdout["stdout / stderr Streams"]
    HttpReq["Inbound HTTP Requests"]

    App --> Stdout
    App --> HttpReq

    subgraph Core ["TracerNestLogger Core Process"]
        TI["TerminalInterceptor (src/core/interceptor.ts)"]
        HL["HttpLogger (src/middleware/http-logger.ts)"]
        TC["TraceContextManager (src/core/trace-context.ts)"]
        SAN["Sanitizer + SafeRegex (src/security/)"]
        RB["RingBuffer (O(1) Circular Buffer)"]
        SM["StreamManager (SSE Broadcaster)"]
        TTL["TTLManager (Retention Sweeper)"]
        LA["LogArchiver (NDJSON Gzip Writer)"]
        RM["RuntimeMonitor (Heap and Loop Lag)"]
        AD["AlertDispatcher (SMTP / Teams TLS)"]
        SQL["SqlStore + FastCrypto (AES-256-GCM)"]
        HH["HttpHandler + RBAC + RateLimiter"]
        UI["Embedded Dashboard HTML (Air-Gapped CSP)"]
    end

    Stdout --> TI
    HttpReq --> HL
    HL --> TC
    TI --> SAN
    HL --> SAN
    SAN --> RB
    RB --> SM
    RB --> SQL
    SAN --> AD
    TTL --> RB
    TTL --> SQL
    TTL --> LA
    HH --> RB
    HH --> SQL
    HH --> SM
    HH --> RM
    HH --> UI
```

### Repository Component Map

| Layer | Primary Modules | Responsibility |
| :--- | :--- | :--- |
| **Public Entry** | [`src/index.ts`](src/index.ts), [`src/types.ts`](src/types.ts), [`src/constants.ts`](src/constants.ts) | Public API exports (`TracerNestLogger`, `TraceNest`, `LogVault`), middleware bindings, and configuration types. |
| **Core Engine** | [`src/core/logvault.ts`](src/core/logvault.ts), [`interceptor.ts`](src/core/interceptor.ts), [`ring-buffer.ts`](src/core/ring-buffer.ts), [`stream-manager.ts`](src/core/stream-manager.ts), [`trace-context.ts`](src/core/trace-context.ts), [`runtime-monitor.ts`](src/core/runtime-monitor.ts), [`ttl-manager.ts`](src/core/ttl-manager.ts), [`archiver.ts`](src/core/archiver.ts), [`audit.ts`](src/core/audit.ts), [`graceful-shutdown.ts`](src/core/graceful-shutdown.ts) | Lifecycle orchestration, terminal wrapping, circular memory buffering, SSE streaming, W3C trace context, V8/loop lag sampling, retention, NDJSON gzip archival, audit log cache, and shutdown orchestration. |
| **Middleware & HTTP** | [`src/middleware/http-logger.ts`](src/middleware/http-logger.ts), [`handler.ts`](src/middleware/handler.ts), [`fastify.ts`](src/middleware/fastify.ts), [`nestjs.ts`](src/middleware/nestjs.ts) | Request/response capture, dashboard API & routing, authentication/session endpoints, Fastify plugin, and NestJS interceptor/module. |
| **Security & Storage** | [`src/security/crypto.ts`](src/security/crypto.ts), [`fast-crypto.ts`](src/security/fast-crypto.ts), [`sql-store.ts`](src/security/sql-store.ts), [`pg-client.ts`](src/security/pg-client.ts), [`user-store.ts`](src/security/user-store.ts), [`rbac.ts`](src/security/rbac.ts), [`rate-limiter.ts`](src/security/rate-limiter.ts), [`sanitizer.ts`](src/security/sanitizer.ts), [`safe-regex.ts`](src/security/safe-regex.ts), [`client-ip.ts`](src/security/client-ip.ts) | Scrypt/HMAC/timing-safe auth, AES-256-GCM + HKDF encryption, SQLite/MySQL/PostgreSQL/TimescaleDB persistence, native Postgres Wire v3 TLS client, RBAC, bounded rate limiting, PII/XSS/ANSI sanitization, linear NFA regex matcher, and CIDR-aware IP extraction. |
| **Alerts & UI** | [`src/alerts/alert-dispatcher.ts`](src/alerts/alert-dispatcher.ts), [`src/ui/dashboard-html.ts`](src/ui/dashboard-html.ts) | Cooldown-throttled SMTP TLS & Teams webhook alerts (with host allowlists), self-contained air-gapped HTML/SVG dashboard renderer. |
| **CLI Binaries** | [`src/bin/server.ts`](src/bin/server.ts), [`reset-admin.ts`](src/bin/reset-admin.ts), [`install-laravel.ts`](src/bin/install-laravel.ts) | Standalone dashboard HTTP server, CLI admin password reset tool, and Laravel scaffold installer (`tracernest-*` and `tracenest-*` aliases). |
| **PHP Bridge** | [`integrations/laravel/`](integrations/laravel/) | Laravel 11–13 ServiceProvider, Monolog handler, HTTP middleware, controller, auto-installer, and static UI wrapper. |
| **Opt-In Collector** | [`cloudflare-telemetry/`](cloudflare-telemetry/) | Standalone Cloudflare Worker + Backblaze B2 S3 collector for privacy-preserving anonymous opt-in usage counts. |

---

## 3. Initialization Lifecycle

Instantiating `new TracerNestLogger(config)` (exported alongside legacy aliases `TraceNest` and `LogVault` in [`src/core/logvault.ts`](src/core/logvault.ts)) constructs the internal dependency graph in a deterministic bottom-up order:

```mermaid
flowchart LR
    C1["1. SqlStore (SQLite / MySQL / PostgreSQL)"] --> C2["2. RBACManager + UserStore"]
    C2 --> C3["3. AlertDispatcher + RingBuffer (loadPersistedLogs)"]
    C3 --> C4["4. StreamManager + AuditLogger + RateLimiter"]
    C4 --> C5["5. TTLManager + LogArchiver"]
    C5 --> C6["6. HttpLogger + TerminalInterceptor"]
    C6 --> C7["7. RuntimeMonitor + HttpHandler + GracefulShutdownManager"]
    C7 --> C8["8. TelemetryClient (no-op unless explicitly enabled)"]
```

Key initialization behaviors:
- **Persistent Historical Reload:** Before wiring live ingestion, `RingBuffer.loadPersistedLogs()` hydrates recent logs from `SqlStore` (`persistLogs !== false`) without re-persisting them.
- **Persistent Session Signing Secret:** If `config.secret` is omitted, `TracerNestLogger` retrieves or generates a cryptographically random signing secret stored inside `SqlStore`'s `system_meta` table so active sessions survive restarts while never relying on hardcoded defaults.
- **Standalone HTTP Mounting:** Calling `middleware()`, `handler()`, `fastifyPlugin()`, or `tracernestNest` attaches request interception and dashboard routing directly to an existing web server without binding an extra TCP port; `GracefulShutdownManager` hooks `SIGTERM`/`SIGINT` (`timeoutMs` default `5000`) to notify SSE streams, flush pending timers/writes, and close database pools cleanly.

---

## 4. Core Ingestion & Tracing Pipeline

```mermaid
sequenceDiagram
    participant Client as Caller / Runtime
    participant Ingest as TerminalInterceptor or HttpLogger
    participant Trace as TraceContextManager
    participant San as Sanitizer (Redaction)
    participant Buf as RingBuffer (Memory)
    participant DB as SqlStore (SQLite/MySQL/PG)
    participant SSE as StreamManager (Live UI)

    Client->>Ingest: Log line / HTTP Request+Response
    Ingest->>Trace: Extract or generate W3C traceparent / tracestate / baggage
    Trace-->>Ingest: TraceContext (traceId, spanId, parentSpanId)
    Ingest->>San: Strip ANSI, redact tokens/secrets/PANs
    San-->>Ingest: Sanitized LogEntry
    Ingest->>Buf: push(entry) [O(1) circular slot]
    Buf->>DB: Persist entry (if persistLogs = true)
    Ingest->>SSE: broadcast(entry) to filtered EventSource clients
```

### 4.1 Terminal & Structured Interception ([`src/core/interceptor.ts`](src/core/interceptor.ts))
- Wraps `process.stdout.write` and `process.stderr.write` while storing bound originals (`originalStdoutWrite`, `originalStderrWrite`).
- Maintains a re-entrancy guard (`isIntercepting`) so internal logger diagnostics or database warnings cannot trigger infinite recursive write loops, and catches any callback exceptions so the host application's stream write contract always succeeds.

### 4.2 HTTP Interception ([`src/middleware/http-logger.ts`](src/middleware/http-logger.ts))
- Captures request metadata, response status, duration, optional headers/bodies (bounded by `maxBodyBytes`, default `512 KB`), real client IP via `extractRealIp` / `extractClientIp`, and optional per-payload encryption (`FastCrypto`).
- Supports route exclusion rules (static `excludeRoutes` and persisted UI dynamic rules) and skips TracerNest's own `basePath` routes to avoid self-observation feedback loops.

### 4.3 W3C Distributed Tracing ([`src/core/trace-context.ts`](src/core/trace-context.ts))
- Validates and parses incoming `traceparent` headers matching W3C Trace Context (`00-<32hex>-<16hex>-<2hex>`), rejecting all-zero trace/span IDs and control characters (`/[\r\n\x00-\x1f\x7f]/`).
- Generates 16-byte (`traceId`) and 8-byte span IDs with `crypto.randomBytes`.
- Maintains context propagation across the synchronous/async execution boundary via `TraceContextManager`, automatically stripping sensitive baggage keys (such as `password`, `token`, `secret`, `api_key`, `cookie`, `cvv`, and user-configured `redactedKeys`) before propagating outbound headers (`injectTraceContextHeaders`).

### 4.4 RingBuffer ([`src/core/ring-buffer.ts`](src/core/ring-buffer.ts))
- Pre-allocates a fixed-capacity array (default `5000` slots) using modular `head`/`tail`/`count` pointers for **O(1)** overwrites with zero array-shift allocations.
- Tracks per-level counters (`debug`, `info`, `warn`, `error`) and a 60-second sliding timestamp window for live logs-per-second telemetry.
- Runs `RingBuffer.checkMemoryThreshold(capacity)` at construction, warning operators if estimated footprint (`capacity * 3072` bytes) exceeds `50,000` entries, `25%` of free RAM, or `15%` of total system RAM.

### 4.5 Live SSE Streaming ([`src/core/stream-manager.ts`](src/core/stream-manager.ts))
- Upgrades authenticated dashboard stream requests to `text/event-stream` with `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no` (anti-proxy buffering).
- Emits an initial `event: ready` handshake, filters outbound broadcasts per client (`levelFilter`, `searchFilter`), and transmits `.unref()`ed keepalive pings every `15,000 ms`.

### 4.6 Runtime Health Monitor ([`src/core/runtime-monitor.ts`](src/core/runtime-monitor.ts))
- Samples V8 heap usage via `process.memoryUsage()` every `samplingIntervalMs` (default `2000 ms`, floor `250 ms`) into a bounded ring history (default `60` samples).
- Measures event-loop lag using a `50 ms` `process.hrtime.bigint()` probe (`setTimeout` drift) over a `200`-sample window to compute `p50`, `p95`, `p99`, and `max` lag without requiring `node:v8` or `node:perf_hooks`.

---

## 5. Storage & Encryption Engine

### 5.1 Multi-Dialect `SqlStore` ([`src/security/sql-store.ts`](src/security/sql-store.ts))
All table names share a validated prefix (default `tracenest_`, strictly enforced against `/^[a-zA-Z0-9_]{1,32}$/`):
- `<prefix>users` — Salted Scrypt user credentials, roles, `token_version`, and `is_active` account status.
- `<prefix>sessions` — Persistent server-side session records (`id`, `user_id`, `token_version`, `last_activity_at`, `expires_at`, `revoked`) for explicit logout revocation and idle/absolute timeout enforcement.
- `<prefix>alert_configs` — AEAD-encrypted SMTP and Microsoft Teams channel credentials.
- `<prefix>audit_logs` — Administrative & authentication security events.
- `<prefix>system_meta` — Persistent key/value state (session signing secret, telemetry installation ID/secret metadata, dynamic excluded routes, TTL rules).
- `<prefix>logs` — Structured application/HTTP log entries and trace identifiers.

Supported persistence modes:
1. **SQLite (`dialect: 'sqlite'`, default):** Uses Node.js built-in `node:sqlite` (`DatabaseSync`) with optional `.sql` snapshot recovery/sync, plus automatic suppression of Node's experimental SQLite warning.
2. **MySQL (`dialect: 'mysql'`):** Uses the local SQLite/in-memory tier immediately at startup while initializing and migrating data asynchronously to the remote MySQL schema.
3. **PostgreSQL & TimescaleDB (`dialect: 'postgres'` / `'postgresql'`):** Supports both connection URLs (`postgres://`, `postgresql://`) and object configs, plus optional TimescaleDB hypertable configuration (`timeColumn` validated against `/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/`). When SQLite already contains data and Postgres/MySQL is selected, `SqlStore` supports automated asynchronous migration.

### 5.2 Zero-Dependency PostgreSQL Wire v3 Client ([`src/security/pg-client.ts`](src/security/pg-client.ts))
- Implements the PostgreSQL v3 binary frontend/backend wire protocol directly over `node:tls` (`PgPool`, `PgNativeConnection`, zero `node:net` runtime imports) without `pg` or `pg-native`.
- Supports `sslmode` negotiation, Scram/MD5/cleartext authentication frames (`createHash`, `createHmac`, `pbkdf2Sync`), connection pooling (`min`, `max`, `idleTimeoutMillis`, `connectionTimeoutMillis`), and parameterized queries.

### 5.3 AEAD Payload Encryption ([`src/security/fast-crypto.ts`](src/security/fast-crypto.ts))
Sensitive alert configurations and optional HTTP payload fields are encrypted using **`FastCrypto`**:
- **Algorithm:** Hardware-accelerated `aes-256-gcm` (`256`-bit key, `96`-bit / `12`-byte random IV, `16`-byte random salt, and GCM `authTag`).
- **Key Derivation:** Sub-microsecond `hkdfSync('sha256', masterKey, salt, 'tracenest-aead-v1', 32)` per encrypted record (with seamless read fallback to `'logvault-aead-v1'` for legacy records).
- **Master Key Resolution:** Loaded from `config.masterKey` or generated/persisted in `.master.key` inside the storage directory.

---

## 6. Security, RBAC & Anti-Abuse

TracerNest embeds defense-in-depth primitives under [`src/security/`](src/security/):

| Control | Implementation | Security Guarantee |
| :--- | :--- | :--- |
| **Password KDF & Server Sessions** | [`CryptoSecurity`](src/security/crypto.ts) & [`HttpHandler`](src/middleware/handler.ts) | Scrypt (`N=16384`, `r=8`, `p=1`, `maxmem=32 MiB`) with `16`-byte random salt (`scryptSync`), URL-safe base64 HMAC-SHA256 tokens carrying unique `jti`/`sid` claims verified against `<prefix>sessions`, `HttpOnly; SameSite=Lax` cookie transport (no browser `sessionStorage` tokens), explicit logout revocation, sliding idle + absolute timeouts (`401`), immediate revocation on password change/deactivation/role change, and `timingSafeEqual` verification. |
| **Role-Based Access Control** | [`RBACManager`](src/security/rbac.ts) | Enforces granular permissions (`logs:read`, `logs:stream`, `logs:clear`, `logs:export`, `users:manage`, `alerts:manage`, `ttl:manage`, `audit:read`, `system:manage`) across built-in roles (`admin`, `operator`, `auditor`, `viewer`) plus custom role overlays. |
| **Bounded Rate Limiting** | [`RateLimiter`](src/security/rate-limiter.ts) | Memory-bounded sliding map (`maxEntries` default `10,000`, `15 min` window, `5` attempts default, `128`-char key truncation, oldest-10% eviction + periodic cleanup) preventing brute-force login & map-OOM DoS. |
| **Linear-Time Pattern Engine** | [`SafeRegex`](src/security/safe-regex.ts) | Rejects unsafe/backtracking regex patterns and compiles user search/filter expressions into a **Thompson NFA** (`MAX_NFA_STATES = 1024`) without invoking `new RegExp(userInput)`, eliminating ReDoS (`CWE-1333`) and regex injection (`CWE-185`). |
| **Sanitization & Redaction** | [`Sanitizer`](src/security/sanitizer.ts) | Strips ANSI CSI escape sequences, HTML-escapes UI text, bounds input length (`512 KB`), and masks Bearer/JWT tokens, API keys (`sk-`, `ghp_`, `xox*`, `sk_live_`), sensitive JSON/query keys, and credit-card PANs (`13–19` digits). |
| **SVG / XSS Sanitization** | [`sanitizeSvg`](src/ui/dashboard-html.ts) | Decodes numeric/hex character entities before rejecting `<script>`, `<foreignObject>`, `<iframe/object/embed>`, `on*=` event handlers, `javascript:`/`vbscript:`/`data:` URIs, and `xlink:href`. |
| **Real Client IP Extraction** | [`client-ip.ts`](src/security/client-ip.ts) | Normalizes IPv4/IPv6/`::ffff:` addresses and validates `X-Forwarded-For` hops against explicit `trustProxy` policies (`boolean`, IP, CIDR subnet match, list, or predicate) to prevent header spoofing. |
| **Audit Trail** | [`AuditLogger`](src/core/audit.ts) | Records security-relevant actions (logins, RBAC/user edits, log exports/clears, TTL edits, graceful shutdowns) to both an in-memory cache (`maxCache = 1000`) and `SqlStore`. |

---

## 7. Embedded Dashboard & Server

The interactive operations UI ([`src/ui/dashboard-html.ts`](src/ui/dashboard-html.ts)) is compiled straight into TypeScript template strings (`npm run build:dashboard` also wraps a standalone Laravel copy into [`integrations/laravel/dashboard.html`](integrations/laravel/dashboard.html)):
- **Air-Gapped Delivery:** Zero external JavaScript frameworks, fonts, or stylesheets—works in disconnected VPCs and strict air-gapped environments.
- **Routing (`HttpHandler`):** Exposes API and UI routes under `basePath` (default `/logvault` when unconfigured, `/tracernest` or `/tracernest-logger` via options/CLI), supporting optional reverse-proxy `publicPath` / `apiPrefix` URL rewriting, short-lived one-time `streamTickets` for SSE authentication, and health probe endpoints (`/api/health`).

---

## 8. Alerting & Lifecycle Management

### 8.1 Retention (`TTLManager`) & Archival (`LogArchiver`)
- **[`TTLManager`](src/core/ttl-manager.ts):** Assigns `expiresAt` stamps using matching `TTLRule` rules (when no custom `rules` or `defaultTtlSeconds` are supplied, built-in presets expire `debug` logs after `3600s` and `http` `info` logs after `86400s`, leaving `warn`/`error` governed by explicit rules or `maxPersistedLogs`). Runs a `.unref()`ed sweep every `30,000 ms` across both `RingBuffer` and `SqlStore` and enforces `maxPersistedLogs` row caps.
- **[`LogArchiver`](src/core/archiver.ts):** Before deleting expired records, can stream batches (default `1000`) into `.ndjson.gz` (`node:zlib` gzip) or `.ndjson` files under `directory` (`./logs/archive`), verify file existence/size on disk (`verifyArchive !== false`), and only then purge archived rows.

### 8.2 Cooldown-Throttled Alerts ([`src/alerts/alert-dispatcher.ts`](src/alerts/alert-dispatcher.ts))
- Evaluates `error` and `warn` log entries asynchronously with a per-channel cooldown (`30,000 ms`) to prevent alert storms.
- Supports SMTP over TLS (`node:tls`) and Microsoft Teams/Power Platform webhooks validated strictly against exact domain/suffix allowlists (`webhook.office.com`, `.logic.azure.com`, `.powerplatform.com`, etc.).

### 8.3 Graceful Shutdown ([`src/core/graceful-shutdown.ts`](src/core/graceful-shutdown.ts))
- Binds `SIGTERM` and `SIGINT` once per instance, broadcasts an administrative SSE notice (`SERVER_GRACEFUL_SHUTDOWN`) so live dashboards render a reconnection banner, stops background timers (`TTLManager`, `LogArchiver`, `RuntimeMonitor`, `TelemetryClient`), closes HTTP servers & database pools within `timeoutMs` (`5000 ms`), and optionally runs `onShutdown`.

---

## 9. Framework Adapters & Laravel Bridge

```mermaid
flowchart LR
    Express["Express / Node http"] -->|vault.middleware| HttpLogger
    Fastify["Fastify"] -->|tracernestFastify Plugin| HttpLogger
    Nest["NestJS"] -->|TracerNestInterceptor / Module| HttpLogger
    Laravel["Laravel 11-13 (PHP >= 8.1)"] -->|TracerNestServiceProvider| LarCtrl["TracerNestController + MonologHandler"]
```

- **Fastify ([`src/middleware/fastify.ts`](src/middleware/fastify.ts)):** Hooks request/reply lifecycles using private `Symbol` metadata keys (`tracernest.startTime`, `tracernest.traceCtx`, `tracernest.resBody`) and optionally mounts the dashboard routes on the same Fastify instance.
- **NestJS ([`src/middleware/nestjs.ts`](src/middleware/nestjs.ts)):** Duck-types `ExecutionContext` and `CallHandler` cleanly with zero `@nestjs/common` or `rxjs` imports.
- **Laravel Bridge ([`integrations/laravel/`](integrations/laravel/)):** Auto-discovered via Composer (`TracerNest\TracerNestServiceProvider`), scaffolding `TracerNestController.php` (with session-lock-free routes, instant `cli-server` SSE rollover, and 2s micro-cached analytics), `TracerNestMiddleware.php` (non-blocking `terminate()` persistence), `TracerNestMonologHandler.php`, `TracerNestTelemetry.php`, `routes.php`, and the `php artisan tracernest:install` command.
- **Go Zero-Port Integration ([`integrations/go/`](integrations/go/)):** Zero-dependency `net/http` `Server.Middleware` with `//go:embed dashboard.html`, RBAC auth, SSE streaming, runtime `MemStats` monitor, and `log/slog.Handler` shipping on the host's single port.
- **Python Zero-Port Integration ([`integrations/python/`](integrations/python/)):** Zero-dependency `TracerNestApp` supporting WSGI (`wsgi_middleware`), ASGI 3.0 (`asgi_middleware`), `http.server` (`handle_request`), bundled `dashboard.html`, RBAC/SSE/runtime metrics, and stdlib `TracerNestHandler` (`logging.Handler`).

---

## 10. Opt-In Telemetry Collector

Usage telemetry is **strictly opt-in and disabled by default** ([`src/telemetry/telemetry-client.ts`](src/telemetry/telemetry-client.ts) and [`integrations/laravel/TracerNestTelemetry.php`](integrations/laravel/TracerNestTelemetry.php)). When explicitly enabled by an operator (`telemetry: { enabled: true }`), the client emits **only anonymous version/runtime/framework/adapter counts**—never logs, IPs, hostnames, PII, or credentials.

```mermaid
flowchart LR
    NodeClient["Node TelemetryClient (src/telemetry/telemetry-client.ts)"]
    PhpClient["Laravel TracerNestTelemetry (PHP)"]
    Edge["Cloudflare Worker (telemetry.tracernest.online)"]
    RL["Cloudflare Rate Limit + PoP Cache + Nonce"]
    B2["Private Backblaze B2 Bucket (S3 API + WebCrypto SigV4)"]

    NodeClient -->|HTTPS + X-TracerNest-Install-Secret| Edge
    PhpClient -->|HTTPS + X-TracerNest-Install-Secret| Edge
    Edge --> RL
    RL -->|"pending/ events + installations/ salted SHA-256 hash"| B2
    Edge -.->|"Cron Compaction (ETag If-Match, <=34 subrequests)"| B2
    Edge -.->|"Explicit Delete (ListObjectVersions + DeleteObjects)"| B2
```

Key collector guarantees ([`cloudflare-telemetry/src/worker.ts`](cloudflare-telemetry/src/worker.ts), [`b2-s3.ts`](cloudflare-telemetry/src/b2-s3.ts), [`diagnostics.ts`](cloudflare-telemetry/src/diagnostics.ts)):
- **Per-Installation Auth:** Each opting-in installation generates a local UUIDv4 ID and `256`-bit random secret (`X-TracerNest-Install-Secret`), stored server-side solely as a salted SHA-256 hash (`secretHash`) so an installation ID alone cannot forge heartbeats or delete another user's telemetry.
- **Free-Tier Resumable Compaction:** Cron tasks process partitioned `pending/` records in bounded, lease-locked batches (`<= 34` subrequests, concurrency `<= 4`), committing `ETag`/`If-Match`-protected monthly rollups across `16` hex shards (`0..f`) to fit within Cloudflare Workers' subrequest and `10 ms` CPU budgets.
- **True Erasure:** Data deletion calls Backblaze B2 `ListObjectVersions` + `DeleteObjects` with `<VersionId>` (RFC 1321 `Content-MD5`) and records `deletions/{id}.json` tombstones so retained historical versions are purged rather than merely hidden behind S3 delete markers.

---

## 11. Deployment & Supply-Chain Security

### Container & Kubernetes Topology
- **Docker ([`deploy/docker/Dockerfile`](deploy/docker/Dockerfile)):** Multi-stage build pinned to a digest-locked `node:22-alpine@sha256:...` base image, drops root privileges via a dedicated non-root `tracernest` system user, exposes port `4321`, mounts `/data` and `/logs/archive` volumes, and runs an embedded `/tracernest-logger/api/health` probe. Companion [`docker-compose.yml`](deploy/docker/docker-compose.yml) and [`docker-compose.sidecar.yml`](deploy/docker/docker-compose.sidecar.yml) support standalone and sidecar topologies.
- **Helm Chart ([`deploy/helm/tracernest-logger/`](deploy/helm/tracernest-logger/)):** Production Kubernetes chart templates for workload Deployment, Service, Ingress, PersistentVolumeClaims, Secrets/ConfigMaps, RBAC, and HPA.

### CI/CD & Supply-Chain Controls ([`.github/workflows/`](.github/workflows/))
| Workflow | Security & Verification Role |
| :--- | :--- |
| `dco.yml` | Enforces [Developer Certificate of Origin (DCO v1.1)](DCO) `Signed-off-by` sign-off on pull request commits. |
| `cflite.yml` | Runs dependency-free ClusterFuzzLite continuous fuzzing ([`.clusterfuzzlite/`](.clusterfuzzlite/) + [`fuzz/run-cflite.js`](fuzz/run-cflite.js)) on PRs/pushes/weekly schedules with SARIF reporting. |
| `pr-integeration.yml` | Compiles TypeScript (`npm run build`), runs the native `node --test` suite, and executes security/static checks on PRs. |
| `scorecard.yml` | Runs the OpenSSF Scorecard check and uploads SARIF results to GitHub Security. |
| `publish.yml` | Builds and publishes signed `tracernest-logger` releases to npm with provenance (`"provenance": true` in [`package.json`](package.json)). |
| `sync-github-packages.yml` | Mirrors published package artifacts to GitHub Packages. |

---

*For component-level configuration options, consult [`docs/configuration.md`](docs/configuration.md), [`docs/security.md`](docs/security.md), [`SECURITY.md`](SECURITY.md), [`THREAT_MODEL.md`](THREAT_MODEL.md), [`GOVERNANCE.md`](GOVERNANCE.md), and [`ROADMAP.md`](ROADMAP.md).*
