<div align="center">

# TracerNest

### Stop guessing what's happening inside your backend. See it with TracerNest.

**Self-hosted observability and operations dashboard for Node.js & Laravel 13 applications — secured out of the box with complete Role-Based Access Control (RBAC) and hardened User Login Security.**

_Centralized visibility into application logs, HTTP requests and responses, application health, operational diagnostics, and critical events through an authenticated, RBAC-enforced dashboard integrated directly into your existing backend._

<br />

[![npm version](https://img.shields.io/npm/v/tracernest-logger?style=flat-square)](https://www.npmjs.com/package/tracernest-logger)
[![npm downloads](https://img.shields.io/npm/dm/tracernest-logger?style=flat-square)](https://www.npmjs.com/package/tracernest-logger)
[![Socket Security](https://socket.dev/api/badge/npm/package/tracernest-logger)](https://socket.dev/npm/package/tracernest-logger)
[![OpenSSF Baseline](https://www.bestpractices.dev/projects/17647/baseline)](https://www.bestpractices.dev/projects/17647)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-10B981.svg?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-10B981.svg?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/package.json)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22.5.0-38BDF8.svg?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/package.json)
[![Laravel Version](https://img.shields.io/badge/laravel-13%20%7C%2012%20%7C%2011-FF2D20.svg?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/laravel.md)
[![GitHub Stars](https://img.shields.io/github/stars/ankit-kumar-khandelwal/tracernest-logger?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/ankit-kumar-khandelwal/tracernest-logger?style=flat-square)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/network/members)

[**npm Package**](https://www.npmjs.com/package/tracernest-logger) &bull; [**GitHub Repository**](https://github.com/ankit-kumar-khandelwal/tracernest-logger) &bull; [**Documentation**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/introduction.md) &bull; [**Security & Supply Chain**](#socketdev--supply-chain-security-verification) &bull; [**Report an Issue**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/issues)

</div>

---

## ⚡ Quick Start (30 Seconds)

Get full backend observability running in minutes &mdash; **zero runtime dependencies**, **no separate monitoring port required**:

### Option A: Node.js (Express / Fastify)

```bash
npm install tracernest-logger
```

```typescript
import express from "express";
import { TracerNestLogger } from "tracernest-logger";

const app = express();
const tracer = new TracerNestLogger({
  path: '/tracernest',
  telemetry: false // Optional (defaults to false/disabled): set true to share anonymous adoption stats
});

// 1. MUST BE FIRST: Mount TracerNest at the top of your middleware stack
// (before CORS, body parsers, and application routes)
app.use(tracer.middleware());

// 2. Application middleware (CORS, body-parser, etc.)
app.use(express.json());

// 3. Application routes
app.get("/api/users", (req, res) => res.json({ status: "ok" }));

app.listen(3000, () => {
  console.log("Backend running on http://localhost:3000");
  console.log("Dashboard live at http://localhost:3000/tracernest");
});
```

### Option B: Fastify & NestJS (Zero Extra Port)

```typescript
// Fastify
import Fastify from "fastify";
import { TracerNestLogger, tracernestFastify } from "tracernest-logger";

const fastify = Fastify();
const tracer = new TracerNestLogger({ path: "/tracernest" });
fastify.register(tracernestFastify(tracer));
```

```typescript
// NestJS
import { TracerNestLogger, TracerNestInterceptor, TracerNestMiddleware } from "tracernest-logger";

const tracer = new TracerNestLogger({ path: "/tracernest" });
app.useGlobalInterceptors(new TracerNestInterceptor(tracer));
```

### Option C: W3C Trace Context, NDJSON Archival & Runtime Monitor

```typescript
const tracer = new TracerNestLogger({
  path: "/tracernest",
  traceContext: { enabled: true, baggage: { maxBytes: 8192 } },
  archive: { enabled: true, directory: "./logs/archive", interval: "daily", compression: "gzip", batchSize: 1000 },
  runtimeMonitor: { enabled: true, samplingIntervalMs: 2000 }
});
```

- **Docker, Kubernetes/Helm & Benchmarks:** See [`docs/deployment.md`](docs/deployment.md), `deploy/docker/`, `deploy/helm/tracernest-logger/`, and `node scripts/benchmark.js`.

### Option D: Laravel 13 (PHP 8.2+)

**Automated Setup (Zero Manual Copying):**

```bash
# Method 1: Via Composer (Laravel Package Auto-Discovery)
composer require tracernest/tracernest-logger
# -> Auto-creates Middleware, Controller, and Config on runtime and registers in Kernel!

# Method 2: Via npm & Automated Installer
npm install tracernest-logger
npx tracernest-install-laravel
# -> Instantly scaffolds files and registers in bootstrap/app.php or app/Http/Kernel.php!
```

_Start your server (`php artisan serve`) and open `http://localhost:8000/tracernest` in your browser._

### Option E: Drop-In with Existing Loggers (Winston, Pino, Morgan)

Keep your existing logger calls and stream them directly into TracerNest with zero extra dependencies:

```typescript
import winston from "winston";
import morgan from "morgan";
import { TracerNestLogger } from "tracernest-logger";

const tracer = new TracerNestLogger({ path: "/tracernest" });

// 1. Forward Winston logs (preserves levels + metadata)
const logger = winston.createLogger({
  transports: [new winston.transports.Stream({ stream: tracer.logStream() })],
});
// Or use tracer.winstonTransport() directly in custom Winston setups.

// 2. Forward Morgan / Pino HTTP & JSON logs
app.use(morgan("combined", { stream: tracer.logStream("info") }));
```

### Option F: Any Language / Stack (Go, Python — Zero-Port & Microservices)

Both the **Go** and **Python** integrations natively support TracerNest's **Zero-Port Architecture** (mounting the embedded SPA dashboard, RBAC auth, SSE stream, metrics, runtime monitor, and HTTP interception directly on your existing application port with zero extra ports) as well as remote log shipping over `POST /api/logs/ingest`:

- **Go (`integrations/go/v2`):** Use [`tracernest.NewServer(...).Middleware(mux)`](integrations/go/server.go) to mount the embedded zero-port dashboard + HTTP middleware directly on your existing `net/http` port, and `tn.SlogHandler(...)` or [`NewHandler`](integrations/go/tracernest.go) (stdlib-only) for structured `log/slog` shipping.
- **Python (`integrations/python/`):** Use [`TracerNestApp`](integrations/python/tracernest_server.py) (`wsgi_middleware` for Flask/Django/Gunicorn, `asgi_middleware` for FastAPI/Starlette/Uvicorn, or `handle_request` for `http.server`) to mount on your existing port, and [`TracerNestHandler`](integrations/python/tracernest_handler.py) (stdlib-only) with `server=tracer` or remote `endpoint`.
- **Any HTTP client:** `POST /api/logs/ingest` with `x-tracernest-key: <masterKey>` accepts `{ level, source, message, timestamp, metadata, tags }` or `{ logs: [...] }` (auto-normalizing `WARNING`/`CRITICAL`/Pino numeric levels and ISO-8601 timestamps).

---

## Table of Contents

- [⚡ Quick Start (30 Seconds)](#-quick-start-30-seconds)
- [The Problem We Solve](#the-problem-we-solve)
- [Why TracerNest?](#why-tracernest)
- [Architecture & Topology](#architecture--topology)
- [Dashboard & Telemetry Console](#dashboard--telemetry-console)
  - [Dashboard Authentication & Role-Based Access Control (RBAC)](#dashboard-authentication--role-based-access-control-rbac)
- [Core Features](#core-features)
  - [1. Application Logging](#1-application-logging)
  - [2. API Request and Response Observability](#2-api-request-and-response-observability)
  - [3. Application Health & System Diagnostics](#3-application-health--system-diagnostics)
  - [4. Operations & Security](#4-operations--security)
  - [5. Alerts & Integrations](#5-alerts--integrations)
- [The Complete Request Lifecycle](#the-complete-request-lifecycle)
- [Debug Production Issues Without Guesswork](#debug-production-issues-without-guesswork)
- [Integration Guides](#integration-guides)
  - [1. Express.js](#1-expressjs)
  - [2. Fastify](#2-fastify)
  - [3. Native Node.js HTTP Server](#3-native-nodejs-http-server)
  - [4. Dedicated Standalone Port (Optional)](#4-dedicated-standalone-port-optional)
  - [5. Docker Container Deployment](#5-docker-container-deployment)
  - [6. MySQL Database & Connection Pool Integration](#6-mysql-database--connection-pool-integration)
  - [7. PostgreSQL & TimescaleDB Integration](#7-postgresql--timescaledb-integration)
  - [8. Laravel 13 Telemetry & Observability Integration](#8-laravel-13-telemetry--observability-integration-no-extra-ports-required)
  - [9. PHP & Laravel Production Deployment (Zero node_modules Architecture)](#9-php--laravel-production-deployment-zero-node_modules-architecture)
- [Storage Folder Initialization Options](#storage-folder-initialization-options)
- [Log Persistence & Restart Recovery](#log-persistence--restart-recovery)
- [Configuration Reference](#configuration-reference)
- [Privacy-First Usage Telemetry](#privacy-first-usage-telemetry)
- [Security & Privacy](#security--privacy)
  - [Socket.dev & Supply-Chain Security Verification](#socketdev--supply-chain-security-verification)
  - [Production Security Checklist](#production-security-checklist)
- [Documentation Architecture](#documentation-architecture)
- [Versioning Policy](#versioning-policy)
- [Community & Contributing](#community--contributing)
- [License](#license)

---

## The Problem We Solve

Every backend engineer has experienced the most frustrating kind of production incident:

1. **It worked in development.** Unit tests passed cleanly.
2. **It passed QA testing.** Staging environments showed zero regressions.
3. **It ran in production for thousands of requests without incident.**
4. **An unpredicted edge-case request arrives and the API fails with an unexpected error.**

```text
[2026-11-18 10:14:02] ERROR: Cannot read properties of undefined (reading 'taxRate')
    at calculateTaxes (/app/dist/services/tax.js:42:18)
    at checkout (/app/dist/controllers/checkout.js:89:12)
```

The error stack trace indicates _where_ the code broke, but fails to answer the critical questions required to reproduce and fix it:

- What exact HTTP method and URL endpoint was called?
- What query parameters were passed?
- What was the client's payload (request body)?
- Which client IP or user initiated the request?
- What response payload and status code were returned?
- How long did the request run before failing?
- What application logs (`stdout`, `stderr`, debug traces) were emitted during that specific execution window?

```text
                          ┌──────────────────────────┐
                          │   Production 500 Error   │
                          └─────────────┬────────────┘
                                        │
           ┌────────────────────────────┴───────────────────────────┐
           ▼                                                        ▼
┌───────────────────────────┐                            ┌───────────────────────────┐
│     Standard Logging      │                            │ TracerNest Flight Recorder│
└─────────────┬─────────────┘                            └─────────────┬─────────────┘
              ▼                                                        ▼
┌───────────────────────────┐                            ┌───────────────────────────┐
│ Missing Body & Headers    │                            │ Exact Request Body, IP,   │
│ Incomplete Execution Log  │                            │ Headers, Duration & State │
└─────────────┬─────────────┘                            └─────────────┬─────────────┘
              ▼                                                        ▼
┌───────────────────────────┐                            ┌───────────────────────────┐
│  Guesswork & Speculation  │                            │ Instant Local Reproduction│
│             ❌            │                            │     & Verified Fix ✅     │
└───────────────────────────┘                            └───────────────────────────┘
```

Without execution context, reproducing the bug locally is pure speculation. Developers spend hours writing defensive code blindly or adding temporary log lines and waiting for the failure to strike again.

**TracerNest eliminates this guesswork.** It acts as an embedded telemetry flight recorder for your Node.js backend, capturing incoming request parameters, outgoing response payloads, application logs, and system health in one self-hosted dashboard.

---

## Why TracerNest?

TracerNest was built out of real production engineering experience to overcome two distinct operational limitations:

### 1. No Mandatory Monitoring Port Overhead

Existing self-hosted Node.js tools (such as Errsole) often require a separate monitoring port. In containerized environments, Kubernetes clusters, serverless containers, or locked-down enterprise VPCs, exposing a secondary port introduces real friction:

- Additional load-balancer target groups, ingress rules, and security group rules.
- Increased public network exposure and firewall change requests.
- Port-binding conflicts in single-port container platforms.

**TracerNest is designed around path-based integration.** The dashboard and telemetry APIs mount directly onto your existing HTTP application (e.g., `app.use(tracer.middleware())`). You access the complete console at `https://api.yourdomain.com/tracernest` with **zero extra ports required** for supported path-based access. _(For setups that prefer network isolation, an optional standalone listener `tracer.listen(8001)` is also provided.)_

### 2. Embedded Zero-Dependency Reliability

Many observability libraries drag dozens of external dependencies into your runtime bundle, introducing supply-chain risks, vulnerability alerts, and version conflicts. TracerNest maintains strictly **zero runtime dependencies** (`dependencies: {}`). It relies exclusively on native Node.js standard libraries (`node:crypto`, `node:http`, `node:sqlite`, `node:tls`). Raw TCP `node:net` has been completely eliminated to protect against socket-level supply-chain attack vectors, enforcing RFC 8314 encrypted TLS for SMTP alerting and native `node:http` for telemetry observation.

### Architectural Comparison

| Architectural Characteristic | Traditional SaaS APM       | Dedicated-Port Tools    | TracerNest                                           |
| :--------------------------- | :------------------------- | :---------------------- | :--------------------------------------------------- |
| **Hosting Model**            | Third-party cloud vendor   | Self-hosted             | **Self-hosted**                                      |
| **Network Integration**      | External agent daemon      | Requires dedicated port | **Path-based on existing app (or dedicated port)**   |
| **Runtime Dependencies**     | Heavy vendor SDKs          | Multiple npm packages   | **Zero runtime dependencies (`0`)**                  |
| **Data Privacy & Control**   | Data leaves infrastructure | Local SQLite / MySQL    | **Encrypted local SQLite (`node:sqlite`) or MySQL**  |
| **Payload Observability**    | Sampled / complex setup    | Supported               | **Automatic with circular & sensitive data masking** |
| **Cost Predictability**      | Volume-based SaaS billing  | Free / Self-hosted      | **Open-source (Apache 2.0)**                         |

---

## Architecture & Topology

TracerNest resides in-process alongside your application code, handling both application traffic and operations inspection through a unified pipeline:

```text
Incoming Request
       │
       ▼
┌────────────────────────────────────────────────────────────────────────┐
│                    Node.js Application (Port 3000)                     │
│                                                                        │
│                      Path / Route Check                                │
│                         ┌───────────┴───────────┐                      │
│                         ▼                       ▼                      │
│                    /tracernest               /api/*                    │
│             ┌─────────────────┐     ┌─────────────────────┐            │
│             │    Embedded     │     │  App Route Handlers │            │
│             │  Dashboard UI   │     └──────────┬──────────┘            │
│             └────────▲────────┘                ▼                       │
│                      │              ┌─────────────────────┐            │
│                      │              │ TracerNest Intercept│            │
│                      │              └──────────┬──────────┘            │
│                      │                         ▼                       │
│                      │  SSE Stream  ┌─────────────────────┐            │
│                      └──────────────┤ Encrypted SQL Store │            │
│                                     │  & Memory RingBuffer│            │
│                                     └─────────────────────┘            │
└────────────────────────────────────────────────────────────────────────┘
```

---

## Dashboard & Telemetry Console

TracerNest features a dark- and light-mode operations console engineered for clarity under incident pressure — **protected end-to-end by full Role-Based Access Control (RBAC) and hardened User Login Security** across every UI view, REST endpoint, and live SSE stream:

```text
+----------------------------------------------------------------------------------------------------+
|  TRACERNEST  |  Live Logs  |  API Requests  |  Health: OK  |  Settings         [Admin (Operator)]  |
+----------------------------------------------------------------------------------------------------+
|  Search logs, endpoints, or regex...                      [ALL] [ERROR] [WARN] [INFO] [HTTP]       |
+----------------------------------------------------------------------------------------------------+
|  10:14:02.891  HTTP  POST /api/checkout            500  (84ms)   198.51.100.42                     |
|  10:14:02.890  STDERR Error: Cannot read properties of undefined (reading 'taxRate')               |
|  10:14:02.840  STDOUT [Orders] Calculating tax rate for cart_99120                                 |
|  10:13:58.120  HTTP  GET  /api/products?cat=tools  200  (12ms)   203.0.113.195                     |
+----------------------------------------------------------------------------------------------------+
```

### Dashboard Authentication & Role-Based Access Control (RBAC)

- **Mandatory User Login Security:** Unauthenticated requests are blocked from logs, HTTP traces, exports, runtime metrics, user management, TTL rules, and alerts. Login (`POST /api/auth/login`) enforces salted `crypto.scrypt` password hashing, `crypto.timingSafeEqual` verification, **server-side session records** (`<prefix>sessions` across SQLite/MySQL/PostgreSQL), signed tokens stored in **`HttpOnly; SameSite=Lax` cookies** (`; Secure` over HTTPS — zero browser `sessionStorage` token exposure), **explicit logout revocation** (`POST /api/auth/logout` immediately invalidates the active session server-side), **sliding idle & absolute timeouts** (`sessionIdleTimeoutSeconds` default `1800`s / `sessionDurationSeconds` default `86400`s), dual-keyed IP + account brute-force throttling, single-use 15-second SSE stream tickets (`POST /api/logs/stream/ticket`), CLI-only root password recovery (`POST /api/auth/reset` disabled on web), forced password changes on temporary resets, and immediate session + `tokenVersion` revocation on password changes, role changes, or account deactivation (`POST /api/users/:id/deactivate`).
- **Complete Granular RBAC (4 Built-in Tiers + Custom Roles):** Every dashboard view and API endpoint checks permissions via [`RBACManager`](src/security/rbac.ts) (and mirrored in [`TracerNestController.php`](integrations/laravel/TracerNestController.php)):

| Role | Default Permissions | Intended Users |
| :--- | :--- | :--- |
| **`admin`** | `logs:read`, `logs:stream`, `logs:clear`, `logs:export`, `users:manage`, `alerts:manage`, `ttl:manage`, `audit:read`, `system:manage` | Principal Engineers, Platform Admins, DevOps Leads |
| **`operator`** | `logs:read`, `logs:stream`, `logs:export`, `ttl:manage` | Backend Developers, SREs, Incident Responders |
| **`auditor`** | `logs:read`, `logs:export`, `audit:read` | Security & Compliance Auditors |
| **`viewer`** | `logs:read`, `logs:stream` | Read-Only Observers, QA Engineers |

---

## Core Features

### 1. Application Logging

- **Console Output Interception:** Transparently intercepts `stdout` and `stderr` without disrupting standard terminal output or container logging pipelines.
- **Structured Framework Support:** Automatically parses JSON structures and maps severity levels from Winston, Pino (numeric levels 10–60), and Bunyan.
- **Real-Time Log Streaming:** Streams live log events to the browser dashboard via Server-Sent Events (SSE) with sub-millisecond latency.
- **In-Memory Ring Buffer:** Retains recent logs in a memory-bounded circular buffer (`RingBuffer`) with configurable capacity (default: 5,000 entries).
- **Multi-Field Filtering:** Search and filter by severity level (`error`, `warn`, `info`, `debug`), text substring, or regular expressions.

### 2. API Request and Response Observability

- **HTTP Interception:** Intercepts incoming requests and outgoing responses across Express, Fastify, and native Node.js HTTP servers.
- **Payload Inspection:** Captures sanitized request bodies and response payloads (up to 512 KB default) for post-mortem analysis.
- **Latency Tracking:** Measures request execution duration in milliseconds (`durationMs`).
- **Safe Body Sanitization:** Recursively sanitizes JSON objects with circular reference protection (`WeakSet`) and depth limits, preventing call stack overflow crashes on ORM instances (Sequelize, Mongoose, TypeORM).
- **Query Parameter Redaction (SEC-07):** Automatically masks sensitive query strings (`token`, `secret`, `password`, `key`, `auth`) in captured URLs.
- **Route Exclusions:** Exclude high-frequency health endpoints or sensitive routes via globs (`/api/auth/*`), RegExps, predicates, or dynamically via the UI dashboard.

### 3. Application Health & System Diagnostics

- **Dual-Tier Health Endpoint (SEC-05):** Minimal public `/api/health` probe for Kubernetes/load-balancer liveness checks; authenticated requests receive full diagnostics.
- **System Memory Metrics:** Real-time visibility into heap used, heap total, RSS, and heap usage percentage.
- **Runtime Metrics:** Uptime duration counter, Node.js runtime version, process ID (PID), OS platform, and CPU architecture.
- **Database & Telemetry Health:** Storage connection state, dialect (`sqlite` / `mysql` / `postgres`), buffer utilization percentage, and throughput per second.

### 4. Operations & Security

- **Zero Runtime Dependencies:** Exactly `dependencies: {}`. Zero supply-chain attack surface and pristine `npm audit` reports.
- **Encrypted SQL Storage:** Encrypted local SQLite storage (`node:sqlite`) with auto-synchronized encrypted SQL file mirroring, MySQL, or PostgreSQL / TimescaleDB.
- **Dashboard Light & Dark Themes:** Includes a newly introduced **Light Theme** in the web dashboard for comfortable viewing in bright environments, alongside the classic dark theme.
- **Data Protection:** Built-in AES-256-GCM symmetric encryption for stored payloads and `crypto.scrypt` password hashing with unique 16-byte salts.
- **Complete Dashboard RBAC & User Login Security:** All dashboard routes and APIs are gated by server-side validated sessions (`HttpOnly` signed cookies, explicit logout revocation, idle + absolute timeouts, dual IP + account brute-force rate limiting, audit logging, instant session/`tokenVersion` revocation on password change or account deactivation) and 4 built-in RBAC role tiers (`admin`, `operator`, `auditor`, `viewer`) plus custom role permission mappings.
- **Reverse Proxy Hardening (SEC-10):** Direct TCP socket extraction by default, trusted right-to-left X-Forwarded-For traversal, and dual-keyed login throttling (IP + account).
- **Request Body Bounding (SEC-09):** Hard memory bounding on request streams with immediate listener detachment and HTTP 413 responses.
- **CLI Password Recovery:** Emergency root password recovery tool (`npx tracernest-reset-admin`).

### 5. Alerts & Integrations

- **Zero-Dependency SMTP Email:** Pure Node.js TLS/TCP client for dispatching incident reports to team inboxes.
- **Microsoft Teams Incoming Webhooks:** Formats and dispatches incident Adaptive Cards directly to Teams channels.
- **Automated Cooldown Throttling:** Built-in 30-second cooldown per channel prevents notification flooding during cascade failures.
- **Interactive UI Testing:** Operators can trigger live test alerts directly from dashboard settings.

```text
┌─────────────────┐
│ Telemetry Event │
└────────┬────────┘
         ▼
┌─────────────────────────┐
│   Memory RingBuffer     │──────► Live SSE Stream (Dashboard)
└────────┬────────┬───────┘
         │        └──────────────► Encrypted SQL Store (SQLite / MySQL)
         ▼
┌─────────────────────────┐
│ Severity Check          │
│ (Level: Error / Warn)   │
└────────┬────────────────┘
         │
         ├──────[ 30s Cooldown ]──────► Zero-Dependency SMTP Email
         │
         └──────[ 30s Cooldown ]──────► Microsoft Teams Webhook
```

---

## The Complete Request Lifecycle

TracerNest instruments the request-response lifecycle from entry to exit:

```text
┌────────────────────────────────────────────────────────────────────────┐
│ 1. Incoming HTTP Request                                               │
└───────────────────────────────────┬────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ 2. TracerNest Middleware Interception                                  │
└───────────────────────────────────┬────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ 3. Extract Client IP (SEC-10) & Sanitize Query Strings & Headers       │
└───────────────────────────────────┬────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ 4. Buffer Request Body Stream (Memory-Bounded Capacity - SEC-09)       │
└───────────────────────────────────┬────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ 5. Application Route Execution (Controller / Business Logic)           │
└───────────────────────────────────┬────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ 6. Generate Response (res.json / res.send)                             │
└───────────────────────────────────┬────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ 7. Capture Response Body & Calculate Latency (durationMs)              │
└───────────────────────────────────┬────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ 8. Assemble Structured Telemetry Record                                │
└───────────────────────────────────┬────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ 9. Commit to Memory RingBuffer & Encrypted SQL Store (AES-256-GCM)     │
└───────────────────────────────────┬────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ 10. Live SSE Broadcast to Dashboard & Incident Alert Dispatch          │
└────────────────────────────────────────────────────────────────────────┘
```

### Realistic Execution Boundaries

- **In-Process Telemetry:** TracerNest executes inside the host Node.js application process.
- **Process Exit Boundary:** If the Node.js process terminates abruptly due to a fatal OS signal (`SIGKILL`) or native C++ addon segmentation fault before the response completes, in-flight request logging cannot finish.
- **Exception Capture:** For standard unhandled JavaScript exceptions or rejections, TracerNest's `stderr` interceptor captures the full stack trace before process exit.

---

## Debug Production Issues Without Guesswork

When a production-only bug occurs, TracerNest enables rapid triage:

1. **Locate the Failure:** Filter the live log stream by `[ERROR]` or search for the endpoint path (e.g., `/api/checkout`).
2. **Inspect the Client Context:** Identify the verified client IP, exact timestamp, and duration of the failing call.
3. **Inspect the Request Payload:** View the exact JSON body submitted by the client that triggered the edge case.
4. **Inspect the Response:** Confirm the exact HTTP status code and error payload returned.
5. **Correlate Terminal Logs:** Inspect application console logs emitted during the same execution window to trace internal service calls.
6. **Reproduce Locally:** Copy the sanitized JSON payload into a local unit test, verify the fix, and deploy with confidence.

### Current Correlation Capabilities vs. Future Enhancements

| Capability                  | Current Status                             | Description                                                                                                                                                                                                                                         |
| :-------------------------- | :----------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Timestamp Correlation**   | **Supported**                              | Millisecond-precision timestamps across HTTP requests, stdout, and stderr.                                                                                                                                                                          |
| **Client IP Association**   | **Supported**                              | Group requests and errors originating from the same client peer address.                                                                                                                                                                            |
| **Payload Inspection**      | **Supported**                              | Full request and response payload capture with recursive sensitive-data redaction.                                                                                                                                                                  |
| **Log Source Separation**   | **Supported**                              | Clear classification of `http`, `stdout`, `stderr`, and `api` log streams.                                                                                                                                                                          |
| **Request Correlation IDs** | **Supported** (Context Linking on Roadmap) | Unique tracking ID assignment and incoming `X-Request-Id` / `traceparent` header capture and indexing are supported today. Automated `AsyncLocalStorage` context propagation linking console logs to parent HTTP requests is on the v2.0.0 roadmap. |

---

## Integration Guides

> Jump to: [Express.js](#1-expressjs) &bull; [Fastify](#2-fastify) &bull; [Native HTTP](#3-native-nodejs-http-server) &bull; [Standalone Port](#4-dedicated-standalone-port-optional) &bull; [Docker](#5-docker-container-deployment) &bull; [MySQL](#6-mysql-database--connection-pool-integration) &bull; [PostgreSQL / TimescaleDB](#7-postgresql--timescaledb-integration) &bull; [Laravel 13](#8-laravel-13-telemetry--observability-integration-no-extra-ports-required) &bull; [PHP Production](#9-php--laravel-production-deployment-zero-node_modules-architecture)

### 1. Express.js

#### Middleware Ordering Rule

> [!IMPORTANT]
> **Always register `app.use(tracer.middleware())` at the VERY TOP of your middleware pipeline:**
>
> 1. **Mount BEFORE CORS:** If your `cors` middleware restricts origins (such as a domain whitelist), visiting the dashboard via your server's public or Elastic IP (`https://<elastic-ip>/api/tracernest`) will be rejected by CORS with `Origin not allowed`, causing Express to return a 500 Internal Server Error. Placing TracerNest before CORS avoids this conflict.
> 2. **Mount BEFORE Application Routes:** Express runs middleware sequentially. To capture and log incoming HTTP request bodies, status codes, and latency, TracerNest must wrap the request _before_ it reaches your route controllers.
> 3. **Never Mount AFTER Error Handlers:** Placing TracerNest below `app.use((err, req, res, next) => ...)` prevents it from receiving requests whenever any error occurs in your application.

```typescript
import express from "express";
import cors from "cors";
import { TracerNestLogger } from "tracernest-logger";

const app = express();
const PORT = process.env.PORT || 3000;

// Initialize TracerNest
const tracer = new TracerNestLogger({
  path: "/tracernest", // Dashboard mount path
  title: "Production API Monitor", // Custom UI title
  bufferSize: 5000, // Ring buffer capacity
  dataDir: "./.tracernest", // Storage directory
});

// ============================================================
// 1. MUST BE FIRST: TracerNest Logger Middleware
// ============================================================
// Captures all incoming API traffic & serves the dashboard
app.use(tracer.middleware());

// ============================================================
// 2. Application Middleware (CORS, Body Parsers, Cookies)
// ============================================================
app.use(cors({ origin: ["https://mydomain.com"], credentials: true }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ============================================================
// 3. Application Routes
// ============================================================
app.get("/api/users", (req, res) => {
  console.log("[Users] Fetching user directory");
  res.json([{ id: 1, name: "Alice" }]);
});

app.post("/api/checkout", (req, res) => {
  console.warn("[Checkout] Processing payment");
  res.status(200).json({ status: "confirmed" });
});

// ============================================================
// 4. LAST: Global Error Handling Middleware
// ============================================================
app.use((err, req, res, next) => {
  res.status(500).json({ error: "Internal Server Error" });
});

app.listen(PORT, () => {
  console.log(`Server: http://localhost:${PORT}`);
  console.log(`TracerNest: http://localhost:${PORT}/tracernest`);
});
```

### 2. Fastify

```typescript
import Fastify from "fastify";
import { TracerNestLogger } from "tracernest-logger";

const fastify = Fastify();
const tracer = new TracerNestLogger({ path: "/tracernest" });

fastify.addHook("onRequest", async (req, reply) => {
  const handled = await tracer.handleRequest(req.raw, reply.raw);
  if (handled) reply.hijack();
});

fastify.listen({ port: 3000 });
```

### 3. Native Node.js HTTP Server

```typescript
import { createServer } from "node:http";
import { TracerNestLogger } from "tracernest-logger";

const tracer = new TracerNestLogger({ path: '/tracernest', telemetry: false });

const server = createServer(async (req, res) => {
  const handled = await tracer.handleRequest(req, res);
  if (handled) return;

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ message: "Hello World" }));
});

tracer.attach(server);
server.listen(3000);
```

### 4. Dedicated Standalone Port (Optional)

```typescript
import { TracerNestLogger } from "tracernest-logger";

const tracer = new TracerNestLogger({ path: '/tracernest', telemetry: false });

// Listen on an isolated internal port
tracer.listen(8001, "127.0.0.1", () => {
  console.log(
    "TracerNest standalone dashboard: http://127.0.0.1:8001/tracernest",
  );
});
```

### 5. Docker Container Deployment

When running in containerized environments (Docker, Kubernetes, AWS ECS, Google Cloud Run):

> [!IMPORTANT]
> **MANDATORY IN CONTAINERS: Pass `masterKey` During Initialization**
>
> TracerNest is an npm library package and does not fetch or parse `.env` files directly.
>
> In containerized deployments, container filesystems are **ephemeral**. If no `masterKey` is passed into the constructor, TracerNest generates a random local key file (`.master.key`) inside the container directory, which is permanently lost whenever a container is recreated, restarted on a new node, or redeployed during CI/CD.
>
> **You MUST pass `masterKey` explicitly in the initialization options (`new TracerNestLogger({ masterKey: '...' })`).**
>
> Passing `masterKey` during initialization ensures:
>
> 1. **Persistence When Containers Are Created Newly**: When a new container is deployed or replaced, it initializes with the exact same key without breaking existing encrypted data.
> 2. **Continuous Decryption of Alert Secrets**: Encrypted Slack/Teams webhooks and SMTP email passwords remain decryptable across all container lifecycles.
> 3. **Consistent Multi-Pod Clustering**: Multiple horizontally scaled containers/pods share the identical cryptographic secret.
> 4. **Zero Session Disruption**: Existing operator sessions and stateless HMAC tokens remain valid without forcing administrators to re-authenticate.

#### Initialization in `app.js` / `server.ts`

```typescript
import { TracerNestLogger } from "tracernest-logger";

const tracer = new TracerNestLogger({
  // Mandatory in containers: pass persistent 32+ char key to ensure it stays across container recreations
  masterKey: "c8f1e4a7b2d5e8f3a1b4c7d0e3f6a9b2c5d8e1f4a7b0c3d6e9f2a5b8c1d4e7f0",

  // Custom storage directory (optional, default: './.tracernest')
  folder: "./.tracernest",

  // Database dialect ('sqlite' or 'mysql')
  dialect: "mysql",
  mysql: {
    pool: dbPool,
  },
});
```

#### Dockerfile & Docker Compose Example

```dockerfile
FROM node:22-alpine
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

# Ensure data directory has write permissions for SQLite WAL & encryption keys
RUN mkdir -p /app/.tracernest && chown -R node:node /app/.tracernest
VOLUME ["/app/.tracernest"]

USER node
EXPOSE 3000

CMD ["node", "dist/server.js"]
```

```yaml
# docker-compose.yml
version: "3.8"
services:
  app:
    build: .
    ports:
      - "3000:3000"
    environment:
      - NODE_ENV=production
    volumes:
      # Persistent volume for local SQLite database & keys
      - tracernest_data:/app/.tracernest

volumes:
  tracernest_data:
```

> [!TIP]
> **Docker Staging Checklist:**
>
> - Ensure Node.js `>= 22.5.0` is used for native SQLite (`node:sqlite`).
> - **Mandatory:** Pass a persistent 32+ character `masterKey` in initialization options so encryption keys persist across container recreations.
> - Mount a volume to `/app/.tracernest` so SQLite databases, audit trails, and journals persist if not using MySQL.
> - For multi-replica/auto-scaled deployments, point `dialect: 'mysql'` to your shared database so all pods share identical telemetry and user sessions.

### 6. MySQL Database & Connection Pool Integration

For multi-instance, auto-scaled clusters, Kubernetes pods, or PM2 cluster mode, point TracerNest to a shared MySQL database. Because TracerNest strictly maintains **zero runtime dependencies**, it connects directly using your application's existing `mysql2` connection pool without forcing additional driver installations.

#### Option A: Passing an Existing `mysql2` Connection Pool (Recommended)

Pass your application's existing `mysql2` connection pool directly into `mysql.pool`. TracerNest will reuse your existing database connections, minimizing connection overhead:

```typescript
import mysql from "mysql2/promise"; // or 'mysql2'
import { TracerNestLogger } from "tracernest-logger";

// 1. Create your application's standard MySQL connection pool
const dbPool = mysql.createPool({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});

// 2. Pass the existing pool into TracerNest
const tracer = new TracerNestLogger({
  path: "/tracernest",
  dialect: "mysql",
  mysql: {
    pool: dbPool, // Reuses your existing connection pool
  },
  tablePrefix: "tracenest_", // Optional custom prefix (default: 'tracenest_')
});

app.use(tracer.middleware());
```

#### Option B: Standalone MySQL Credentials

If you prefer TracerNest to manage its own database connection:

```typescript
const tracer = new TracerNestLogger({
  path: "/tracernest",
  dialect: "mysql",
  mysql: {
    host: process.env.DB_HOST || "127.0.0.1",
    port: 3306,
    user: process.env.DB_USER || "tracernest_user",
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || "production_logs",
    ssl:
      process.env.NODE_ENV === "production"
        ? { rejectUnauthorized: true }
        : false,
  },
  tablePrefix: "prod_telemetry_",
});
```

> [!TIP]
> **Automatic SQLite-to-MySQL Migration & Zero-Config Upgrades**:
>
> - **Seamless Auto-Migration**: If you change the initialization in `app.js` from SQLite to MySQL (`dialect: 'mysql'`), TracerNest automatically detects your existing SQLite database and migrates all data—including user accounts, encrypted alert integrations, audit logs, and historical terminal & HTTP logs—directly into MySQL.
> - **Automatic SQLite Cleanup with Master Key Preservation**: Once migration to MySQL completes successfully, all SQLite files (`.sqlite`, `.sqlite-wal`, `.sqlite-shm`, `.sql`) are safely deleted to prevent outdated files from lingering in your project or container. **The persistent master key (`.master.key`) is strictly preserved** so your AES-256-GCM encryption tokens and secrets remain intact.
> - **Continuous Schema Auto-Updates**: When new versions of TracerNest are installed, any newly added tables or columns (`ALTER TABLE ... ADD COLUMN ...`) are automatically applied upon startup with zero manual migration scripts or maintenance downtime.

### 7. PostgreSQL & TimescaleDB Integration

TracerNest supports **PostgreSQL** and **TimescaleDB** with zero runtime dependencies, using either its built-in native PostgreSQL wire-protocol v3 connection pool (`SCRAM-SHA-256`, TLS/SSL) or an externally supplied `pg.Pool` / `pg.Client`.

#### Option A: Connection String (`postgres://` or `postgresql://`)

```typescript
import { TracerNestLogger } from "tracernest-logger";

const tracer = new TracerNestLogger({
  dialect: "postgres",
  postgres: {
    connectionString: process.env.DATABASE_URL, // postgres://user:pass@host:5432/tracernest?sslmode=require
    max: 15, // Built-in connection pool size
  },
  tablePrefix: "prod_telemetry_",
});
```

#### Option B: TimescaleDB Hypertables, Partitioning & Retention Policies

```typescript
const tracer = new TracerNestLogger({
  dialect: "postgresql",
  postgres: {
    connectionString: process.env.TIMESCALE_URL,
    timescaledb: {
      enabled: true,
      timeColumn: "recorded_at", // Optional TIMESTAMPTZ column (default: 'timestamp' BIGINT)
      chunkTimeInterval: "1 day",
      retentionInterval: "30 days",
      hypertables: ["logs", "audit"],
      createExtension: true,
    },
  },
});
```

> [!TIP]
> **Automatic SQLite-to-PostgreSQL Migration & Graceful Fallback**:
>
> - Switching from `dialect: 'sqlite'` to `dialect: 'postgres'` automatically migrates existing users, encrypted alerts, audit logs, and telemetry logs into PostgreSQL, cleans up `.sqlite`/`.sql` files, and preserves `.master.key`.
> - If `timescaledb.enabled` is `true` on a standard PostgreSQL server without the TimescaleDB extension installed, TracerNest automatically falls back to standard PostgreSQL tables and indexes.

### 8. Laravel 13 Telemetry & Observability Integration (No Extra Ports Required)

TracerNest provides native, first-class telemetry observability and real-time flight recording for **Laravel 13** (as well as Laravel 12 and 11).

> [!IMPORTANT]
> **NO EXTRA PORTS REQUIRED**: You do **NOT** need to open any extra port or run a separate background process. TracerNest mounts directly inside your existing Laravel application on the **exact same port** (e.g. `http://localhost:8000/tracernest` or `https://myapp.com/tracernest`). **Zero extra ports, zero background daemons, and zero cloud subscriptions.**

#### 🏛️ Single-Port Architecture in Laravel 13

```text
+-----------------------------------------------------------------------------------+
|                        Client Browser / Mobile App / API                          |
+-----------------------------------------------------------------------------------+
                                         │
                                         ▼ [Single Application Port: e.g. 8000 / 443]
+───────────────────────────────────────────────────────────────────────────────────+
| Laravel 13 Application Runtime (PHP 8.2+ / Octane / FrankenPHP / Nginx)           |
|                                                                                   |
|  ┌─────────────────────────────────────────────────────────────────────────────┐  |
|  │ Laravel Router                                                              │  |
|  └───────┬─────────────────────────────────────────────────────────────┬───────┘  |
|          │                                                             │          |
|          ▼ [Standard API & Web Routes]                                 ▼ [/tracernest/*]
|  ┌────────────────────────────────────────┐       ┌────────────────────────────┐  |
|  │ TracerNestMiddleware                   │       │ TracerNestController       │  |
|  │ • Intercepts Method, URL, Status       │       │ • Serves Embedded SPA UI   │  |
|  │ • Captures Duration (0.01ms precision) │       │ • Streams Real-time SSE    │  |
|  │ • Redacts Passwords, Tokens & Cards    │       │ • Executes Filter Queries  │  |
|  │ • Respects Body Size & Excluded Routes │       │ • Authenticates Operators  │  |
|  └───────────────────┬────────────────────┘       └────────────┬───────────────┘  |
|                      │                                         │                  |
|                      ▼                                         ▼                  |
|  ┌─────────────────────────────────────────────────────────────────────────────┐  |
|  │ Shared Database Connection (Laravel DB::connection())                       │  |
|  │ Table: tracenest_logs (Zero Network Overhead / 0ms Direct Insert)           │  |
|  └─────────────────────────────────────────────────────────────────────────────┘  |
+───────────────────────────────────────────────────────────────────────────────────+
```

#### Step 1: Install Package

Choose either Composer or npm:

```bash
# Method A: Via Composer (Laravel Package Auto-Discovery)
composer require tracernest/tracernest-logger

# Method B: Via npm
npm install tracernest-logger
```

#### Step 2: Automated Scaffolding & Kernel Definition

TracerNest **automatically creates** all required files on runtime and defines the middleware in your Kernel:

- **`config/tracernest.php`** — Auto-created on runtime if not present.
- **`app/Http/Controllers/TracerNestController.php`** — Auto-created on runtime if not present.
- **`app/Http/Middleware/TracerNestMiddleware.php`** — Auto-created on runtime if not present.
- **`app/Logging/TracerNestMonologHandler.php`** — Auto-created on runtime if not present.
- **Kernel Registration** — Automatically injects `TracerNestMiddleware` into `bootstrap/app.php` (Laravel 11/12/13) or `app/Http/Kernel.php` (Laravel 9/10), and binds dynamically in memory.

You can also trigger the automated installer explicitly via CLI:

```bash
# If using npm:
npx tracernest-install-laravel

# If using Composer / Artisan:
php artisan tracernest:install
```

#### Step 3: Register in Laravel 13

1. **Routes Registration (`routes/web.php`):** If installed via Composer, routes are loaded automatically. If installed via npm, ensure `routes.php` is mounted in `routes/web.php`:

```php
use Illuminate\Support\Facades\Route;

// Mount TracerNest Dashboard directly on your existing Laravel port
require base_path('node_modules/tracernest-logger/integrations/laravel/routes.php');
```

2. **In `bootstrap/app.php`**, register the telemetry middleware:

```php
return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        api: __DIR__.'/../routes/api.php',
        commands: __DIR__.'/../routes/console.php',
        health: '/up',
    )
    ->withMiddleware(function (Middleware $middleware) {
        // Automatically capture incoming HTTP requests, response payloads & durations
        $middleware->append(\App\Http\Middleware\TracerNestMiddleware::class);
    })
    ->create();
```

#### Step 4: Setting Options in Laravel 13

TracerNest provides full control over telemetry capture, storage, and redaction. You can configure options either through **Environment Variables (`.env`)** or in **`config/tracernest.php`**.

##### A. Via Environment Variables (`.env`)

```ini
# Enable/disable telemetry globally (default: true)
TRACERNEST_ENABLED=true

# Storage Mode: 'database' (direct MySQL/SQLite, recommended) or 'http' (remote ingest)
TRACERNEST_MODE=database

# Custom database connection from config/database.php (null uses default connection)
TRACERNEST_DB_CONNECTION=mysql

# Database table prefix (default: 'tracenest_')
TRACERNEST_TABLE_PREFIX=tracenest_

# URL path where dashboard is mounted (default: '/tracernest')
TRACERNEST_PATH=/tracernest

# Master signing & encryption key (defaults to your APP_KEY)
TRACERNEST_KEY=base64:your-laravel-app-key-here

# Log retention TTL in days (0 = retain indefinitely)
TRACERNEST_RETENTION_DAYS=30

# Maximum request & response body capture size in bytes (default: 65536 = 64KB)
TRACERNEST_BODY_LIMIT=65536

# Remote ingestion endpoint (only used when TRACERNEST_MODE=http)
TRACERNEST_ENDPOINT=http://127.0.0.1:8001/tracernest
```

##### B. Via Configuration File (`config/tracernest.php`)

```php
return [
    'enabled' => env('TRACERNEST_ENABLED', true),
    'mode' => env('TRACERNEST_MODE', 'database'),
    'connection' => env('TRACERNEST_DB_CONNECTION', null),
    'table_prefix' => env('TRACERNEST_TABLE_PREFIX', 'tracenest_'),
    'path' => env('TRACERNEST_PATH', '/tracernest'),
    'key' => env('TRACERNEST_KEY', env('APP_KEY')),

    // Exclude health checks, internal routes, and high-frequency polling:
    'exclude_routes' => [
        '/up',                      // Laravel 11/12/13 health check
        '/healthz',                 // Kubernetes liveness probe
        '/livewire/update',         // Livewire AJAX updates
        '/sanctum/csrf-cookie',     // CSRF token generation
        '/horizon/*',               // Laravel Horizon
        '/telescope/*',             // Laravel Telescope
    ],

    // Automatically redact sensitive keys in request payloads and query strings:
    'sanitize_fields' => [
        'password',
        'password_confirmation',
        'current_password',
        'secret',
        'token',
        'api_key',
        'access_token',
        'refresh_token',
        'authorization',
        'credit_card',
        'card_number',
        'cvv',
        'cvc',
        'ssn',
    ],

    'body_size_limit' => (int) env('TRACERNEST_BODY_LIMIT', 65536),
    'retention_days' => (int) env('TRACERNEST_RETENTION_DAYS', 30),
];
```

##### C. Complete Options Reference Table

| Option Key        | `.env` Variable              | Type           | Default                              | Purpose                                                                                                                    |
| :---------------- | :--------------------------- | :------------- | :----------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| `enabled`         | `TRACERNEST_ENABLED`         | `bool`         | `true`                               | Master switch to enable or disable telemetry capture globally.                                                             |
| `mode`            | `TRACERNEST_MODE`            | `string`       | `'database'`                         | `'database'` (zero-overhead direct insert) or `'http'` (remote server ingest).                                             |
| `connection`      | `TRACERNEST_DB_CONNECTION`   | `string\|null` | `null`                               | Name of database connection from `config/database.php` (`null` = default DB).                                              |
| `table_prefix`    | `TRACERNEST_TABLE_PREFIX`    | `string`       | `'tracenest_'`                       | Prefix for generated database tables (`tracenest_logs`, `tracenest_users`).                                                |
| `path`            | `TRACERNEST_PATH`            | `string`       | `'/tracernest'`                      | URI prefix for the web dashboard on your Laravel server. Automatically synchronized with `endpoint` path if customized.    |
| `key`             | `TRACERNEST_KEY`             | `string`       | `env('APP_KEY')`                     | Secret key used for HMAC session tokens and AES-256-GCM payload encryption.                                                |
| `endpoint`        | `TRACERNEST_ENDPOINT`        | `string`       | `'http://127.0.0.1:8001/tracernest'` | Target URL when operating in remote `'http'` mode. Routing prefix is automatically synchronized to prevent 404s.           |
| `expose_root_api` | `TRACERNEST_EXPOSE_ROOT_API` | `bool`         | `true`                               | Registers `/api/logs/ingest` and `/api/ingest` as root fallbacks to prevent 404s when microservices omit the route prefix. |
| `exclude_routes`  | &mdash;                      | `array`        | `['/up', ...]`                       | Array of route paths or wildcards (`'/horizon/*'`) excluded from capture.                                                  |
| `sanitize_fields` | &mdash;                      | `array`        | `['password', ...]`                  | Parameter keys masked with `••••••••••••` before saving.                                                                   |
| `body_size_limit`    | `TRACERNEST_BODY_LIMIT`      | `int`          | `65536` (64 KB)                      | Byte limit for request and response body storage to protect database RAM.                                                  |
| `buffer_size`        | `TRACERNEST_BUFFER_SIZE`     | `int`          | `5000`                               | Buffer capacity reference used by dashboard metrics (`5000` default).                                                      |
| `max_persisted_logs` | `TRACERNEST_MAX_LOGS`        | `int`          | `5000`                               | Production-safe default cap on persisted logs when unset (`5000` logs).                                                    |
| `retention_days`     | `TRACERNEST_RETENTION_DAYS`  | `int`          | `30`                                 | Number of days to retain logs before automated expiration (`expires_at`).                                                  |

#### Step 5: Laravel Monolog 3 Logging Integration (Optional)

To also capture standard Laravel logs (`Log::info()`, `Log::error()`, `Log::warning()`) and PHP exception stack traces:

1. Copy the Monolog handler:

```bash
mkdir -p app/Logging
cp node_modules/tracernest-logger/integrations/laravel/TracerNestMonologHandler.php app/Logging/
```

2. In `config/logging.php`, add `tracernest` to your logging channels:

```php
'channels' => [
    'stack' => [
        'driver' => 'stack',
        'channels' => ['single', 'tracernest'],
        'ignore_exceptions' => false,
    ],

    'tracernest' => [
        'driver' => 'custom',
        'via' => \App\Logging\TracerNestMonologHandler::class,
        'level' => env('LOG_LEVEL', 'debug'),
    ],
],
```

#### Step 6: Access Your Dashboard

Start your Laravel server (`php artisan serve`, Laravel Herd, FrankenPHP, Docker, or Nginx):

Navigate in your browser to: **`http://localhost:8000/tracernest`**

- **Zero new ports opened.**
- **Zero extra servers or background daemons** — runs completely inside your existing Laravel server, using non-blocking `terminate()` logging, `StartSession`-free API routes, `cli-server`-safe SSE rollover, and 2s micro-cached `/api/metrics`, `/api/health`, and `/api/runtime/metrics` endpoints (in `v2.1.8`, run `npx tracernest-install-laravel --force` to update published files).
- Intercepts all incoming API requests and visualizes execution times, status codes, and payloads live in real time.
- Mounts all 25+ endpoints on your port (Authentication, RBAC User Management, Live SSE Log Streaming, Payload Decryption, NDJSON Export, System Health, Metrics, Retention Policies, Alert Integrations, and Excluded Routes).

_For the complete routing table, Monolog 3 integration, and Docker examples, see the [Laravel 13 Documentation & Route Catalog](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/laravel.md)._

---

### 9. PHP & Laravel Production Deployment (Zero node_modules Architecture)

A common operational question when deploying TracerNest with PHP and Laravel to production environments (Docker, Laravel Forge, Vapor, Ploi, AWS ECS/EKS, Apache, or Nginx) is:

> **Q: Will `node_modules` be accessible or required on the production PHP server?**  
> **A: NO.** In production PHP deployments, **`node_modules` is NEVER required, NEVER accessed by web clients, and does NOT need to be deployed.**

#### Why `node_modules` is Not Needed in Production

1. **Self-Contained Standalone PHP Code**: When installed via `npx tracernest-install-laravel` or Composer auto-discovery, all required components are scaffolded directly into your application repository:
   - `config/tracernest.php` &mdash; Application configuration
   - `app/Http/Controllers/TracerNestController.php` &mdash; Telemetry & Auth controller
   - `app/Http/Controllers/dashboard.html` &mdash; Standalone single-file UI asset
   - `app/Http/Middleware/TracerNestMiddleware.php` &mdash; Non-blocking telemetry capture
   - `app/Logging/TracerNestMonologHandler.php` &mdash; Laravel Monolog 3 logger
   - `routes/tracernest.php` &mdash; Complete operations route definitions
2. **Web Server Security Boundary**: Standard Nginx and Apache configurations point the document root strictly to `public/` and block access to parent directories and `node_modules/`. TracerNest does **not** rely on Nginx serving static files from disk; it renders the dashboard directly via `TracerNestController@dashboard` through Laravel's standard index pipeline (`index.php?$query_string`).
3. **Automated Standalone Routes Mount**: In your `routes/web.php`, TracerNest mounts with native fallback:
   ```php
   // TracerNest Operations Dashboard & Telemetry Routes
   if (file_exists(base_path('routes/tracernest.php'))) {
       require base_path('routes/tracernest.php');
   } elseif (file_exists(base_path('node_modules/tracernest-logger/integrations/laravel/routes.php'))) {
       require base_path('node_modules/tracernest-logger/integrations/laravel/routes.php');
   }
   ```
   Because `routes/tracernest.php` lives directly inside your project's `routes/` directory, Laravel loads it natively without touching `node_modules`.

#### Step-by-Step Production Deployment Workflow

1. **Commit Scaffolded Files to Git**:
   ```bash
   git add config/tracernest.php app/Http/Controllers/TracerNestController.php \
           app/Http/Controllers/dashboard.html app/Http/Middleware/TracerNestMiddleware.php \
           app/Logging/TracerNestMonologHandler.php routes/tracernest.php routes/web.php
   git commit -m "feat(telemetry): add TracerNest standalone telemetry flight recorder"
   ```
2. **Exclude `node_modules` from Production Deployments**:
   Ensure `node_modules/` is listed in your `.gitignore` and `.dockerignore`. Your production container or server does not need Node.js or npm installed at runtime.
3. **Standard PHP Production Deploy Commands**:
   In your CI/CD pipeline, Laravel Forge deployment script, or Dockerfile:

   ```bash
   # Install PHP dependencies without dev packages
   composer install --no-dev --optimize-autoloader

   # Cache configurations and routes for maximum performance
   php artisan config:cache
   php artisan route:cache

   # Start server (FrankenPHP, PHP-FPM, Octane, or Nginx)
   ```

4. **Environment Configuration (`.env`)**:
   ```dotenv
   TRACERNEST_ENABLED=true
   TRACERNEST_TELEMETRY=false
   TRACERNEST_MODE=database
   TRACERNEST_DB_CONNECTION=mysql
   TRACERNEST_PATH=/tracernest
   TRACERNEST_RETENTION_DAYS=30
   TRACERNEST_BODY_LIMIT=65536
   ```

_TracerNest is 100% operational in production with zero npm runtime dependencies and zero external background daemons._

---

## Storage Folder Initialization Options

You can specify where TracerNest initializes its storage files (SQLite database, synchronized mirrors, and the persistent `.master.key` encryption file) using any of the following configuration aliases:

```typescript
const tracer = new TracerNestLogger({
  folder: "./my-telemetry-storage", // Primary option: custom directory path
  // Aliases supported:
  // storageDir: './my-telemetry-storage',
  // initFolder: './my-telemetry-storage',
  // dataDir: './my-telemetry-storage',
});
```

All database files and the persistent encryption key `.master.key` (with restricted permissions `0600`) will be cleanly initialized inside this folder.

---

## Log Persistence & Restart Recovery

By default, **all terminal logs (`process.stdout`, `process.stderr`, `console.log`, `console.error`) and intercepted HTTP request/response logs are automatically persisted** to your database (`SQLite` or `MySQL`).

- **Persistence Across Restarts**: When your Node.js server restarts (or restarts in PM2, Docker, or Kubernetes), TracerNest automatically reloads the most recent historical logs into memory on startup so your telemetry timeline remains continuous without losing any past logs.
- **Dual-Tier Performance**: High-frequency logs are appended to an in-memory circular ring buffer for sub-millisecond SSE streaming and instant dashboard rendering, while asynchronously persisting indexed records to SQLite/MySQL.
- **Configurable Retention**: Historical logs are automatically bounded in SQL storage by `maxPersistedLogs` (default: `5,000` rows, oldest pruned cleanly on overflow & periodic sweep) and `ttl` policies (`defaultTtlSeconds` and pattern/level/source `rules[]`; default built-in rules expire `debug` logs after `1h` and HTTP `info` logs after `24h` while retaining `warn`/`error` until `maxPersistedLogs` or explicit TTL rules apply). In memory, logs are bounded by both entry count (`bufferSize`, default: `5,000`) and byte budget (`maxMemoryBytes`).

```typescript
const tracer = new TracerNestLogger({
  persistLogs: true, // Enabled by default (set false for memory-only mode)
  maxPersistedLogs: 5000, // Max historical logs to retain in database (default: 5,000)
  bufferSize: 5000, // In-memory hot buffer capacity (default: 5,000)
  dataDir: "./.tracernest", // SQLite database and encryption key directory
});
```

---

## Configuration Reference

```typescript
const tracer = new TracerNestLogger({
  path: '/tracernest',              // Dashboard mounAt path (default: '/tracernest')
  telemetry: false,                 // Optional boolean (`true` = opt-in anonymous stats, `false`/omitted = disabled)
  environment: process.env.NODE_ENV, // Optional app environment label when telemetry is enabled
  apiPrefix: '/api',                // Optional gateway prefix (e.g. '/api' for Nginx reverse proxies)
  publicPath: '/api/tracernest',    // Optional external browser path (auto-detected if omitted)
  title: 'Production Telemetry',    // Dashboard browser tab title
  bufferSize: 5000,                 // Circular in-memory buffer capacity
  persistLogs: true,                // Persist terminal logs (stdout/stderr) & HTTP logs across server restarts
  maxPersistedLogs: 5000,           // Maximum historical logs retained in SQLite/MySQL (default: 5,000)
  folder: './.tracernest',          // Dedicated initialization folder (aliases: storageDir, initFolder, dataDir)
  initialAdmin: {                   // Optional pre-seeded admin (eliminates interactive web setup)
    username: 'admin',
    password: 'MasterPassword123!'
  },
  disableSetupApi: false, // Set true to disable POST /api/auth/setup in production
  encryptionKey: "your-32-character-payload-encryption-key", // 32+ char AES-256-GCM key to encrypt HTTP request & response payloads
  masterKey: "your-32-character-master-encryption-key", // MANDATORY in containers: 32+ char master key (ensures key persists on recreation)
  dialect: "sqlite", // 'sqlite' | 'mysql' | 'postgres' | 'postgresql'
  mysql: {
    // Optional MySQL configuration (when dialect is 'mysql')
    pool: dbPool, // Existing mysql2 connection pool (or host, port, user, password, database)
  },
  postgres: {
    // Optional PostgreSQL & TimescaleDB configuration (when dialect is 'postgres')
    connectionString: process.env.DATABASE_URL, // or host/port/user/password/database or external pg.Pool
    timescaledb: {
      enabled: true,
      chunkTimeInterval: "1 day",
      retentionInterval: "30 days",
    },
  },
  tablePrefix: "tracenest_", // Persistent SQL table name prefix (default: 'tracenest_')
  trustProxy: false, // Reverse proxy trust (false | true | string[] | CIDR)
  maxHttpBodyBytes: 524288, // Max request/response body capture (512 KB)
  interceptStdout: true, // Intercept console.log
  interceptStderr: true, // Intercept console.error
  interceptHttp: true, // Intercept HTTP request & response payloads
  encryptPayloads: true, // Encrypt shared request/response payloads in telemetry (auto-enabled by default)
  sensitiveHeaders: ["x-secret"], // Custom header names to redact
  sensitiveFieldKeys: ["card_no"], // Custom JSON keys to redact
  excludeRoutes: ["/healthz"], // Routes excluded from HTTP logging
  gracefulShutdown: true, // Automatic SIGINT/SIGTERM handling
});
```

_For comprehensive options and advanced settings, visit the [Configuration Reference Guide](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/configuration.md)._

---

## Privacy-First Usage Telemetry

TracerNest includes a lightweight, **strictly opt-in** usage telemetry option to measure real-world package adoption, runtime versions, and database dialect usage without touching your application logs or sensitive data.

> **Consent Notice:** Telemetry helps improve TracerNest by collecting limited usage statistics without collecting application logs, request data, credentials, or sensitive information.

- **Optional Preference (`telemetry?: boolean`):** Disabled by default (`false` when omitted / `undefined` / `null`). Set `telemetry: true` (Node.js) or `TRACERNEST_TELEMETRY=true` (Laravel) to opt in, or `false` to opt out cleanly without a one-time informational notice.
- **Backward Compatibility:** If omitted (`undefined` / `null`), telemetry stays **disabled** (`false`), sends **zero** outbound requests, and prints a one-time informational consent notice.
- **Strictly Limited Payload:** When enabled, collects only a randomly generated persistent UUID (`installationId`), `packageVersion`, `runtimeVersion`, `framework`, `storageAdapter`, and `environment` — an activation event on first initialization plus one deduplicated 24-hour heartbeat.
- **Easy Opt-Out & Data Deletion:** Switch `telemetry: false` anytime, call `await tracer.deleteTelemetryData()` (Node.js) / `TracerNestTelemetry::deleteRemoteData()` (Laravel), or issue a credential-authenticated `DELETE /v1/installations/:installationId` request against `https://telemetry.tracernest.online` ([Cloudflare Worker & Backblaze B2 S3 collector](https://github.com/ankit-kumar-khandelwal/tracernest-logger/tree/main/cloudflare-telemetry)).
- **Documentation & Policy:** See the [Telemetry Guide](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/telemetry.md) and [Privacy Policy](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/privacy-policy.md).

---

## Security & Privacy

TracerNest is hardened against common web and API attack vectors:

- **AES-256-GCM Payload Encryption:** All captured HTTP request and response bodies are encrypted using the initialization `encryptionKey` (or `masterKey`/`secret`). Ciphertext payloads remain encrypted across RAM buffers, exports, and SSE streams, decryptable on-demand via the dashboard or `POST /api/logs/decrypt`.
- **Scrypt Password Hashing:** Credentials protected by native `crypto.scrypt` with unique salts.
- **Timing-Safe Verification (SEC-01):** Constant-time hash verification via `crypto.timingSafeEqual`.
- **Server-Side Session Management & Timeouts:** Persistent session records enforce explicit logout revocation (`POST /api/auth/logout`), configurable idle (`sessionIdleTimeoutSeconds`, default `1800`s) and absolute (`sessionDurationSeconds`, default `86400`s) timeouts, and `HttpOnly` cookie transport without browser `sessionStorage` tokens.
- **Session Revocation (SEC-02):** Immediate session and `tokenVersion` invalidation on password change, account deactivation (`POST /api/users/:id/deactivate`), user deletion, or role modification.
- **Sanitized Error Responses:** HTTP handlers suppress stack traces, SQL errors, and server paths (`ClientValidationError` static mapping only).
- **Stream Bounding (SEC-09):** Memory bounds on request streams with immediate listener detachment and HTTP 413 responses.
- **Proxy Header Defense (SEC-10):** Direct TCP socket IP extraction by default and reverse traversal from trusted proxy ends.
- **Dual Login Throttling (SEC-10):** Independent IP-level and account-level rate limiting on login attempts.
- **Content Security Policy (CSP):** Embedded dashboard serves strict CSP headers.

### Socket.dev & Supply-Chain Security Verification

TracerNest is architected for strict static supply-chain verification on [Socket.dev](https://socket.dev/npm/package/tracernest-logger):

- **Zero Runtime Dependencies (`dependencies: {}`):** Zero attack surface for nested dependency takeovers, malicious typosquats, or prototype pollutions.
- **Strict Opt-In Adoption Telemetry Only:** Application logs, requests, credentials, and PII **never** leave your host machine. Optional anonymous package adoption telemetry (`installationId`, versions, framework, storage adapter, environment) is **off by default** and runs only when explicitly opted in via `telemetry: true`.
- **Verified Release Ownership & Provenance (`2.0.1+`):** Package releases published by an added collaborator (`2.0.1` onward) are from an **authenticated, authorized maintainer** explicitly granted publish permissions on npm and GitHub. All releases enforce 2FA and CI/CD cryptographic **npm Provenance** (`npm publish --provenance` via [`.github/workflows/publish.yml`](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/.github/workflows/publish.yml)) verifiable via `npm audit signatures`.

#### Detailed Capability & Static Alert Analysis (Network Access, Filesystem Access, URL Strings)

| Socket Capability                                      | Modules Involved                                                                                  | Architectural Purpose & Safeguards                                                                                                                                                                                                                                                                                                                                                                         |
| :----------------------------------------------------- | :------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`networkAccess`** (`node:http`, `node:tls`, `fetch`) | `logvault.ts`, `handler.ts`, `http-logger.ts`, `server.ts`, `pg-client.ts`, `alert-dispatcher.ts`, `telemetry-client.ts` | Mounts the local dashboard/API server and intercepts host HTTP traffic (`node:http`). Optional remote PostgreSQL/TimescaleDB storage and SMTP alerting enforce strict `node:tls` (`rejectUnauthorized: true`, zero raw `node:net`). Microsoft Teams webhooks enforce `https:`, verified Microsoft/Office/Power Platform workflow/Power Platform workflow domains, and SSRF IP/IMDS blocking. Usage telemetry (`telemetry-client.ts`) is strictly opt-in (`telemetry: true`), disabled when `false` or `undefined`, and sends zero application logs or PII. |
| **`filesystemAccess`** (`node:fs`, `node:sqlite`)      | `sql-store.ts`, `install-laravel.ts`, `server.ts`                                                 | Persists local encrypted SQLite WAL files, `.sql` exports, and restricted `0600` `.master.key` files inside the host-configured `dataDir` (cleaning obsolete SQLite files only after verified MySQL/PostgreSQL migration). CLI commands scaffold Laravel integration files and read explicit `--config` paths.                                                                                             |
| **`urlStrings`**                                       | `assets/*.svg`, `constants.ts`                                                                    | Embedded dashboard UI is 100% air-gapped (`CSP default-src 'self'`). Microsoft Teams webhooks use Adaptive Card JSON without external `@context` URIs (`https://schema.org/extensions` removed). Only standard static SVG XML namespaces (`xmlns="http://www.w3.org/2000/svg"`) remain inside vector icon assets (never fetched over the network).                                                         |

For organizations running **Socket.dev CI** gates, include TracerNest's declared observability capabilities in your root `socket.yml`:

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

### Production Security Checklist

- [ ] **MANDATORY for Containers / Docker:** Pass a static 32+ character `masterKey` in TracerNest initialization options so it stays consistent across container recreations.
- [ ] Configure `trustProxy` to match your reverse proxy CIDR (or leave `false` for direct connections).
- [ ] Restrict access to the dashboard path (`/tracernest`) via VPN or reverse proxy allowlists where appropriate.
- [ ] Review `excludeRoutes` to omit sensitive authentication endpoints (`/api/auth/login`) from payload capture.
- [ ] Terminate TLS / HTTPS at your reverse proxy or load balancer.

---

## Documentation Architecture

Complete architectural guides and deep dives are available in the [`docs/`](https://github.com/ankit-kumar-khandelwal/tracernest-logger/tree/main/docs) directory:

| Guide                                                                                                                                   | Topics Covered                                                  |
| :-------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------- |
| [**Introduction & Design Goals**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/introduction.md)           | Design philosophy, problem context, and architecture.           |
| [**Getting Started Guide**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/getting-started.md)              | Detailed installation and framework setup.                      |
| [**Configuration Reference**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/configuration.md)              | Full options catalog and usage examples.                        |
| [**Application Logging**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/application-logging.md)            | Console interception, framework support, and ring buffers.      |
| [**API Observability**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/api-observability.md)                | Request/response interception, circular safety, and exclusions. |
| [**Health & Diagnostics**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/health-monitoring.md)             | Dual-tier health probes and system metrics.                     |
| [**Security & Privacy**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/security.md)                        | Threat models, remediations, and production checklists.         |
| [**Usage Telemetry Guide**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/telemetry.md) | Consent model, limited payload, 24h heartbeat, Cloudflare Worker + Backblaze B2 S3, and data deletion. |
| [**Privacy Policy**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/privacy-policy.md) | Data handling commitments, retention controls, and opt-out/erasure rights. |
| [**Production Deployment**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/deployment.md)                   | Docker, Kubernetes, Nginx, and multi-instance clusters.         |
| [**Laravel 13 Integration**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/laravel.md)                     | Native telemetry flight recorder for Laravel 13, 12 & 11.       |
| [**Troubleshooting Guide**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/troubleshooting.md)              | Solutions to common operational edge cases.                     |
| [**Architecture Guide (Overview & v2.1 Topology)**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/ARCHITECTURE.md) | End-to-end system topology, startup order, security primitives, Laravel bridge, telemetry collector, and CI/CD architecture. |
| [**Architecture Deep Dive (`docs/`)**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/architecture.md) | Internal component breakdown and memory lifecycles. |
| [**Production Debugging Playbook**](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/docs/production-debugging.md) | Step-by-step incident response playbook.                        |

---

## Versioning Policy

TracerNest Logger follows [Semantic Versioning (SemVer)](https://semver.org/):

- **Major (X.0.0):** Breaking API changes or schema modifications requiring explicit migration steps.
- **Minor (1.X.0):** New features, performance enhancements, and backward-compatible additions.
- **Patch (1.0.X):** Bug fixes, security hardening, and documentation updates.

Current Release: **`2.1.8`**

---

## Community & Contributing

We welcome contributions of all forms from the community!

- **[Architecture Guide](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/ARCHITECTURE.md):** Full system architecture, data flows, storage/crypto design, and supply-chain pipeline.
- **[Project Governance, Roles & Continuity](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/GOVERNANCE.md):** Decision-making model, maintainer roles & responsibilities, 7-day access continuity plan, and bus factor (`>= 2`) policy.
- **[Contributing Guide](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/CONTRIBUTING.md):** Development setup, zero-dependency policy, DCO sign-off (`git commit -s`), and PR submission guidelines.
- **[Developer Certificate of Origin (DCO)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/DCO):** [DCO v1.1](https://developercertificate.org/) contributor certification terms required on all commits.
- **[Code of Conduct](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/CODE_OF_CONDUCT.md):** Standards and expectations for an inclusive, welcoming community.
- **[Accessibility Statement](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/ACCESSIBILITY.md):** Accessibility commitments, supported environments, and barrier reporting.
- **[Security Policy](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/SECURITY.md):** Responsible vulnerability reporting (`security@tracernest.online`) and security architecture details.
- **[Threat Model (STRIDE)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/THREAT_MODEL.md):** Assets, trust boundaries, STRIDE threat matrix, verified mitigations, and operator security assumptions.
- **[SBOM (`sbom.spdx.json`)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/sbom.spdx.json) & [VEX (`vex.json`)](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/vex.json):** Machine-readable `SPDX-2.3` Software Bill of Materials and `OpenVEX v0.2.0` vulnerability exploitability disclosures.
- **[ClusterFuzzLite & Continuous Fuzzing](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/.clusterfuzzlite/README.md):** Dependency-free Node.js fuzzing harnesses (`fuzz/`), ClusterFuzzLite config (`.clusterfuzzlite/`), and CI workflow (`cflite.yml`).
- **[Changelog](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/CHANGELOG.md):** Release history and migration notes.
- **[1-Year Roadmap](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/ROADMAP.md):** 12-month plan (`Dec 2026 – Dec 2027`) for universal npm/runtime compatibility, security hardening, and global adoption.
- **Official Contact Channels:** Maintainer (`ankit@tracernest.online`) · General Inquiries (`info@tracernest.online`) · Technical Support (`support@tracernest.online`) · Security Disclosures (`security@tracernest.online`)

---

## License

TracerNest is licensed under the [Apache License, Version 2.0](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/LICENSE). Free for use in commercial applications, open-source projects, and enterprise infrastructure.
