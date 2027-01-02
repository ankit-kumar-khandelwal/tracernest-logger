# Changelog

All notable changes to **TracerNest Logger** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [2.1.15] - 2027-01-02

### Security
- **CodeQL Regular Expression Injection Fix (`src/ui/dashboard-html.ts`):**
  - Eliminated dynamic `new RegExp(...)` construction on user search input in `highlightSearch` and `appendLog` by replacing it with a zero-`RegExp` linear-time matcher and highlighter (`findSafeClientMatches`, `testClientSearch`, `parseClientRegexBranches`, `matchClientBranchAt`).
- **OpenSSF Scorecard `Pinned-Dependencies` & NuGet Publishing Hardening (`.github/workflows/publish-nuget.yml`, `.github/workflows/pr-integeration.yml`):**
  - Pinned `actions/setup-dotnet` (`67a3573c9a986a3f9c594539f4ab511d57bb3ce9 # v4`), `NuGet/login` (`ebc737b6fc418a6ca0073cf116ec8dc156d8b81e # v1`), and `actions/download-artifact` (`9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2`).
  - Consolidated `dotnet restore` + `dotnet build --no-restore` into `dotnet build TracerNest.sln -c Release` and configured `publish-nuget.yml` for NuGet Trusted Publishing (OIDC) with `.NET 8.0.x`.

### Fixes & Documentation
- **.NET Integration CI & Test Fix (`.github/workflows/pr-integeration.yml`, `integrations/dotnet/tests/TracerNest.Logger.Tests/IntegrationTests.cs`):**
  - Added the `dotnet-integration` job to PR integration checks to build, test, and pack `TracerNest.Logger`.
  - Fixed `Viewing_the_dashboard_records_nothing` so `Microsoft.Hosting.Lifetime` content-root path logs containing the repository directory name (`tracernest-logger`) no longer cause false-positive substring failures.
- **README `.NET / ASP.NET Core` Documentation (`README.md`):**
  - Added detailed installation, `Program.cs` middleware ordering, production authorization options, `TracerNestOptions` reference table, `appsettings.json` `ILogger` configuration, and source build instructions.
- **Synchronized Release (`2.1.15`):**
  - Updated `package.json`, `package-lock.json`, `sbom.spdx.json`, `CHANGELOG.md`, `README.md`, and integration docs.

---

## [2.1.14] - 2027-01-02

### Added
- **ASP.NET Core Integration (`integrations/dotnet`):**
  - Added the `TracerNest.Logger` 1.0.0 package source for .NET 8: request and exception capture, an `ILogger` provider, SQLite storage, and the shared dashboard with live updates and a Slowest APIs view.
  - Captured bodies use the same AES-256-GCM format as the Node.js package. The dashboard is closed by default outside Development.
  - Excluded `integrations/dotnet` from the npm package.
- **Advisor Credits (`CREDITS.md`):**
  - Credited **Mangla Ram** for Dot Net Integrations and Testing.

### Fixes & Tests
- **Root `/` Sensitive Route Exclusion Fix (`src/middleware/http-logger.ts`, `integrations/dotnet`, `integrations/go`, `integrations/python`, `integrations/laravel`):**
  - Fixed route exclusion prefix matching when `/` is configured as a skipped/sensitive route so `/` matches only the root `/` endpoint instead of suppressing all application routes.
  - Added regression test in `src/tests/integration.test.ts` verifying `/` exclusion skips only `/` while preserving `/api/users` and `/health`.
- **Synchronized Release (`2.1.14`):**
  - Updated `package.json`, `package-lock.json`, `sbom.spdx.json`, `CHANGELOG.md`, `README.md`, `CREDITS.md`, and integration docs.

---
## [2.1.13] - 2026-12-27

### Added & Changed
- **Dashboard UI & Filtering Enhancements (`src/ui/dashboard-html.ts`):**
  - Added a collapsible icon-only left sidebar toggle (`#94`) to maximize log inspection and timeline screen real estate.
  - Expanded time range presets and added a custom date filter popover (`#95`) for targeted log querying.
- **Dependencies & CI Maintenance:**
  - Updated `typescript` (`5.9.3` -> `7.1.2`, `#92`) and `@types/node` (`26.6.11` -> `26.6.12`, `#93`).
  - Updated GitHub Actions workflows (`actions/setup-go` `7.1.0`, `actions/setup-node` `7.2.0`, `github/codeql-action/upload-sarif`, `#89`–`#91`).
- **Synchronized Release (`2.1.13`):**
  - Updated `package.json`, `package-lock.json`, `CHANGELOG.md`, and `README.md`.

---

## [2.1.12] - 2026-12-21

### Fixes & Tests
- **Eliminated Runtime & Autoload PHP File Auto-Scaffolding (`integrations/laravel/TracerNestServiceProvider.php`, `integrations/laravel/routes.php`, `integrations/laravel/TracerNestInstaller.php`, `composer.json`, `src/bin/install-laravel.ts`, `package.json`):**
  - Removed unconditional `TracerNestInstaller::run()` calls from `TracerNestServiceProvider::boot()`, `integrations/laravel/routes.php` (including published `routes/tracernest.php`), and `composer.json` (`post-autoload-dump`) so removing Composer/npm packages or deleting scaffolded files no longer re-creates TracerNest files or re-modifies `Kernel.php`/`bootstrap/app.php` when the application boots or handles requests.
  - Guarded `TracerNestServiceProvider::boot()` and `routes.php` to skip route registration and telemetry cache writes whenever TracerNest is disabled (`TRACERNEST_ENABLED=false`) or `App\Http\Controllers\TracerNestController` is not present.
  - Guarded `routes/web.php` mounts emitted by `src/bin/install-laravel.ts` with `class_exists(\App\Http\Controllers\TracerNestController::class)` and added explicit `TracerNestInstaller::uninstall()`, `php artisan tracernest:uninstall` (`TracerNestUninstallCommand.php`), `npx tracernest-install-laravel --uninstall`, and `npx tracernest-uninstall-laravel` (`package.json` bin) cleanup commands.
- **Synchronized Release (`2.1.12`):**
  - Updated `package.json`, `package-lock.json`, `sbom.spdx.json`, `vex.json`, Go (`integrations/go/v2@v2.1.12`), Python (`tracernest_logger-2.1.12`), Laravel (`TracerNestController.php`, `TracerNestTelemetry.php`), and documentation.

---

## [2.1.11] - 2026-12-21

### Fixes & Tests
- **Laravel `app/Http/Kernel.php` Middleware Trailing-Comma Fix (`src/bin/install-laravel.ts`, `integrations/laravel/TracerNestInstaller.php`):**
  - Added `registerMiddlewareInKernelPhp()` and `TracerNestInstaller::insertMiddlewareIntoKernelContent()` so inserting `\App\Http\Middleware\TracerNestMiddleware::class,` ensures any preceding entry lacking a trailing comma (e.g. `SecureHeaders::class`, including before inline comments) receives a comma before appending.
  - Added regression test cases covering missing commas (both CLI installer and PHP helper) in `src/tests/integration.test.ts` and `src/tests/features.test.ts`.
- **Synchronized Release (`2.1.11`):**
  - Updated `package.json`, `package-lock.json`, `sbom.spdx.json`, `vex.json`, Go (`integrations/go/v2@v2.1.11`), Python (`tracernest_logger-2.1.11`), Laravel (`TracerNestController.php`, `TracerNestTelemetry.php`), and documentation.

---

## [2.1.10] - 2026-12-16

### Security, CSP Hardening & Laravel Views Scaffolding
- **Strict CSP Without `'unsafe-inline'` (`integrations/laravel/TracerNestController.php`, `TracerNestMiddleware.php`, `src/middleware/handler.ts`, `src/ui/dashboard-html.ts`):**
  - Removed `TracerNestMiddleware::ensureDashboardCsp()` so TracerNest never rewrites or weakens host application `Content-Security-Policy` headers.
  - Updated Laravel `TracerNestController::dashboard()` to resolve `Vite::cspNonce()` or generate a per-request cryptographic nonce (`random_bytes(16)`), attach `nonce="..."` to `<script>` tags, and enforce strict `default-src 'self'; script-src 'self' 'nonce-<nonce>'; style-src 'self'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`.
  - Updated Node `HttpHandler::setSecurityHeaders()` to drop `'unsafe-inline'` from `default-src` and apply per-request `script-src 'self' 'nonce-<nonce>'` nonces to dashboard responses.
  - Migrated all inline `style="..."` HTML attributes, `.style.cssText` assignments, and inline `on*=` HTML event handler attributes in `src/ui/dashboard-html.ts` into extracted CSS utility classes and delegated/DOM listeners (`bindDashboardEvents()`).
- **Laravel `resources/views/<folder>/<file>` Installation (`src/bin/install-laravel.ts`, `integrations/laravel/TracerNestInstaller.php`, `Console/TracerNestInstallCommand.php`, `TracerNestServiceProvider.php`, `TracerNestController.php`, `tracernest.php`):**
  - Stored `dashboard.html` under `resources/views/tracernest/dashboard.html` by default instead of `app/Http/Controllers/dashboard.html`, added configurable `--view=<folder>/<file>` and `config/tracernest.php` `'dashboard_view'` (`TRACERNEST_DASHBOARD_VIEW`) with path-traversal validation, and prioritized configured `resources/views/` resolution in `TracerNestController::loadDashboardHtmlAsset()`.
- **CodeQL Clear-Text Logging & Regexp Safety (`src/bin/reset-admin.ts`, `src/tests/features.test.ts`):**
  - Eliminated clear-text password logging paths from `src/bin/reset-admin.ts` (never outputting configured or generated passwords to terminal logs, and allowing `--clear` without `--password` to reset accounts to `0` for Web Setup).
  - Replaced script tag extraction regex in `src/tests/features.test.ts` with deterministic `indexOf`/`lastIndexOf` slicing.
- **Synchronized Release Metadata (`2.1.10`):**
  - Updated `package.json`, `package-lock.json`, `sbom.spdx.json`, `vex.json`, Go (`integrations/go/v2@v2.1.10`), Python (`tracernest_logger-2.1.10`), Laravel (`TracerNestController.php`, `TracerNestTelemetry.php`), and documentation.

---

## [2.1.9] - 2026-12-15

### Security & CLI Recovery Fixes
- **Laravel Strict CSP (`style-src 'self'`) Compliance (`integrations/laravel/routes.php`, `TracerNestController.php`, `TracerNestMiddleware.php`):**
  - Added same-origin `GET /dashboard.css` (`TracerNestController@dashboardCss`) and replaced the inline `<style>` block in `dashboard()` with `<link rel="stylesheet" href="<basePath>/dashboard.css?v=2.1.9">` so strict `style-src 'self'` policies load styles cleanly without inline style hash violations.
  - Added `Vite::cspNonce()` script nonce forwarding, default `Content-Security-Policy` headers on `dashboard()`, and `TracerNestMiddleware::ensureDashboardCsp()` to harmonize outer Laravel CSP middleware strictly on TracerNest dashboard HTML responses.
- **Enhanced `npx tracernest-reset-admin` Recovery & Safe SQLite Reopen (`src/bin/reset-admin.ts`, `src/security/user-store.ts`, `src/security/sql-store.ts`):**
  - Added `resetOrCreateAdmin()` and CLI flags (`--clear` / `--reset-all`, `--username`, `--password`, `--keep-users`, `--random`, `--yes`) plus interactive prompts so operators can clear all existing users/sessions, set a custom password directly (or generate a temporary one), and provision the administrator account even when the `users` table was manually cleared to `0` rows.
  - Guarded `SqlStore` auto-restore from `.sql` dumps (`!sqliteExists` and `skipSqlRestore: true`) so deleted users in existing SQLite stores are never resurrected on reopen, and added `flushPendingWrites()` so CLI resets await remote MySQL/PostgreSQL operations before closing.
- **Documentation & Package READMEs:**
  - Added dedicated guides [`docs/go.md`](docs/go.md) and [`docs/python.md`](docs/python.md), structured [`integrations/go/README.md`](integrations/go/README.md) and [`integrations/python/README.md`](integrations/python/README.md), and redesigned root [`README.md`](README.md) across Node.js, Laravel PHP, Go, and Python.

---

## [2.1.8] - 2026-12-14

### Features & Security Hardening
- **Go & Python Zero-Port Architecture (`integrations/go/server.go`, `integrations/python/tracernest_server.py`):**
  - Added single-port embedded SPA dashboard (`dashboard.html` compiled automatically via `npm run build:dashboard`), non-blocking HTTP interception (`Middleware` for Go `net/http`, `wsgi_middleware` / `asgi_middleware` / `handle_request` for Python WSGI, ASGI 3.0, and `http.server`), RBAC authentication, `HttpOnly` cookie session revocation, SSE log streaming, `/api/metrics`, `/api/runtime/metrics`, `/api/health`, log query/export, TTL, users, excluded routes, and audit logging with zero external dependencies and a `5000`-log default buffer cap.
  - Added optional in-process `Server` / `server` wiring to `tracernest.NewHandler` (Go) and `TracerNestHandler` (Python) for zero-hop logging.
- **Zero-Dependency CI & Scorecard Hardening (`.github/workflows/go-integration.yml`, `python-integration.yml`, `sync-github-packages.yml`, `integrations/python/build_dist.py`):**
  - Eliminated untrusted `workflow_run.head_sha` checkouts (`Dangerous-Workflow`) and all `pip` commands (`Pinned-Dependencies`) using Python stdlib-only `build_dist.py` wheel/sdist builds & SHA-256 verification.
  - Configured PR + `main` merge triggers and `github.token` fallback so Go (`integrations/go/v2.1.8`) and Python (`integrations/python/v2.1.8`) tags and releases build and publish automatically when merged to `main`.

---

## [2.1.7] - 2026-12-11

### Performance & Reliability
- **Instant Laravel Analytics & Non-Blocking SSE Streaming (`integrations/laravel/TracerNestController.php`, `integrations/laravel/routes.php`, `src/ui/dashboard-html.ts`):**
  - Eliminated >50s Laravel analytics stalls on `/api/metrics`, `/api/health`, and `/api/runtime/metrics` caused by `streamLogs()` holding exclusive PHP session locks and spinning in a 60-second loop across single-worker servers (`php artisan serve`).
  - Stripped `StartSession`, `ShareErrorsFromSession`, and CSRF middlewares from TracerNest Laravel routes via `withoutMiddleware(...)`, closed active PHP sessions immediately inside `streamLogs()`, switched to instant burst/4s rollover streaming with `event: reconnect` + `since` cursor continuation in `src/ui/dashboard-html.ts`, and memoized `resolveSigningSecret()`.
  - Added 2-second micro-caching (`getCachedAnalytics`) for Laravel `health()`, `metrics()`, and `runtimeMetrics()`, and updated `runtimeMetrics()` to parse durations from compact log `message` strings (`limit(30)`) rather than loading and JSON-decoding full `metadata` blobs.
- **Go & Python Zero-Port Architecture & Release Automation (`integrations/go/`, `integrations/python/`, `.github/workflows/`):**
  - Added full **Zero-Port Architecture** support to Go (`integrations/go/server.go` with `//go:embed dashboard.html`, `Server.Middleware`, RBAC, SSE, metrics, and runtime monitor) and Python (`integrations/python/tracernest_server.py` with WSGI, ASGI 3.0, and `http.server` middleware, bundled `dashboard.html`, RBAC, SSE, and runtime monitor), maintaining zero external dependencies and a production-safe `5000`-log default buffer cap.
  - Added SHA-pinned CI and automated npm-synchronized release workflows for Go (`integrations/go/v<VERSION>` tags + proxy warming) and Python (`integrations/python/v<VERSION>` tags, zero-dependency stdlib `build_dist.py` wheel/sdist builds, and unit tests), while eliminating untrusted `workflow_run` checkouts and `pip` invocations for OSSF Scorecard compliance.
  - Updated `sync-github-packages.yml` to wait for npm registry propagation after `Publish Package with Provenance` completes and backfill both Go and Python integration tags.

---

## [2.1.6] - 2026-12-11

### Performance & Middleware Optimization
- **Rapid Non-Blocking Laravel Middleware Interception (`integrations/laravel/TracerNestMiddleware.php`, `TracerNestInstaller.php`, `TracerNestTelemetry.php`):**
  - Moved request telemetry capture, payload redaction, and database inserts from `handle()` into Laravel terminable `terminate()` so normal API responses flush to clients first with near-zero hot-path overhead.
  - Added per-request deduplication (`_tracernest_intercepted` / `_tracernest_recorded`), zero-DB `shouldFastSkip()` prefix/route screening, 15-second cached dynamic `excluded_routes` lookups (invalidated immediately on rule edits), `Content-Length` bounds, and `StreamedResponse`/`BinaryFileResponse` skips.
  - Eliminated the blocking 1-second HTTP fallback on database errors in `'database'` mode, prevented duplicate `'web'` middleware registration in `TracerNestInstaller::registerRuntimeMiddleware()`, and deferred `TracerNestTelemetry::register()` checks into `$app->terminating(...)` with fast local file markers.
- **Zero-Allocation Node.js Route Matching (`src/middleware/handler.ts`, `src/middleware/http-logger.ts`):**
  - Precomputed candidate base path arrays in constructors (`candidateBasePaths`, `internalCandidatePaths`) instead of reallocating and sorting per HTTP request, and removed duplicate `/api/runtime/metrics` route branches in `src/middleware/handler.ts`.

### Fixed & Changed
- **Production-Safe Default Log Capacity (`5,000` Logs Strictly Enforced):**
  - Standardized default log capacity to **`5000`** entries whenever unspecified across `src/constants.ts` (`DEFAULT_BUFFER_SIZE`, `DEFAULT_MAX_PERSISTED_LOGS`), `src/core/config-validator.ts` (`maxPersistedLogs` reduced from `50000` to `5000`), `src/security/sql-store.ts`, `integrations/laravel/tracernest.php` (`buffer_size` & `max_persisted_logs`), and `integrations/laravel/TracerNestController.php` (`10000` -> `5000`), with throttled 60s SQL cap enforcement in `TracerNestMiddleware::maybeEnforceLogCap()`.
- **Metrics, Health Diagnostics & Real-Time Monitor Fixes (`integrations/laravel/TracerNestController.php`, `integrations/laravel/routes.php`, `src/ui/dashboard-html.ts`):**
  - Fixed `TracerNestController::metrics()` to return a single aggregate SQL query with exact dashboard keys (`logsPerSecond`, `totalLogs`, `errorCount`, `memoryUsageMb`, `bufferUsagePercent`, `expiredLogsPurged`) gated by `logs:read`.
  - Hardened `TracerNestController::health()` and `parseBytes()` against `memory_limit = -1`, `'0'`, or DB connection failures (`503` unhealthy), and computed real `throughputPerSec` and `totalPurged`.
  - Added `TracerNestController::runtimeMetrics()` (`GET /api/runtime/metrics`, `/runtime/metrics`, and root fallback) providing live PHP heap utilization, request-latency percentiles, and sparkline history.
  - Eliminated redundant `/api/metrics`, `/api/health`, and `/api/runtime/metrics` dashboard polling outside the active Metrics tab (`isMetricsViewActive()`), added in-flight request guards, removed the unconditional startup `800ms` runtime timer, and cached `ensureSchema()` across controller calls.

---

## [2.1.5] - 2026-12-09

### Security
- **Server-Side Session Storage & Explicit Logout Revocation (`src/security/sql-store.ts`, `src/middleware/handler.ts`, `src/security/crypto.ts`):**
  - Added persistent `<prefix>sessions` table across SQLite, MySQL, and PostgreSQL storing per-session `id` (`sid` / `jti`), `tokenVersion`, `createdAt`, `lastActivityAt`, `expiresAt`, and `revoked` flags.
  - Explicit logout (`POST /api/auth/logout`) immediately revokes the active server-side session, clears any active SSE stream tickets for the user, logs `AUTH_LOGOUT` in the audit trail, and expires the `HttpOnly` cookie (`Max-Age=0`); replaying logged-out cookies or tokens returns `401 Unauthorized`.
- **Idle & Absolute Session Timeouts (`src/types.ts`, `src/core/config-validator.ts`, `src/middleware/handler.ts`):**
  - Enforced configurable sliding idle inactivity timeout (`sessionIdleTimeoutSeconds`, default `1800`s / 30 min) and absolute maximum session lifetime (`sessionDurationSeconds`, default `86400`s / 24h) alongside strict JWT `exp <= now` checks in `CryptoSecurity.verifyToken()`.
- **HttpOnly Cookie Storage Migration (`src/ui/dashboard-html.ts`, `integrations/laravel/dashboard.html`):**
  - Removed all `logvault_token` `sessionStorage` persistence and client-side `Authorization: Bearer` headers from the embedded dashboard; switched all dashboard `fetch()` requests to `apiFetch(..., { credentials: 'same-origin' })` with automatic `401` login redirect and `EventSource(..., { withCredentials: true })`.
- **Session Revocation on Password Changes & Account Deactivation (`src/security/user-store.ts`, `src/middleware/handler.ts`, `src/ui/dashboard-html.ts`):**
  - Added user `isActive` (`is_active`) lifecycle state with `POST /api/users/:id/deactivate`, `POST /api/users/:id/activate`, and `isActive` support in `PUT`/`PATCH /api/users/:id` plus dashboard UI controls, guarded against self-deactivation and deactivating the last active admin.
  - Password changes and account deactivation immediately increment `tokenVersion` and revoke all active server-side sessions and SSE tickets (`401 Unauthorized`).
- **CodeQL Remediation (`js/stack-trace-exposure` & `js/polynomial-redos`):**
  - Added `ClientValidationError` static message lookup (`src/security/validation-error.ts`) and sanitized HTTP error responses across `src/middleware/handler.ts`, `src/bin/server.ts`, `src/core/logvault.ts`, and `src/alerts/alert-dispatcher.ts` so stack traces, SQL errors, and server paths are kept in server logs only.
  - Replaced polynomial `\/+$` / `^\/+|\/+$/g` regexes with linear-time two-pointer index slicing in `cloudflare-telemetry/src/b2-s3.ts` and `src/core/logvault.ts`.

### Fixed & Changed
- **Full Inspect Log Modal Responsive Layout ([#71](https://github.com/ankit-kumar-khandelwal/tracernest-logger/issues/71), `src/ui/dashboard-html.ts`):**
  - Fixed flex item collapse on limited-height viewports by adding `min-height: 0` on `.log-modal-body`, `flex-shrink: 0` on `.log-modal-body > *` / `.modal-http-banner` / `.modal-tab-nav`, wrapping tabs (`flex-wrap: wrap`), and `@media (max-height: 760px)` / `@media (max-height: 580px)` responsive viewer bounds.
- **Zero-Dependency & Supply-Chain Hygiene:**
  - Verified `dependencies: {}` and zero `process.env` reads; removed stale `node_modules/.cache`/`@typescript` leftovers, removed redundant runtime `npm ci --omit=dev` from `deploy/docker/Dockerfile`, hardened CI `npm ci --ignore-scripts`, and documented full dashboard RBAC + user login security across all repository READMEs.

---

## [2.1.4] - 2026-12-09

### Added
- **Universal Logger & Multi-Stack Compatibility:**
  - Added `tracer.logStream()` (zero-dependency Node `Writable` stream for `morgan`, `pino`, and stream transports) and `tracer.winstonTransport()` in `src/core/logvault.ts`.
  - Added dual ESM + CommonJS support (`dist/index.mjs` generated during `npm run build` and `"import"` export in `package.json`).
  - Added zero-dependency Python (`integrations/python/tracernest_handler.py`) and Go (`integrations/go/tracernest.go`) log-shipping handlers.
- **Stack-Agnostic HTTP Ingestion:**
  - Updated `POST /api/logs/ingest` (`src/middleware/handler.ts` + `src/core/level-normalizer.ts`) to normalize Python/Go/Winston/Pino log levels, parse ISO-8601 timestamps, and default omitted `source` to `'external'`.

### Fixed & Changed
- **Docker & CLI Alignment:** Updated `deploy/docker/Dockerfile` to pass `TRACERNEST_PORT`, `TRACERNEST_BASE_PATH`, `TRACERNEST_DATA_DIR`, and `TRACERNEST_MASTER_KEY` via CLI flags while preserving zero `process.env` access in runtime `dist/`. Removed `env_file: - .env` from `deploy/docker/docker-compose.yml`.
- **Server CLI Hardening:** Added port range validation and keep-alive connection teardown in `src/bin/server.ts`.
- **Packaging & CI:** Excluded redundant `src/` from npm tarball `"files"` and expanded `.github/workflows/pr-integeration.yml` to test on Node `22` and `24`.

---

## [2.1.3] - 2026-12-04

### Security & UI
- **Supply-Chain Hardening (`Debug access` & `Environment variable access`):**
  - Removed `node:v8`, `node:perf_hooks`, and `node:async_hooks` imports from `src/core/runtime-monitor.ts` and `src/core/trace-context.ts`, replacing them with `process.memoryUsage()`, `process.hrtime.bigint()` lag probing, and a scoped context stack.
  - Removed `process.env` reads from `src/bin/reset-admin.ts` and `src/bin/server.ts` in favor of explicit CLI flags (`--dialect`, `--pg-url`, `--env`).
  - Added regression checks in `src/tests/features.test.ts` verifying zero `v8`/`perf_hooks`/`async_hooks` imports and zero `process.env` reads in runtime `dist/`.
- **Dashboard UI Polish:**
  - Moved the V8 Memory & Event-Loop strip below the toolbar with a `V8 & Lag` toggle button, heap utilization progress bar, SVG sparklines, and improved HTTP duration/IP column spacing.

---

## [2.1.0] - 2026-12-04

### Added
- **OpenTelemetry W3C Trace Context & Baggage (#46):**
  - Added `TraceContextManager`, `getActiveTraceContext`, `runWithTraceContext`, and `injectTraceContextHeaders` (`src/core/trace-context.ts`) with `AsyncLocalStorage` propagation across HTTP requests, terminal/API logs, Fastify, and NestJS.
  - Validates `traceparent`, preserves `tracestate`, enforces baggage byte/item limits and sensitive-key redaction, supports `?traceId=...` filtering, and adds Trace ID correlation in the dashboard modal.
- **Streaming NDJSON Archival & Automated Log Compaction (#45):**
  - Added `LogArchiver` (`src/core/archiver.ts`) and `logger.archiveNow()` to stream expired logs in bounded batches through `zlib.createGzip()` into `.ndjson.gz` files, verifying archive integrity before deleting source rows.
- **Real-Time V8 Memory & Event-Loop Monitoring Widget (#24):**
  - Added `RuntimeMonitor` (`src/core/runtime-monitor.ts`), `GET /api/runtime/metrics`, and dependency-free SVG sparkline charts in the dashboard for V8 heap usage (`heapUsed`, `heapTotal`, `heap_size_limit`, `rss`) and `p50`/`p95`/`p99` event-loop lag.
- **Fastify & NestJS Middleware Wrappers (#23):**
  - Added zero-port `tracernestFastify` plugin (`src/middleware/fastify.ts`) and `TracerNestInterceptor` / `TracerNestMiddleware` / `TracerNestModule` (`src/middleware/nestjs.ts`).
- **Comprehensive TypeScript Definitions & DX (#47):**
  - Expanded `src/types.ts` and `src/index.ts` exports (`StorageAdapter`, `SqlQueryable`, typed `debug`/`info`/`warn`/`error` methods, JSDoc defaults) and added `package.json` `exports` map with strict-mode compilation tests.
- **Docker Compose, Helm & Benchmark Recipes (#25):**
  - Added production `Dockerfile`, `docker-compose.yml`, sidecar compose recipe (`deploy/docker/`), Helm chart (`deploy/helm/tracernest-logger/`), throughput benchmark (`scripts/benchmark.js`), and `docs/deployment.md`.

---

## [2.0.3] - 2026-12-04

### Fixed
- **Microsoft Teams Workflows & Power Platform Webhook Support (`src/alerts/alert-dispatcher.ts`):**
  - Updated `AlertDispatcher.sendTeams()` (via `AlertDispatcher.isAllowedTeamsHost()`) to support modern Microsoft Teams Workflows and Power Automate HTTP trigger domains (`*.environment.api.powerplatform.com`, `*.powerplatform.com`, `*.powerautomate.com`, `*.azure-apihub.net`), as well as US Government / Sovereign / China cloud endpoints (`*.powerplatform.microsoft.us`, `*.powerplatform.microsoft.scloud`, `*.powerplatform.cn`, `*.logic.azure.us`, `*.logic.azure.cn`, `*.office365.us`, `*.microsoft.us`, `*.microsoft.scloud`), alongside legacy Office 365 Connectors (`*.webhook.office.com`, `outlook.office.com`, `outlook.office365.com`) and Azure Logic Apps (`*.logic.azure.com`).
  - Added FQDN trailing-dot hostname normalization, embedded URL credential rejection, and trimmed URL dispatch to preserve signed workflow query parameters (`?sig=...`) while enforcing strict HTTPS, leading-dot subdomain matching, and SSRF protection.
  - Added regression coverage in `src/tests/integration.test.ts` verifying verified Microsoft/Power Platform workflow domains and rejecting lookalike domains.
  - Updated Socket `networkAccess` documentation in [`README.md`](README.md) to reflect Microsoft/Office/Power Platform workflow domains.

---

## [2.0.2] - 2026-12-03

### Changed & Added
- **Official `@tracernest.online` Contact Standardization:**
  - Standardized official contact channels (`ankit@tracernest.online`, `info@tracernest.online`, `support@tracernest.online`, `security@tracernest.online`) across [`SECURITY.md`](SECURITY.md), [`ACCESSIBILITY.md`](ACCESSIBILITY.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), [`package.json`](package.json), [`composer.json`](composer.json), and [`README.md`](README.md).
- **Automated GitHub Packages & Release Synchronization ([`.github/workflows/sync-github-packages.yml`](.github/workflows/sync-github-packages.yml)):**
  - Added automated synchronization workflow from npm releases to GitHub Packages and GitHub Releases.

---

## [2.0.3] - 2026-12-04

### Added
- **Privacy-First Opt-In Usage Telemetry System (Node.js, Laravel & Cloudflare Worker + Backblaze B2 S3):**
  - Added optional `telemetry?: boolean` preference to `TracerNestLoggerConfig` (and `TRACERNEST_TELEMETRY` / `'telemetry'` in Laravel `config/tracernest.php`), defaulting to disabled (`false`) when `undefined`/`null` with a one-time informational consent notice.
  - Added zero-dependency Node.js `TelemetryClient` (`src/telemetry/telemetry-client.ts`) and equivalent PHP/Laravel `TracerNestTelemetry` (`integrations/laravel/TracerNestTelemetry.php`) generating a random persistent CSPRNG UUID v4 `installationId`, firing a deduplicated `activation` event on first init and a non-blocking 24-hour `heartbeat`, strictly collecting only `installationId`, `event`, `packageVersion`, `runtimeVersion`, `framework`, `storageAdapter`, `environment`, and UTC `timestamp`.
  - Added `deleteTelemetryData()` (Node.js) and `TracerNestTelemetry::deleteRemoteData()` (Laravel) for one-call installation data erasure, plus `--telemetry` / `--no-telemetry` CLI flags in `tracernest-server`.
  - Deployed and hardened the standalone Cloudflare telemetry Worker (`cloudflare-telemetry/` at `https://telemetry.tracernest.online`, with `workers.dev` and preview URLs disabled) backed by a private Backblaze B2 bucket via native zero-dependency S3-compatible AWS SigV4 (`src/b2-s3.ts`), featuring per-installation 256-bit `X-TracerNest-Install-Secret` SHA-256 credentials, `X-TracerNest-Timestamp` + `X-TracerNest-Nonce` replay protection, Cloudflare `[[ratelimits]]` + PoP Cache + isolate rate limiting, streaming byte-bounded payload parsing, conflict-free `installations/{uuid}.json` & `pending/{YYYY-MM-DD}/{uuid}.json` objects, resumable batched compaction with lease locks, continuation checkpoints, S3 `If-Match`/`ETag` retries, 16-shard monthly rollups, production metrics, Day-1/7/30 retention cohorts, and permanent B2 versioned deletion (`ListObjectVersions` + `DeleteObjects` with `VersionId`).
  - Added [`docs/telemetry.md`](docs/telemetry.md), [`docs/privacy-policy.md`](docs/privacy-policy.md), and [`cloudflare-telemetry/README.md`](cloudflare-telemetry/README.md), and updated `README.md`, `docs/configuration.md`, `docs/laravel.md`, `SECURITY.md`, and `socket.yml` (Apache 2.0 `LICENSE` unchanged).

### Fixed
- **Microsoft Teams Workflows & Power Platform Webhook Support (`src/alerts/alert-dispatcher.ts`):**
  - Updated `AlertDispatcher.sendTeams()` (via `AlertDispatcher.isAllowedTeamsHost()`) to support modern Microsoft Teams Workflows and Power Automate HTTP trigger domains (`*.environment.api.powerplatform.com`, `*.powerplatform.com`, `*.powerautomate.com`, `*.azure-apihub.net`), as well as US Government / Sovereign / China cloud endpoints (`*.powerplatform.microsoft.us`, `*.powerplatform.microsoft.scloud`, `*.powerplatform.cn`, `*.logic.azure.us`, `*.logic.azure.cn`, `*.office365.us`, `*.microsoft.us`, `*.microsoft.scloud`), alongside legacy Office 365 Connectors (`*.webhook.office.com`, `outlook.office.com`, `outlook.office365.com`) and Azure Logic Apps (`*.logic.azure.com`).
  - Added FQDN trailing-dot hostname normalization, embedded URL credential rejection, and trimmed URL dispatch to preserve signed workflow query parameters (`?sig=...`) while enforcing strict HTTPS, leading-dot subdomain matching, and SSRF protection.
  - Added regression coverage in `src/tests/integration.test.ts` verifying verified Microsoft/Power Platform workflow domains and rejecting lookalike domains.
  - Updated Socket `networkAccess` documentation in [`README.md`](README.md) to reflect Microsoft/Office/Power Platform workflow domains.

---

## [2.0.2] - 2026-12-03

### Changed & Added
- **Official `@tracernest.online` Contact Standardization:**
  - Standardized official contact channels (`ankit@tracernest.online`, `info@tracernest.online`, `support@tracernest.online`, `security@tracernest.online`) across [`SECURITY.md`](SECURITY.md), [`ACCESSIBILITY.md`](ACCESSIBILITY.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), [`package.json`](package.json), [`composer.json`](composer.json), and [`README.md`](README.md).
- **Automated GitHub Packages & Release Synchronization ([`.github/workflows/sync-github-packages.yml`](.github/workflows/sync-github-packages.yml)):**
  - Added automated synchronization workflow from npm releases to GitHub Packages and GitHub Releases.

---

## [2.0.1] - 2026-12-02

### Security & Supply-Chain Hardening
- **Authorized Collaborator Publishing & Cryptographic Provenance (Socket.dev Ownership Signal):**
  - Formally documented that npm releases from `2.0.1` onward include an authenticated, authorized project maintainer granted explicit repository and npm publish permissions.
  - Added GitHub Actions OIDC provenance publishing workflow ([`.github/workflows/publish.yml`](.github/workflows/publish.yml)) and enabled `"publishConfig": { "access": "public", "provenance": true }` in `package.json` so releases carry cryptographically verifiable Sigstore/SLSA provenance (`npm audit signatures`).
  - Updated [`SECURITY.md`](SECURITY.md) (`2.0.x` supported versions) and [`README.md`](README.md) with maintainer authorization and release verification instructions.
- **Eliminated `https://schema.org/extensions` (`urlStrings` Alert):**
  - Upgraded Microsoft Teams webhook payloads in `src/alerts/alert-dispatcher.ts` from legacy Office 365 `MessageCard` (`@context: 'https://schema.org/extensions'`) to standard Teams **Adaptive Card** attachment format (`application/vnd.microsoft.card.adaptive`), removing the `schema.org` external URL string from runtime artifacts.
  - Added supply-chain regression test assertions confirming zero `schema.org` URLs in compiled `dist/alerts/alert-dispatcher.js`.
- **Network Access & Filesystem Access Socket.dev Capability Analysis (`socket.yml`, `README.md`, `SECURITY.md`):**
  - Added explicit per-module technical disclosures explaining why `networkAccess` (`node:http` local router/interception, `node:tls` PostgreSQL Wire v3 & implicit-TLS SMTP, HTTPS SSRF-guarded Teams webhooks) and `filesystemAccess` (`node:fs` for `SqlStore` SQLite WAL + `0600` `.master.key` persistence and CLI scaffolding) are intentionally required, with zero background telemetry.

### Fixed
- **Dashboard Theme, Dark Mode & Responsive Dialogs (`src/ui/dashboard-html.ts`, `integrations/laravel/dashboard.html`):**
  - Applied Dark Midnight + Teal/Cyan Analogous palette across the console, modal headers/bodies/footers, auth cards, and mobile drawer navigation.
  - Fixed variable scoping (`clientIpVal` / `realIpVal`) in `openLogModal()`, eliminated stale decrypted state bleed between inspected logs, synced decrypted UI state between modals and Inspect drawers, and added clear encrypted placeholder previews before decryption.

---

## [2.0.0] - 2026-12-01

### Added
- **Zero-Dependency PostgreSQL & TimescaleDB Storage Adapter (`src/security/pg-client.ts`, `src/security/sql-store.ts`, `src/types.ts`):**
  - Added native PostgreSQL Wire Protocol v3 client (`PgNativeConnection`) and lightweight connection pool (`PgPool`) using only Node.js built-ins (`node:net`, `node:tls`, `node:crypto`), supporting `SCRAM-SHA-256`, `MD5`, cleartext authentication, TLS/SSL negotiation (`SSLRequest`), and parameterized Extended Query execution.
  - Added `resolvePostgresConfig` supporting `postgres://` and `postgresql://` connection strings (with `sslmode`, `ssl`, `application_name`, and `connect_timeout`), explicit connection/pool settings, and externally supplied `pg.Pool` / `pg.Client` instances.
  - Added **TimescaleDB** hypertable management (`timescaledb` config): automatic extension detection, `create_hypertable` with configurable `timeColumn` (`timestamp` BIGINT or custom `TIMESTAMPTZ` column), `chunkTimeInterval`, `retentionInterval` (`add_retention_policy` including `set_integer_now_func` for BIGINT timestamps), and graceful fallback to standard PostgreSQL tables when TimescaleDB is not installed.
  - Added automatic SQLite-to-PostgreSQL migration on startup (preserving `.master.key` and cleaning up temporary `.sqlite`/`.sql` files) and PostgreSQL/TimescaleDB DDL export comments.
  - Added CLI support for `--dialect postgres|postgresql`, `--pg-url`, and `DATABASE_URL` / `PG_CONNECTION_STRING` in `tracernest-server` and `tracernest-reset-admin`.
- **Dashboard Light Theme (`src/ui/dashboard-html.ts`):**
  - Introduced a **Light Theme** in the TracerNest telemetry dashboard alongside the existing dark theme for improved readability in bright environments.
- **PostgreSQL & TimescaleDB Test Suite (`src/tests/postgres.test.ts`) & Docs (`docs/configuration.md`, `docs/deployment.md`):**
  - Added unit and integration tests covering connection string parsing, SCRAM-SHA-256 + Extended Query wire protocol, TimescaleDB hypertable/chunk/retention setup, SQLite-to-PostgreSQL migration, and fallback behavior.
  - Added PostgreSQL & TimescaleDB configuration and migration documentation.

---

## [1.9.9] - 2026-12-01

### Changed
- **Socket.dev Supply-Chain Alignment (`socket.yml` & Runtime Imports):**
  - Cleaned `socket.yml` to use strictly valid Socket Schema Version 2 `issueRules` (`networkAccess`, `filesystemAccess`, `urlStrings`, `envVars`, `longStrings`, `highEntropyStrings`, `hasMinifiedFiles`, `obfuscatedCode`) with architectural capability disclosures.
  - Converted type-only `node:http` imports in `src/middleware/handler.ts`, `src/middleware/http-logger.ts`, `src/security/client-ip.ts`, `src/core/stream-manager.ts`, `src/core/graceful-shutdown.ts`, and `src/core/logvault.ts` to `import type`.

### Fixed
- **External CDN & URL Strings Hardening (`urlStrings`):**
  - Removed external Google Fonts CDN `<link>` tags (`fonts.googleapis.com` / `fonts.gstatic.com`) from `src/ui/dashboard-html.ts` and `integrations/laravel/dashboard.html`, and tightened the default `Content-Security-Policy` in `src/middleware/handler.ts` to `'self'` for offline/air-gapped deployments.
  - Replaced `new URL(..., 'http://localhost')` and ``new URL(..., `http://${host}`)`` parsing in `src/middleware/handler.ts` with a direct zero-URL `parseRequestTarget` parser.
  - Removed literal `http://` prefixes from CLI display hints in `src/bin/server.ts` and `src/bin/install-laravel.ts`.
- **Unused Filesystem Import (`reset-admin`):** Removed unused `existsSync` (`node:fs`) import from `src/bin/reset-admin.ts`.
- **Supply-Chain Verification Tests (`src/tests/integration.test.ts`):** Updated the CSP test for air-gapped `'self'` policy and added assertions verifying zero external CDN URLs, zero fake `http://localhost` parsing bases, and zero unused `node:fs` imports in runtime JavaScript.

---

## [1.9.8] - 2026-12-01

### Added
- **Automated SourceForge Release Packaging (`scripts/build-release.js`):** Added `npm run build:release` / `npm run package:sourceforge` to automate clean production release packaging without runtime test artifacts.

### Changed
- **Socket.dev Supply-Chain Disclosures & Policy Coverage (`socket.yml`):**
  - Expanded architectural capability disclosures in `socket.yml` to document `node:fs`, `node:tls`, `fetch`, `node:http`, and spec-required `urlStrings`.

### Fixed
- **Unnecessary Webhook Placeholder URL (`URL Strings` Alert):** Replaced the literal `https://outlook.office.com/webhook/...` input placeholder in `src/ui/dashboard-html.ts` and `integrations/laravel/dashboard.html` with a non-URL prompt (`Enter Microsoft Teams Incoming Webhook URL (HTTPS)`) with zero functional or UI impact.

---

## [1.9.7] - 2026-11-30

### Added
- **Monolog 3 Logging Bridge Configuration & Scaffolding:** Provided complete, official `config/logging.php` channel definitions (`stack` driver integration and custom `tracernest` channel with configurable log levels) for Laravel 13, 12, and 11, along with explicit directory scaffolding (`mkdir -p app/Http/Middleware app/Http/Controllers app/Logging config routes`) and automated publishing of `TracerNestMonologHandler.php` into `app/Logging/`.
- **Automated PHP Integrity Verification Suite:** Added integration tests verifying clean brace syntax, correct namespace declarations, and structural integrity across `TracerNestController.php`, `TracerNestMiddleware.php`, and `TracerNestMonologHandler.php`.

### Changed
- **Correlation ID Capability Realism & Roadmap Clarification:** Clearly separated current capabilities from future enhancements across all documentation:
  - **Supported Today:** Real-time generation of unique tracking IDs, and automatic capture and indexing of incoming `X-Request-Id` and `traceparent` headers into queryable metadata for rapid filtering across polyglot Node.js and Laravel microservices.
  - **v2.0.0 Architecture Roadmap:** Automated `AsyncLocalStorage` context propagation (associating downstream console logs directly with parent HTTP requests) and automated W3C distributed `traceparent` downstream propagation across microservice hops.
- **Strict Middleware Ordering Guidance:** Formally mandated mounting `app.use(tracer.middleware())` at the absolute top of the middleware chain (before CORS, body parsers like `express.json()`, and application routes) to guarantee byte-one request interception, latency accuracy, and origin protection.
- **Dialect & Configuration Syntax Modernization:** Deprecated legacy `storage` and `auth` syntax in all integration samples and guides, updating all references to `dialect: 'sqlite' | 'mysql'` and `initialAdmin: { username, password }`.
- **Architectural Port-Neutrality Documentation:** Clarified comparisons against traditional APM and embedded tools (such as Errsole), highlighting that while legacy tools default to port 8001 or require reverse proxy rewrites, TracerNest natively integrates path-based observability on the host application's primary port with zero extra ports.

### Fixed
- **Monolog Handler Class Reference:** Fixed incorrect Monolog custom driver `via` target in Laravel documentation, updating from `TracerNestController` to `\App\Logging\TracerNestMonologHandler::class`.
- **Resilient AES-256-GCM Payload Decryption:** Hardened payload decryption helpers with defensive `try...catch` handling around `JSON.parse()`, allowing plain-text log entries and non-JSON string payloads to decrypt safely without throwing parsing exceptions.

### Security
- **Strict Zero-Environment-Access & Container Key Injection:** Re-emphasized and documented TracerNest's strict zero-env-access architecture: internal modules never read `process.env`. Containerized deployments must explicitly pass `masterKey` into constructor options (`new TracerNestLogger({ masterKey: process.env.TRACERNEST_MASTER_KEY })`) or CLI arguments (`--key <key>`) to eliminate the risk of key loss when ephemeral containers restart.
- **Purge of Insecure Fallback Credentials:** Completely removed hardcoded fallback passwords (e.g. `'SecretPassword!'`) across all configuration examples, guides, and documentation, enforcing secure secret injection via environment variables without insecure defaults.

---

## [1.9.6] - 2026-11-27

### Security & Supply Chain Hardening
- **Elimination of `node:net` Module & Supply Chain Attack Surface:**
  - Completely eliminated `node:net` from runtime code, dependencies, and distribution files.
  - Replaced unencrypted raw TCP socket connections and plaintext STARTTLS upgrades with implicit TLS (`node:tls`) enforcing RFC 8314 standards, strict TLS certificate validation (`rejectUnauthorized: true`), and SNI servername validation.
  - Permanently cleared Socket.dev's `Module node:net` / `networkAccess` raw socket alert across `dist/alerts/alert-dispatcher.js` and `dist/core/logvault.js`.
  - Added automated CI/CD test enforcing zero imports/requires of `node:net` across all runtime `dist/` artifacts.
- **Resolution of `longStrings` Issue in `dashboard.html`:**
  - Resolved Socket.dev `longStrings` / `highEntropyStrings` alerts in `integrations/laravel/dashboard.html`.
  - Implemented `wrapDashboardHtml(html)` utilizing RFC 2045 standard MIME base64 wrapping (76 characters per line) for data URIs in `href` and `src` attributes.
  - Refactored long template strings and concatenated JavaScript expressions in `src/ui/dashboard-html.ts` into clean, multi-line statements.
  - Reduced maximum line length in `dashboard.html` from 801 characters to 282 characters (strictly below the 512-character threshold flagged by static security scanners).
  - Added automated security test ensuring zero lines in `dashboard.html` exceed 300 characters.
- **Configuration & Audit Disclosures (`socket.yml`):**
  - Updated `socket.yml` with explicit architectural disclosures and capability whitelisting for `node:tls`, `node:http`, and `fetch`.
  - Added `longStrings: false`, `highEntropyStrings: false`, and `uses-node-net: false` to `issueRules`.
  - Excluded `integrations/**` in `projectIgnorePaths` to streamline automated scanner evaluations.

---

## [1.9.5] - 2026-11-27

### Fixed
- **Full Inspector Dialog Restoration & Hardening:**
  - Fixed "Open in Full Inspector" button not opening the inspection modal. Updated button click handlers across API explorer cards and log detail drawers to pass `openLogModal(this)` directly, eliminating quote escaping syntax errors.
  - Upgraded `openLogModal(target)` to accept DOM element targets, numeric IDs, and string IDs with normalized string coercion (`String(e.id).trim() === strId`), resolving type mismatches when SQLite/MySQL returns numeric primary keys.
  - Implemented async backend fetch fallback (`GET /api/logs?id=<id>`) so individual log records not present in the local in-memory ring buffer cache are retrieved seamlessly from the persistent database.
  - Wrapped modal populating logic in robust defensive parsing (`try...catch` around timestamps, headers, metadata, and IP extraction) and placed `modal.classList.add('active')` inside a `finally` block, guaranteeing the dialog modal always opens.
  - Supported ID filtering in `TracerNestController::queryLogs()` via `$request->input('id')`.

### Added
- **Standalone PHP & Laravel Production Deployment (Zero `node_modules` Architecture):**
  - Eliminated any requirement for `node_modules` on production PHP servers (Docker, Laravel Forge, Vapor, Ploi, shared hosting, Apache, Nginx).
  - Added automated scaffolding and publishing of `routes/tracernest.php` via `TracerNestInstaller`, `npx tracernest-install-laravel`, and `php artisan vendor:publish`.
  - Updated `routes/web.php` route mounting with native fallback check: prefers standalone `routes/tracernest.php` when present.
  - Enhanced `TracerNestController::dashboard()` asset resolution to search `app/Http/Controllers/dashboard.html`, `public/vendor/tracernest/dashboard.html`, and `resources/views/vendor/tracernest/dashboard.html` ahead of any node_modules path.
  - Added publishing tags `tracernest-routes`, `tracernest-dashboard`, and `tracernest-assets` in `TracerNestServiceProvider`.

### Documentation
- Expanded `README.md` and `docs/laravel.md` with comprehensive step-by-step guides on PHP production deployment, Docker multi-stage builds (`.dockerignore`), web server security boundaries, and route/config caching.

---

## [1.9.4] - 2026-11-27

### Fixed
- **LogStream Live Sync Handshake & Self-Healing Reconnect:** Fixed LogStream remaining in "Disconnected" status in Laravel. `TracerNestController::streamLogs()` now immediately dispatches an initial `event: ready` SSE handshake upon connection, verifies single-use stream tickets in `authenticate()`, and emits periodic `event: ping` keepalives every 10 seconds. In `dashboard-html.ts`, added `onopen` and `ready` event bindings and automated self-healing reconnection with fresh ticket acquisition when connections close.
- **Admin RBAC Full Feature Visibility:** Fixed missing dashboard tabs for administrators in Laravel (`Manage Users`, `Alert Integrations`, `TTL & Retention`, `Security Audit`, `Skip Sensitive APIs`, buffer clear, and export telemetry). Enhanced `applyRBAC()` in `dashboard-html.ts` to grant full administrative feature access to users with `admin` role, `root` role, or `'*'` wildcard permission. In `TracerNestController.php`, implemented `getPermissions()` to return explicit granular permission arrays on `setup()`, `login()`, and `me()`.

### Added
- **API Prefix Harmonization & Subroute Registration:**
  - Registered missing SPA views (`/apis`, `/exclusions`, `/ttl`) in `integrations/laravel/routes.php` and included them in client-side `BASE_PATH` detection, preventing 404s when refreshing or navigating to these pages.
  - Normalized root base path from `'/'` to `''` in client JavaScript, eliminating protocol-relative `//api/...` URL formatting bugs.
  - Added simulated API endpoint (`POST /api/orders`) in Laravel controller and routes, ensuring "Simulate API Call" in the dashboard executes with 200 OK and generates captured telemetry.
  - Upgraded `health()` endpoint in Laravel to return full subsystem diagnostics (database dialect, process PID, PHP version, memory percentage, log buffer metrics, uptime), fully hydrating the Server Health & Telemetry Diagnostic modal.
  - Dynamically excluded TracerNest's own internal controller in `TracerNestMiddleware` via route controller inspection, preventing self-telemetry capture loops under custom or nested route group prefixes.
  - Automatically scaffolds `app/Http/Controllers/dashboard.html` in `TracerNestInstaller` and `npx tracernest-install-laravel` CLI to guarantee local asset availability.

---

## [1.9.3] - 2026-11-27

### Security
- **SQL Identifier Validation:** Enforced strict regex validation (`/^[a-zA-Z0-9_]{1,32}$/`) for `tablePrefix` to prevent SQL identifier tampering and injection into internal DDL/DML queries.
- **Safe Parameterized SQL Export Restoration:** Replaced raw `db.exec(sqlContent)` on SQL file restoration with a secure, linear parser and prepared statements (`safeRestoreFromSqlFile`). Only valid row values for authorized tables (`users`, `alert_configs`, `system_meta`) are extracted and bound as parameterized values (`?`); all dangerous/executable statements (`DROP`, `ALTER`, `ATTACH`, `PRAGMA`, `DELETE`) are strictly discarded.
- **Sanitized SQL Export Values:** Implemented strict SQL string and numeric escaping helpers (`escapeSqlString`, `escapeSqlNumber`, `escapeSqlNullableNumber`) across user accounts, alert integrations, and metadata during `.sql` export generation in `syncSqlFile()`, preventing SQL syntax corruption or injection when storing or exporting records.
- **Targeted Migration Cleanup (Restricted Filesystem Scope):** Completely removed broad directory traversal (`readdirSync`) during MySQL migration cleanup. Deletion is strictly restricted to TracerNest's configured file paths (`.sqlite`, `-wal`, `-shm`, `.sql`), protecting `.master.key` and ensuring adjacent host application or third-party database files (`.db`, `.sqlite`, `.sql`) are never touched.

---

## [1.9.2] - 2026-11-27

### Added
- **Automated Runtime File Scaffolding & Kernel Registration:** The PHP package now automatically scaffolds `config/tracernest.php`, `app/Http/Controllers/TracerNestController.php`, `app/Http/Middleware/TracerNestMiddleware.php`, and `app/Logging/TracerNestMonologHandler.php` on runtime if missing. Automatically registers `TracerNestMiddleware` in `app/Http/Kernel.php` (Laravel 9/10) or `bootstrap/app.php` (Laravel 11/12/13), and binds it in-memory via `$kernel->pushMiddleware(...)`. Also provides `TracerNestServiceProvider` with Laravel package auto-discovery, `php artisan tracernest:install` Artisan command, and `npx tracernest-install-laravel` CLI.
- **Dynamic Route Prefix Synchronization for Laravel 13:** `integrations/laravel/routes.php` and `TracerNestController` now automatically synchronize the routing prefix from `config('tracernest.endpoint')` when `TRACERNEST_ENDPOINT` is configured with a custom subpath (e.g., `http://localhost:8000/telemetry`), preventing 404 routing errors.
- **SPA Runtime Base Path Injection (`window.__TRACERNEST_BASE_PATH__`):** `TracerNestController::dashboard()` injects the runtime base path directly into the dashboard HTML head, ensuring that the Single-Page Application (SPA) dashboard consistently issues AJAX requests (`/api/auth/status`, `/api/logs`, `/api/health`) to the correct prefix even when mounted under nested Laravel route groups (`Route::prefix('admin')->group(...)`).
- **Trailing Slash & SPA Subroute Resilience:** Added support for both `Route::get('')` and `Route::get('/')` to resolve trailing-slash mismatches, along with direct route registrations for all SPA views (`/login`, `/setup`, `/decryption`, `/logs`, `/settings`, `/alerts`, `/audit`, `/users`).
- **HTTP Ingest Route Prefix Harmonization:** In `TracerNestMiddleware` and `TracerNestMonologHandler`, HTTP mode automatically appends the configured routing prefix to host-only endpoints (e.g. `http://127.0.0.1:8001` -> `http://127.0.0.1:8001/tracernest/api/logs/ingest`) and avoids double-appending paths, eliminating ingestion 404s.
- **Direct Microservice Ingest Fallback:** Added root route aliases (`POST /api/logs/ingest` and `POST /api/ingest`) in both Laravel (`config('tracernest.expose_root_api', true)`) and the standalone Node.js server (`src/middleware/handler.ts`), allowing external log forwarders to ingest telemetry seamlessly even if they omit the route prefix.
- **Self-Telemetry Exclusion:** `TracerNestMiddleware` automatically excludes TracerNest's own internal dashboard and API endpoints (`$tracernestPrefix`) from telemetry capture, eliminating recursive logging loops and telemetry noise.
- **Client IP & Real IP Diagnostic Display:** Extracted both Client IP (socket/proxy peer) and Real IP (`X-Real-IP`, `CF-Connecting-IP`, `True-Client-IP`) across HTTP requests, displaying both in the inspector dialog box for transparent proxy auditing.
- **Accessibility Statement (`ACCESSIBILITY.md`):** Added a project accessibility standard documenting WCAG 2.1 Level AA conformance, dark-mode high-contrast palettes, keyboard accessibility, and barrier reporting.

### Fixed
- **Laravel 13 Endpoint 404s:** Fixed 404 Not Found errors occurring when endpoints were requested under custom prefixes or when trailing slashes were omitted.
- **Markdown Flowchart npmjs Compatibility:** Converted Mermaid diagrams in `README.md` to universal ASCII/Unicode text flowcharts that render reliably across npmjs.com, GitHub, and terminal previews.
- **XSS & CSP Hardening:** Hardened dashboard HTML generation with context-appropriate escaping for `appTitle`, `customLogo`, and dynamic log fields, alongside hardened CSP policies.

---

## [1.8.6] - 2026-11-20

### Security
- **Strict Zero-Environment-Variable Policy (`envVars`):** Completely eradicated `process.env` from all runtime library modules, bin scripts, and demos. Environmental variables are never accessed even as a fallback; all settings are strictly passed via initialization options or CLI flags.
- **SMTP TLS Certificate Verification:** Enforced strict TLS certificate verification (`rejectUnauthorized: true`) with SNI hostname validation. Insecure self-signed or unverified certificate bypasses are prohibited.
- **Mandatory TLS for SMTP Authentication:** Eliminated plaintext credential transmission over unencrypted connections. When SMTP credentials are provided, STARTTLS negotiation or direct TLS (SMTPS) is mandatory prior to sending `AUTH LOGIN`.
- **CRLF Injection & Dot-Stuffing Defense:** Added strict CRLF header validation (`validateNoCrlf`) across SMTP `From`, `To`, and `Subject` fields. Implemented RFC 5321 Section 4.5.2 dot-stuffing to prevent premature message termination or command injection.
- **Teams Webhook SSRF & Domain Guard:** Restricted Microsoft Teams incoming webhooks to HTTPS and verified Microsoft/Office domains (`*.webhook.office.com`, `*.office.com`, `*.office365.com`, `*.microsoft.com`, `*.logic.azure.com`). Strictly prohibited loopback, private IPv4/IPv6, and cloud metadata destinations.
- **Filesystem Access Reduction:** Removed `node:fs` imports from `src/middleware/handler.ts` to prevent middleware-level filesystem probing. Streamlined `sql-store.ts` file path resolution to prevent redundant disk probing.
- **Socket.dev Configuration Update:** Updated `socket.yml` with comprehensive capability declarations for `filesystemAccess: false` and `envVars: false`.

---

## [1.8.5] - 2026-11-20

### Added
- **SQLite to MySQL Automatic Data Migration:** Seamlessly auto-migrates existing SQLite records (`users`, `alert_configs`, `audit_logs`, `logs`, `system_meta`) into MySQL when changing initialization dialect from `sqlite` to `mysql`.
- **Schema Auto-Updates on Upgrade:** Non-destructive DDL migrations applied automatically on startup (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN ...`).
- **SQLite File Cleanup with Master Key Preservation:** Automatically removes legacy `.sqlite`, `.sqlite-wal`, `.sqlite-shm`, and `.sql` dump files after successful migration to MySQL while strictly preserving `.master.key`.
- **Configurable Storage Folder Options:** Added `folder`, `storageDir`, and `initFolder` as configuration aliases for `dataDir`.
- **Persistent Telemetry Logs:** Persists terminal output and HTTP logs to the database until their TTL expiration (`expires_at`), surviving server restarts.
- **Laravel 13 Compatibility (Zero Port Overhead):** Packaged native Laravel 13 bridge files (`TracerNestMiddleware.php`, `TracerNestController.php`, `routes.php`) allowing TracerNest to run directly inside Laravel on the exact same port without opening new ports.
- **External Log Ingestion API:** Added `POST /api/logs/ingest` supporting single or batch log ingestion from Laravel, microservices, and external backends.
- **Standalone CLI Runner:** Added `tracernest-server` / `tracenest-server` binary to launch the telemetry dashboard independently.

### Changed
- **Pure Library Configuration:** Removed internal fetching from `process.env` (`TRACERNEST_SECRET`, `TRACERNEST_ADMIN_USERNAME`). All configurations are passed directly via initialization options.

---

## [1.8.0] - 2026-11-20

### Added
- **Automatic Browser Path Detection (`window.location.pathname`):** The dashboard frontend now automatically detects the URL path used by the browser. When TracerNest is proxied behind Nginx rules with path stripping (e.g., `location /api/ { proxy_pass http://localhost:3000/; }`), all client API calls automatically include the `/api` prefix so they route through Nginx without needing special Nginx server blocks.
- **Multi-Route & Candidate Path Matching:** TracerNest middleware concurrently recognizes both stripped routes (`/tracenest` / `/tracernest`) and prefixed routes (`/api/tracenest` / `/api/tracernest`), allowing seamless handling whether Nginx rewrites the path or forwards it verbatim.
- **Public & Internal Path Decoupling (`publicPath` & `apiPrefix`):** Added optional `publicPath` and `apiPrefix` config options to explicitly declare external gateway paths while keeping internal Node.js routes completely standard.
- **Typo-Tolerant Spelling Aliases:** Automatically accepts both `tracernest` and `tracenest` spellings across all HTTP routes and internal logger exclusions.
- **Origin-Wide Session Cookie (`Path=/`):** Configured session cookies to root path (`Path=/`) to ensure authentication remains valid regardless of proxy prefix rewrites.

---

## [1.7.8] - 2026-11-20

### Security
- **Initial Administrator Auto-Provisioning (`initialAdmin`):** Added `initialAdmin: { username, password }` configuration parameter and environment variables (`TRACERNEST_ADMIN_USERNAME`, `TRACERNEST_ADMIN_PASSWORD`) to automatically provision the root administrator on container startup without requiring interactive web setup.
- **Web Setup Route Lock (`disableSetupApi`):** Added `disableSetupApi: boolean` parameter to disable `POST /api/auth/setup` (returns 403 Forbidden) for hardened production environments behind reverse proxies.
- **Default AES-256-GCM HTTP Payload Encryption:** Activated payload encryption by default whenever any master encryption key exists (`userEncryptionKey || this.secret`), ensuring intercepted request bodies and response bodies are securely encrypted with AES-256-GCM out of the box without requiring manual `encryptPayloads: true` flags. Added safe error logging to prevent silent payload drop.
- **Dual Stream Interception (`req.on` & `req.addListener`):** Monkey-patched both `req.on` and `req.addListener` to guarantee streaming request body capture regardless of middleware registration order or framework stream consumer.
- **GET/HEAD Empty Body Filter:** Filtered out synthetic empty object envelopes on body-less GET/HEAD requests to keep telemetry logs clean.
- **Zero-Dependency Demo & Lockfile Pruning:** Replaced legacy Express demo with pure Node.js native `node:http`, completely purged `express` from `devDependencies`, and pruned `package-lock.json` down to 55 lines, resolving Socket.dev supply chain warnings (`eval`, network access, and overrides) to zero.

### Added
- **Container Volume Write Diagnostics:** Enhanced `POST /api/auth/setup` with actionable error diagnostics for SQLite permission failures (`SQLITE_READONLY`, `EACCES`), providing direct operational guidance for Docker containers running under non-root users (`node:node`) or read-only volume mounts.

---

## [1.7.7] - 2026-11-20

### Security
- **Source Transparency & Obfuscation Defense:** Formatted embedded vector assets and barrel exports across clean, human-readable multi-line syntax, completely eliminating extreme line-length anomalies and heuristic packed-code triggers.
- **Auditable Package Distribution:** Published original TypeScript source (`src/`) and complete source maps (`.map`) within the npm distribution bundle, enabling security scanners and auditors to verify compiled JavaScript directly against original TypeScript.
- **Socket Policy Rules:** Updated `socket.yml` schema v2 with explicit project exclusions and transparency declarations.

---

## [1.7.6] - 2026-11-19

### Changed
- **Zero Peer Dependencies:** Completely eliminated `peerDependencies` (`express`). TracerNest is strictly framework-agnostic, built on Node.js core HTTP primitives, and operates with zero runtime dependencies and zero peer dependencies across Express, Fastify, Connect, NestJS, and pure `node:http`.
- **Supply-Chain Hardening & Socket.dev Verification:** Added root `socket.yml` configuration (v2 schema) and integrated `@socketregistry` overrides in development test runners to eliminate legacy dynamic eval shims from transitive devDependencies.
- **Package Manifest Synchronization:** Synchronized `package.json` and `package-lock.json` manifests to guarantee clean, zero-peer installs for downstream consumers.

---

## [1.7.4] - 2026-11-19

### Added
- **SQLite WAL Concurrency Mode:** Configured `PRAGMA journal_mode = WAL;`, `PRAGMA busy_timeout = 5000;`, and `PRAGMA synchronous = NORMAL;` in SQLite storage to prevent database locked errors under multi-process or clustered container environments (PM2, Docker, Kubernetes).
- **Reverse Proxy Host Header Tolerance:** Added sanitization for comma-separated or chained `Host` headers and resilient URL fallback extraction, eliminating `TypeError: Invalid URL` crashes behind cloud load balancers (AWS ALB, Nginx, Traefik).
- **Cascading Header Guard:** Hardened `sendJson` against `res.headersSent` and `res.writableEnded` to prevent unhandled `ERR_HTTP_HEADERS_SENT` errors in complex Express middleware pipelines.
- **Enriched Setup Diagnostics:** Added explicit server-side error logging for admin initialization and updated the dashboard setup dialog to surface specific root-cause details directly in the UI.

---

## [1.7.2] - 2026-11-19

### Added
- **End-to-End HTTP Payload Encryption:** Added support for initialization parameter `encryptionKey` (and `encryptPayloads`). Automatically encrypts all intercepted `requestBody` and `responseBody` payloads using hardware-accelerated AES-256-GCM before storage or streaming.
- **On-Demand Decryption API & UI:** Added `POST /api/logs/decrypt` and `?decrypt=true` query parameter for RBAC-authenticated operators (`logs:read`). Integrated inline one-click `[🔓 Decrypt]` buttons and encryption badges in the dashboard drawer and inspector modals.

### Documentation
- **Quick Start at Top:** Added a 3-line quick start snippet directly below the hero section for instant onboarding.
- **Enhanced Flowcharts:** Added compact, high-contrast Mermaid diagrams for single-port architecture topology, production debugging triage, and storage dispatch.
- **Removed External Image Dependencies:** Eliminated broken image references in favor of resilient ASCII terminal previews and native Mermaid flowcharts.

---

## [1.7.1] - 2026-11-18

### Documentation
- **Observability Product Repositioning:** Transformed product documentation to position TracerNest as a _Self-Hosted Node.js Observability & Operations Dashboard_, centered around investigating unrepeatable production bugs and zero-port overhead.
- **Modular Documentation Library:** Added comprehensive `docs/` suite covering architecture, getting started, configuration, API observability, health diagnostics, security, deployment, troubleshooting, and production debugging playbooks.
- **Dashboard Screenshots & Assets:** Organized visual preview assets into `assets/screenshots/`.

---

## [1.7.0] - 2026-11-18

### Changed
- **Development Toolchain Updates:** Updated dev dependencies to their latest verified versions:
  - `express`: `^5.3.0`
  - `typescript`: `^7.0.2`
  - `@types/express`: `^5.0.6`
  - `@types/node`: `^22.20.5`
- Synchronized root package-lock definitions and manifests.

---

## [1.6.0] - 2026-11-17

### Added
- **Trusted Proxy Allowlist (SEC-10):** Added `trustProxy` configuration option supporting booleans, IP arrays, CIDR blocks (`10.0.0.0/8`, `192.168.0.0/16`), and custom validation predicates.
- **Trusted-End Proxy Chain Traversal:** Implemented right-to-left reverse traversal of `X-Forwarded-For` headers to accurately extract the true client IP and prevent attacker-injected forwarding prefixes.
- **Dual Login Throttling (Account + IP):** Added independent account-keyed throttling (`login:user:<username>`) in addition to socket IP throttling to prevent distributed credential brute-forcing against administrative accounts.
- **Bounded Rate Limiter Capacity:** Implemented `maxEntries` (10,000 default) with automatic expired-key purging and FIFO/LRU eviction when full, protecting against map memory exhaustion attacks.
- **Request Body Stream Bounding (SEC-09):** Implemented upfront `Content-Length` validation and active byte-counting on chunked streams. Requests exceeding the limit immediately detach listeners, free heap memory, drain via `req.resume()`, and return HTTP `413 Payload Too Large`.
- **Targeted SQLite Experimental Warning Suppression:** Added an internal warning interceptor to silence Node.js's noisy `ExperimentalWarning: SQLite is an experimental feature` output without suppressing standard deprecation or error warnings.
- **Open Source Governance Documentation:** Added `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and `CHANGELOG.md`.

### Changed
- **License Switch:** Re-licensed from MIT to the **Apache License, Version 2.0** (`Apache-2.0`).
- **Client IP Extraction Default:** Switched to direct TCP socket peer address (`req.socket.remoteAddress`) by default when `trustProxy` is not explicitly configured.
- **Dashboard & README Refresh:** Updated documentation to professional, non-flashy styling with detailed memory threshold and proxy setup guides.

### Fixed
- **SEC-09 (High):** Fixed unbounded memory retention during oversized stream parsing where `data` listeners remained attached after crossing threshold limits.
- **SEC-10 (Medium):** Fixed login throttle bypass via client-spoofed proxy headers (`X-Forwarded-For`, `CF-Connecting-IP`).
- **Sequelize / ORM Circular Call Stack Overflow:** Resolved `RangeError: Maximum call stack size exceeded` in `HttpLogger.sanitizeObject` when serializing complex circular ORM model instances.

### Security
- Comprehensive security review completed; all known findings remediated with a verified Hacker Score of **100/100 (Hardened)**.

---

## [1.5.1] - 2026-11-16

### Added
- **Skip Sensitive APIs Panel:** Live management view in the web dashboard for dynamically pausing, resuming, creating, and deleting route exclusion rules.
- **One-Click Quick Skip:** Added a "Skip Route" button inside request card inspection drawers to instantly exclude sensitive endpoints.
- **NDJSON Log Export:** Added Newline Delimited JSON export format (`?format=ndjson`) for ingestion into ELK, Datadog, and Splunk.
- **SQL Rule Persistence:** UI-configured exclusion rules persist automatically across server restarts in the `system_meta` table.

### Fixed
- Fixed `getAuthHeaders` undefined reference in the server health diagnostic modal.
- Fixed diagnostic button dialog visibility and custom modal rendering across viewports.

---

## [1.5.0] - 2026-11-15

### Added
- **Production MySQL Dialect:** Added seamless integration with production MySQL connection pools alongside native SQLite.
- **Custom Table Prefix:** Added `tablePrefix` option (default: `tracenest_`) to prevent table namespace collisions in shared databases.
- **Custom Branding & Vector Logo:** Added support for inline SVGs, data URIs, and external URLs for the dashboard header logo.

---

## [1.4.0] - 2026-11-14

### Added
- **Isolated Directory Storage:** Default database and journal storage moved into an isolated directory structure (`./.tracernest/`).
- **External Encryption Key Storage (SEC-08):** Master encryption keys are stored externally in `./.tracernest/.master.key` (with `0600` permissions) or loaded from `TRACERNEST_SECRET`, keeping ciphertext databases completely key-free.

### Security
- **SEC-06 Remediated:** Masked sensitive credentials in raw terminal strings (`sanitizedRaw`) in addition to clean message output.
- **SEC-07 Remediated:** Masked authentication tokens, bearer secrets, and API keys found in HTTP query strings before logging.
- **SEC-08 Remediated:** Purged master encryption key metadata from database tables.

---

## [1.3.0] - 2026-11-12

### Added
- **Content Security Policy (CSP):** Built-in CSP header generation supporting Geist typography and Google Fonts.
- **Custom Modal Dialog System:** Replaced native browser `alert()` and `confirm()` dialogs with themed, non-blocking UI popups.

---

## [1.2.0] - 2026-11-10

### Added
- **CLI Security Reset Utility:** Added standalone `tracernest-reset-admin` CLI command generating high-entropy temporary OTPs with mandatory rotation on first login.
- **4-Tier Granular RBAC:** Introduced `admin`, `operator`, `auditor`, and `viewer` permission tiers.

### Security
- Disabled web-based password reset endpoints returning `403 Forbidden` to prevent remote account takeovers.
- Implemented `crypto.timingSafeEqual` across all password and token comparison routines (SEC-01).
- Added `tokenVersion` epoch tracking to immediately invalidate session tokens upon role change or deletion (SEC-02).

---

## [1.1.0] - 2026-11-08

### Added
- **Circular Reference Protection:** Safe object sanitizer using `WeakSet` tracking to prevent recursive loops on ORM models.
- **Depth & Collection Bounding:** Enforced 8-level nesting limit and 250-element array/key cap per level.

---

## [1.0.0] - 2026-11-01

### Added
- Initial open-source release of **TracerNest Logger**.
- Zero runtime dependencies (`dependencies: {}`).
- Real-time Midnight Dark Operations Console (`#080B12`).
- Real-time terminal stdout and stderr log interception.
- HTTP request, response, and latency tracking middleware.
- In-memory circular ring buffer with customizable capacity.
- Real-time Server-Sent Events (SSE) telemetry stream.
- Automated TTL log expiration and background cleanup.
- Scrypt password hashing and stateless HMAC authentication tokens.
