# TracerNest Logger Threat Model

> **Package:** `tracernest-logger` (`v2.1.10`) · **License:** Apache-2.0 · **Scope:** Node.js Core, Storage & Crypto Engine, Embedded UI, Laravel Bridge, Opt-In Telemetry Collector, Container/CI Supply Chain  
> **Related Security Docs:** [`SECURITY.md`](SECURITY.md) · [`docs/security.md`](docs/security.md) · [`vex.json`](vex.json) · [`sbom.spdx.json`](sbom.spdx.json) · [`ARCHITECTURE.md`](ARCHITECTURE.md) · [`.clusterfuzzlite/README.md`](.clusterfuzzlite/README.md)

---

## 1. Executive Summary & Security Objectives

**TracerNest Logger** executes in-process inside host Node.js (or Laravel PHP) applications and handles high-sensitivity operational data—HTTP headers, request/response bodies, stack traces, user accounts, database credentials, and alert channel secrets. Compromising the logger compromises confidentiality of host traffic, availability of the host event loop, or administrative access to application telemetry.

This threat model catalogs **system assets**, **trust boundaries**, **STRIDE threats**, **code-level mitigations**, **automated verification coverage**, and **residual operator responsibilities** directly verified against the codebase.

---

## 2. Critical Assets

| Asset ID | Asset | Location / Storage | Confidentiality / Integrity Impact if Compromised |
| :--- | :--- | :--- | :--- |
| **A1** | Host HTTP payloads, headers, terminal logs, trace baggage | `RingBuffer`, `SqlStore` (`logs`), SSE streams, `.ndjson.gz` archives | Leakage of user credentials, session tokens, PII, or payment PANs. |
| **A2** | Master encryption key & HMAC session signing secret | Explicit `config.masterKey`/`secret`, or `.master.key` / `system_meta` | Forged admin session JWTs or offline decryption of alert configs and encrypted HTTP bodies. |
| **A3** | Dashboard user accounts, RBAC roles, `tokenVersion`, `sessions` | `SqlStore` (`users`, `sessions` tables) / Laravel `tracenest_users` | Unauthorized privilege escalation (`users:manage`, `logs:clear`, `alerts:manage`) or session replay. |
| **A4** | Alert channel credentials (SMTP password, Teams webhook URL) | `SqlStore` (`alert_configs`, AES-256-GCM encrypted) | Email/webhook spoofing, credential theft, or internal SSRF pivoting. |
| **A5** | Host application process availability (CPU, memory, event loop) | Host Node.js / PHP runtime | Process OOM crash, event-loop stall (ReDoS), or unhandled stream exceptions. |
| **A6** | Security audit trail | `AuditLogger`, `SqlStore` (`audit_logs`) | Repudiation or masking of unauthorized access and destructive actions. |
| **A7** | Telemetry collector integrity & installation credentials | Opt-in client (`system_meta`), Cloudflare Worker + private Backblaze B2 bucket | Quota exhaustion, fabricated counts, unauthorized deletion, or storage bill spikes. |
| **A8** | Package & CI/CD supply chain | npm tarball (`tracernest-logger`), `.github/workflows/`, `dependencies: {}` | Malicious dependency injection or compromised release artifacts. |

---

## 3. Architecture & Trust Boundaries

```mermaid
flowchart LR
    Ext["Untrusted Internet / API Clients"]
    Proxy["Reverse Proxy (Nginx / Cloudflare / ALB)"]
    Op["Authenticated Operator Browser"]

    subgraph TB_Host ["TB1-TB3: Host Application Process (Node.js >= 22.5)"]
        HL["HttpLogger (Body Bound + Sanitizer + TraceContext)"]
        HH["HttpHandler (RBAC + RateLimiter + CSP + SafeRegex)"]
        TI["TerminalInterceptor (Re-entrancy Guard + Redact)"]
        DBLocal["SqlStore (node:sqlite / FastCrypto AEAD)"]
        Arch["LogArchiver (.ndjson.gz)"]
    end

    subgraph TB_External ["TB4-TB5: Databases, Alerts & Optional Collector"]
        RemoteDB["MySQL / PostgreSQL (node:tls Wire v3)"]
        Alerts["SMTP TLS / Microsoft Teams Webhook"]
        Worker["Cloudflare Worker (telemetry.tracernest.online)"]
        B2["Private Backblaze B2 Bucket (SigV4 + Versioning)"]
    end

    Ext -->|"TB1: Untrusted HTTP & Headers"| Proxy
    Proxy -->|"TB1: X-Forwarded-For"| HL
    Op -->|"TB2: Auth, Queries, SSE, Exports"| HH
    HL -->|"TB3: In-Process Sanitization"| TI
    HH --> DBLocal
    HL --> DBLocal
    DBLocal --> Arch
    DBLocal -->|"TB4: TLS DB Auth"| RemoteDB
    HH -->|"TB5: SSRF / CRLF Guards"| Alerts
    TB_Host -.->|"TB5: Explicit Opt-In Only (Zero PII/Logs)"| Worker
    Worker --> B2
```

### Trust Boundary Summary
- **TB1 — Network Edge to `HttpLogger` / `HttpHandler`:** Untrusted HTTP methods, URLs, query parameters, forwarding headers (`X-Forwarded-For`, `CF-Connecting-IP`), W3C tracing headers (`traceparent`, `tracestate`, `baggage`), and arbitrarily large/malformed request streams.
- **TB2 — Browser / Dashboard Operator to Control Plane:** Login attempts, session tokens/cookies, single-use SSE tickets, regex search patterns, dynamic route filters, SVG logos, and CSV/NDJSON exports.
- **TB3 — Host Application Streams to `TerminalInterceptor`:** Arbitrary `stdout`/`stderr` writes, circular ORM objects, deep JSON payloads, `__proto__` payloads, and ANSI escape sequences.
- **TB4 — Persistence Layer (`SqlStore` & `PgPool`):** Local SQLite `.master.key`/WAL files, SQL export files, table prefix/TimeScale column identifiers, and remote PostgreSQL (`node:tls` Wire v3) / MySQL authentication.
- **TB5 — Outbound Alert & Telemetry Egress:** Operator-supplied SMTP hosts/headers and Teams webhooks (`AlertDispatcher`), plus opt-in anonymous adoption pings (`TelemetryClient` -> Cloudflare Worker -> Backblaze B2).
- **TB6 — PHP/Laravel Bridge (`integrations/laravel/`):** Laravel middleware, controller endpoints, Monolog handler, and installer operating alongside host PHP apps.
- **TB7 — Build, Repository & Distribution Pipeline:** Contributor PRs, GitHub Actions, ClusterFuzzLite harnesses, Docker runtime images, and npm package publishing.

---

## 4. STRIDE Threat Analysis & Code Controls

### 4.1 Spoofing (`S`)

| Threat | Attack Vector | Implemented Mitigation | Source Location |
| :--- | :--- | :--- | :--- |
| **Proxy IP Spoofing (Rate-Limit Bypass)** | Attacker sends forged `X-Forwarded-For: 1.2.3.4` headers directly or behind proxies. | Defaults to TCP socket peer (`trustProxy: false`). When `trustProxy` is set (IP, CIDR, `'loopback'`, `'private'`, or predicate), walks `X-Forwarded-For` right-to-left from trusted proxies only. | [`src/security/client-ip.ts`](src/security/client-ip.ts) |
| **Brute-Force / Credential Stuffing** | Automated guesses against `/api/auth/login`. | Dual-key `RateLimiter` (`login:ip:<ip>` and `login:user:<user>`, default `5` attempts / `15 min` window, memory-capped at `10,000` entries). | [`src/security/rate-limiter.ts`](src/security/rate-limiter.ts), [`src/middleware/handler.ts`](src/middleware/handler.ts) |
| **Timing Side-Channel on Passwords / Keys** | Measuring string compare latency on password hashes, JWT signatures, or API keys. | Native `crypto.timingSafeEqual` for Scrypt hashes (`N=16384, r=8, p=1`), HMAC signatures, and zero-padded equal-length string comparisons (`constantTimeEqual`). | [`src/security/crypto.ts`](src/security/crypto.ts) |
| **Session Reuse / Token Leakage** | Stealing tokens from proxy URL logs or replaying tokens after role downgrade/deletion. | Rejects `?token=` query params (`SEC-01`); SSE uses single-use `15s` `streamTickets`; `authenticateRequest` checks live DB user existence, role, and `tokenVersion` (`SEC-02`). | [`src/middleware/handler.ts`](src/middleware/handler.ts) |
| **Unattended First-Time Admin Setup** | External attacker hits `/api/auth/setup` before an operator creates the first admin. | Supports `initialAdmin` pre-provisioning and `disableSetupApi: true` returning `403` on setup routes. | [`src/middleware/handler.ts`](src/middleware/handler.ts) |
| **Telemetry Record Hijacking / Deletion** | Forging heartbeats or deleting another user's telemetry UUID. | Per-installation `256`-bit credential (`X-TracerNest-Install-Secret`) stored server-side solely as a salted SHA-256 `secretHash`; deletion also supports admin token or versioned purge. | [`src/telemetry/telemetry-client.ts`](src/telemetry/telemetry-client.ts), [`cloudflare-telemetry/src/worker.ts`](cloudflare-telemetry/src/worker.ts) |

### 4.2 Tampering (`T`)

| Threat | Attack Vector | Implemented Mitigation | Source Location |
| :--- | :--- | :--- | :--- |
| **SQL / Identifier Injection** | Malicious `tablePrefix` or TimescaleDB `timeColumn` in configuration; crafted values in `.sql` sync/restore. | Strict regex validation (`tablePrefix`: `/^[a-zA-Z0-9_]{1,32}$/`, `timeColumn`: `/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/`), parameterized queries (`?` / `$1..$n`), and safe SQLite restore. | [`src/security/sql-store.ts`](src/security/sql-store.ts), [`src/security/pg-client.ts`](src/security/pg-client.ts) |
| **Prototype Pollution (`CWE-1321`)** | Request JSON bodies or W3C `baggage` headers containing `__proto__`, `constructor`, or `prototype`. | `HttpLogger.sanitizeObject` and `TraceContextManager.parseBaggage` explicitly filter/skip `__proto__`, `constructor`, and `prototype` property keys. | [`src/middleware/http-logger.ts`](src/middleware/http-logger.ts), [`src/core/trace-context.ts`](src/core/trace-context.ts) |
| **Ciphertext Manipulation** | Modifying stored encrypted alert settings or HTTP payloads at rest. | `FastCrypto` uses `aes-256-gcm` with `hkdfSync('sha256', masterKey, salt, 'tracenest-aead-v1', 32)` and verifies the 128-bit GCM `authTag` on decryption. | [`src/security/fast-crypto.ts`](src/security/fast-crypto.ts) |
| **SMTP Header / Body Injection** | CRLF sequences or bare `.` lines inside alert metadata. | `AlertDispatcher.sendEmail` rejects `[\r\n]` across `host`, `from`, `subject`, `to`, rejects `[<>"]` in recipients, and applies RFC 5321 dot-stuffing. | [`src/alerts/alert-dispatcher.ts`](src/alerts/alert-dispatcher.ts) |
| **W3C Trace Header / Log Injection** | Control bytes (`\r`, `\n`, `\x00-\x1f`, `\x7f`) or `0000...` IDs inside `traceparent`/`tracestate`/`baggage`. | `TraceContextManager` rejects control characters, rejects `ff` version and all-zero `traceId`/`spanId`, caps `tracestate` (`512` chars / `32` members) and `baggage` (`8192` bytes / `64` items). | [`src/core/trace-context.ts`](src/core/trace-context.ts) |
| **Collector Rollup Lost Updates / Replay** | Replayed telemetry requests or concurrent cron writes overwriting Backblaze B2 rollups. | Timestamp freshness checks + bounded per-installation/PoP nonces; partitioned `pending/` writes; lease-locked compaction with `ETag` `If-Match` optimistic concurrency. | [`cloudflare-telemetry/src/worker.ts`](cloudflare-telemetry/src/worker.ts), [`cloudflare-telemetry/src/b2-s3.ts`](cloudflare-telemetry/src/b2-s3.ts) |

### 4.3 Repudiation (`R`)

| Threat | Attack Vector | Implemented Mitigation | Source Location |
| :--- | :--- | :--- | :--- |
| **Silent Admin / Security Actions** | Clearing logs, altering RBAC roles, modifying TTL/excluded routes, or exporting logs without trace. | `AuditLogger` logs authentication, RBAC/user edits, log exports/clears, excluded route changes, and `SERVER_GRACEFUL_SHUTDOWN` to `SqlStore` (`audit_logs`) and a bounded cache (`1000`). | [`src/core/audit.ts`](src/core/audit.ts), [`src/middleware/handler.ts`](src/middleware/handler.ts) |
| **Unattributed Repository Commits** | Submitting uncertified code changes. | [DCO v1.1](DCO) enforced via [`.github/workflows/dco.yml`](.github/workflows/dco.yml) (on `pull_request` and `push` to `main`/`developer`) and optional [`.githooks/commit-msg`](.githooks/commit-msg). | [`DCO`](DCO), [`.github/workflows/dco.yml`](.github/workflows/dco.yml) |

### 4.4 Information Disclosure (`I`)

| Threat | Attack Vector | Implemented Mitigation | Source Location |
| :--- | :--- | :--- | :--- |
| **Secrets Persisting in Logs & URLs** | JWTs, `Bearer` headers, `sk-`/`ghp_`/`xox*`/`sk_live_` keys, query params (`?token=`, `?apiKey=`), or credit card numbers captured in logs. | `Sanitizer.redactSensitive()` (ANSI-stripped, bounded `512 KiB`), `HttpLogger.sanitizeHeaders()` / `sanitizeUrl()` (`SEC-07`), `sanitizeObject()`, and `TraceContextManager` sensitive baggage redaction. | [`src/security/sanitizer.ts`](src/security/sanitizer.ts), [`src/middleware/http-logger.ts`](src/middleware/http-logger.ts), [`src/core/trace-context.ts`](src/core/trace-context.ts) |
| **Plaintext Body Exposure in RAM / SQL** | Core dumps or DB dumps exposing captured HTTP bodies. | Setting `encryptionKey` (or `encryptPayloads: true`) encrypts request/response bodies via `FastCrypto` prior to `RingBuffer` insertion, SSE broadcast, and SQL persistence; explicit decryption requires `logs:read`. | [`src/middleware/http-logger.ts`](src/middleware/http-logger.ts), [`src/middleware/handler.ts`](src/middleware/handler.ts) |
| **Master Key Co-Located in DB** | Reading SQLite database or `.sql` backup exposing the AES key. | `SqlStore` isolates `.master.key` outside database tables (`config.masterKey` preferred for prod). | [`src/security/sql-store.ts`](src/security/sql-store.ts) |
| **Unauthenticated Host Fingerprinting** | Scraping PID, Node version, heap/RSS, or DB dialect via `/api/health`. | Public `/api/health` returns minimal status/uptime unless authenticated or `healthCheck: 'detailed'` (`SEC-05`). | [`src/middleware/handler.ts`](src/middleware/handler.ts) |
| **Unwanted Telemetry Egress** | Silent background phone-home or soft-deleted records left in object storage versions. | Disabled by default (`telemetry !== true`); collects only anonymous UUID + version/runtime/framework/adapter counts; explicit deletion invokes B2 `ListObjectVersions` + `DeleteObjects` (`<VersionId>`) plus `deletions/{id}.json` tombstones. | [`src/telemetry/telemetry-client.ts`](src/telemetry/telemetry-client.ts), [`cloudflare-telemetry/src/b2-s3.ts`](cloudflare-telemetry/src/b2-s3.ts) |

### 4.5 Denial of Service (`D`)

| Threat | Attack Vector | Implemented Mitigation | Source Location |
| :--- | :--- | :--- | :--- |
| **ReDoS (`CWE-1333`) & Regex Injection** | Malicious search queries (e.g., `(a+)+`, `((((a{1,32}){1,32})...)`) or long glob exclusion patterns. | `SafeRegex` rejects nested/consecutive quantifiers & repeated alternations (`MAX_PATTERN_LENGTH=128`, `MAX_TEST_STRING_LENGTH=4096`) and compiles into a **Thompson NFA** (`MAX_NFA_STATES=1024`) without `new RegExp(userInput)`; `HttpLogger.matchGlobLinear` runs in bounded `O(patternLen * pathLen)`. | [`src/security/safe-regex.ts`](src/security/safe-regex.ts), [`src/middleware/http-logger.ts`](src/middleware/http-logger.ts) |
| **Unbounded Request Stream OOM (`SEC-09`)** | Sending chunked multi-GB bodies to API endpoints or intercepted routes. | `readJsonBody` (`1 MiB`) checks `Content-Length` upfront, tracks chunk bytes, detaches listeners, clears buffers, drains via `req.resume()`, and returns `413`; `HttpLogger` caps captured bodies at `512 KiB`. | [`src/middleware/handler.ts`](src/middleware/handler.ts), [`src/middleware/http-logger.ts`](src/middleware/http-logger.ts) |
| **Circular / Deep Object Stack Overflow** | Logging Sequelize/Mongoose models or deeply nested payloads. | `HttpLogger.sanitizeObject` bounds `WeakSet` circular refs (`[Circular]`), depth (`MAX_SANITIZE_DEPTH = 8`), keys (`250`), and items (`250`) inside fail-safe try/catch. | [`src/middleware/http-logger.ts`](src/middleware/http-logger.ts) |
| **Rate-Limit Table / Log Buffer OOM** | Flooding unique client IPs or setting huge `bufferSize`. | `RateLimiter` caps entries (`10,000`) with oldest-10% eviction; `RingBuffer` uses fixed pre-allocated slots and warns above `50,000` entries or high RAM ratios. | [`src/security/rate-limiter.ts`](src/security/rate-limiter.ts), [`src/core/ring-buffer.ts`](src/core/ring-buffer.ts) |
| **Recursive Logging & Host Crash** | Internal diagnostic logging triggering infinite `stdout` interception or storage errors crashing the host. | `TerminalInterceptor` maintains an `isIntercepting` re-entrancy guard; background timers call `.unref()`; collector uses bounded subrequests (`<= 34`) and `AbortController` timeouts. | [`src/core/interceptor.ts`](src/core/interceptor.ts), [`cloudflare-telemetry/src/worker.ts`](cloudflare-telemetry/src/worker.ts) |

### 4.6 Elevation of Privilege, XSS & SSRF (`E`)

| Threat | Attack Vector | Implemented Mitigation | Source Location |
| :--- | :--- | :--- | :--- |
| **Privilege Escalation Across Roles** | `viewer`/`operator`/`auditor` invoking user creation, log clearing, or alert config endpoints. | `RBACManager` enforces explicit permissions (`logs:read`, `logs:stream`, `logs:clear`, `logs:export`, `users:manage`, `alerts:manage`, `ttl:manage`, `audit:read`, `system:manage`) via `checkPermission`. | [`src/security/rbac.ts`](src/security/rbac.ts), [`src/middleware/handler.ts`](src/middleware/handler.ts) |
| **Stored / Reflected XSS in UI & Logos** | Injecting `<script>`, `<foreignObject>`, `on*=`, or entity-encoded `javascript:` URIs inside logged messages, terminal ANSI output, or custom SVG logos. | `Sanitizer.escapeHtml` / `ansiToSafeHtml` escapes HTML entities; `sanitizeSvg` decodes numeric/hex HTML entities before blocking active elements/handlers/URIs; UI sends `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Content-Security-Policy` (`object-src 'none'`, `frame-ancestors 'none'`). | [`src/ui/dashboard-html.ts`](src/ui/dashboard-html.ts), [`src/security/sanitizer.ts`](src/security/sanitizer.ts), [`src/middleware/handler.ts`](src/middleware/handler.ts) |
| **CSV Formula Injection (`CWE-1236`)** | Logged strings starting with `=`, `+`, `-`, `@` exported to CSV and opened in Excel/Sheets. | Prefixes dangerous leading formula characters in CSV cells cleanly (both Node.js handler and Laravel controller `escapeCsvCell`). | [`src/middleware/handler.ts`](src/middleware/handler.ts), [`integrations/laravel/TracerNestController.php`](integrations/laravel/TracerNestController.php) |
| **SSRF via Alert Channels (`CWE-918`)** | Configuring `alert_configs` Teams webhooks pointing to `http://169.254.169.254` or internal services. | Enforces `https:`, forbids embedded credentials, enforces strict Microsoft/Office/Azure Logic Apps/Power Platform host allowlists, and explicitly blocks private/loopback/link-local IP patterns; SMTP enforces `tlsConnect` (`rejectUnauthorized: true`). | [`src/alerts/alert-dispatcher.ts`](src/alerts/alert-dispatcher.ts) |
| **Laravel Hardcoded Secret / Missing Auth** | Unconfigured `tracernest.key` falling back to static secret or missing RBAC in PHP routes. | `TracerNestController` provisions high-entropy per-install keys (`resolveSigningSecret()`), enforces `hasPermission()`, and restricts `table_prefix` to `/^[a-zA-Z0-9_]+$/`. | [`integrations/laravel/TracerNestController.php`](integrations/laravel/TracerNestController.php) |
| **Supply-Chain & Container Escape** | Compromised transitive npm packages or root execution inside Docker. | Zero runtime dependencies (`dependencies: {}`); digest-pinned `node:22-alpine@sha256:...` multi-stage [Dockerfile](deploy/docker/Dockerfile) running as non-root `tracernest` user; SHA-pinned workflows with `npm publish --provenance` and OpenSSF Scorecard. | [`package.json`](package.json), [`deploy/docker/Dockerfile`](deploy/docker/Dockerfile), [`.github/workflows/`](.github/workflows/) |

---

## 5. Verification & Continuous Assurance Mapping

| Threat Domain | Automated Verification | Workflow / Test Suite |
| :--- | :--- | :--- |
| **Auth, RBAC, Proxies, Bodies, AEAD, CSV, Prototype Pollution** | End-to-end integration & security assertions (`SEC-01`..`SEC-10`, CodeQL hardening) | [`src/tests/integration.test.ts`](src/tests/integration.test.ts), [`src/tests/logvault.test.ts`](src/tests/logvault.test.ts) |
| **ReDoS, XSS/SVG, W3C Trace, IP Extraction, Crypto Error Safety** | Dependency-free ClusterFuzzLite mutation harnesses + deterministic corpus/mutation tests | [`fuzz/`](fuzz/), [`.clusterfuzzlite/`](.clusterfuzzlite/), [`src/tests/fuzz.test.ts`](src/tests/fuzz.test.ts), [`.github/workflows/cflite.yml`](.github/workflows/cflite.yml) |
| **Postgres Wire v3 SCRAM / TLS & Telemetry B2 SigV4 / Compaction** | Mock TLS Wire v3 protocol tests & Worker/B2 quota, replay, ETag & erasure tests | [`src/tests/postgres.test.ts`](src/tests/postgres.test.ts), [`src/tests/telemetry.test.ts`](src/tests/telemetry.test.ts) |
| **Supply Chain (`dependencies: {}`, Zero `node:net`, `eval`, CDN, `process.env`)** | Static dist scanner & OpenSSF Scorecard + DCO check | [`src/tests/integration.test.ts`](src/tests/integration.test.ts), [`.github/workflows/scorecard.yml`](.github/workflows/scorecard.yml), [`.github/workflows/dco.yml`](.github/workflows/dco.yml) |

---

## 6. Residual Risks & Operator Deployment Requirements

1. **HTTPS / TLS Termination:** TracerNest binds HTTP when embedded or launched via `tracernest-server`. Production deployments exposing the dashboard outside `localhost` **must** terminate TLS at a reverse proxy (Nginx, Envoy, Cloudflare, ALB) and configure `trustProxy` strictly to known proxy IPs/CIDRs (never `trustProxy: true` on directly exposed sockets).
2. **Pre-Initialized Production Setup:** Always pass `initialAdmin` (or provision before public routing) and set `disableSetupApi: true` so unauthenticated visitors cannot race `/api/auth/setup`.
3. **External Key Management:** For clustered or containerized deployments, pass a high-entropy `masterKey` / `secret` via secret manager environment injection rather than relying on an auto-generated `.master.key` inside container ephemeral storage.
4. **In-Memory Rate Limiter Scope:** `RateLimiter` enforces quotas per Node.js process (`10,000` bounded entries). Horizontally scaled replicas should pair TracerNest with edge/ingress rate limiting (e.g., Nginx/WAF).
5. **Telemetry Registration Provenance Boundary:** Because public installation registration is unauthenticated on initial opt-in, the external Cloudflare collector mitigates abuse via rate limits, replay checks, and daily quotas, but cannot cryptographically prove an installation represents real production adoption rather than automated synthetic registration.
6. **CSP `'unsafe-inline'` Tradeoff:** To preserve single-file air-gapped UI delivery (`dashboard-html.ts`), the default `Content-Security-Policy` allows `'unsafe-inline'` scripts/styles while disallowing third-party origins (`connect-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`). All dynamic data rendered by the dashboard must pass HTML/SVG escaping; operators may override `config.csp` if stricter nonce proxies are deployed.
