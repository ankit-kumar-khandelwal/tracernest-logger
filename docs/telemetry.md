# Privacy-First Usage Telemetry

TracerNest includes a lightweight, **strictly opt-in**, privacy-first usage telemetry system to help maintainers understand real-world package adoption, runtime compatibility, and release stability across Node.js and Laravel environments.

---

## Consent & Opt-In Requirement

**Telemetry helps improve TracerNest by collecting limited usage statistics without collecting application logs, request data, credentials, or sensitive information.**

To keep privacy and consent transparent while preserving drop-in configuration simplicity, `telemetry?: boolean` is an **optional** boolean option in `TracerNestLoggerConfig` (and `'telemetry'` / `TRACERNEST_TELEMETRY` in Laravel `config/tracernest.php`):

| Setting | Behavior |
| :--- | :--- |
| **`telemetry: true`** (Node) / **`TRACERNEST_TELEMETRY=true`** (Laravel) | Opts in. Sends one anonymous `activation` event upon successful initialization and one deduplicated `heartbeat` every 24 hours. |
| **`telemetry: false`** (Node) / **`TRACERNEST_TELEMETRY=false`** (Laravel) | Opts out cleanly. Zero outbound telemetry requests, zero timers, and no informational notice. |
| **Omitted / `undefined` / `null`** *(Backward Compatibility)* | Treated as **disabled** (`false`). Zero outbound requests are made, and a one-time informational consent notice is displayed per installation. |

### Node.js Initialization Example

```typescript
import { TracerNestLogger } from 'tracernest-logger';

const tracer = new TracerNestLogger({
  path: '/tracernest',
  telemetry: true, // or telemetry: false to explicitly opt out
  environment: process.env.NODE_ENV
});
```

### Standalone CLI (`tracernest-server`)

```bash
# Opt in explicitly
npx tracernest-server --telemetry

# Opt out silently
npx tracernest-server --no-telemetry
```

### Laravel Initialization (`.env` / `config/tracernest.php`)

```ini
# Explicitly opt in (true) or opt out (false)
TRACERNEST_TELEMETRY=false
```

---

## Strictly Limited Data Schema

When enabled (`telemetry: true`), TracerNest transmits **only** the following 8 JSON fields:

```json
{
  "installationId": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
  "event": "activation",
  "packageVersion": "2.1.11",
  "runtimeVersion": "v22.11.0",
  "framework": "express",
  "storageAdapter": "sqlite",
  "environment": "production",
  "timestamp": "2026-12-04T12:00:00.000Z"
}
```

### What Is Collected
- **`installationId`:** A randomly generated UUID v4 created via OS CSPRNG (`crypto.randomUUID()` / PHP `random_bytes(16)`) and persisted locally in `tracernest_system_meta` / `tracenest_meta`. Never derived from IPs, hostnames, MAC addresses, machine IDs, or encryption keys.
- **`event`:** Either `'activation'` (initial setup) or `'heartbeat'` (once every 24 hours).
- **`packageVersion`:** Installed TracerNest version (e.g. `'2.1.11'`).
- **`runtimeVersion`:** Node.js version (e.g. `'v22.11.0'`) or PHP version (`'php/8.3.6'`).
- **`framework`:** Host framework label (`'express'`, `'fastify'`, `'koa'`, `'hono'`, `'nestjs'`, `'node:http'`, `'standalone'`, or `'laravel/13.x'`).
- **`storageAdapter`:** Active storage adapter (`'sqlite'`, `'mysql'`, `'postgres'`, `'timescaledb'`, or `'http'`).
- **`environment`:** Sanitized application environment name (`'production'`, `'staging'`, `'development'`, `'test'`, or `'unspecified'`).
- **`timestamp`:** ISO-8601 UTC event timestamp.

### What Is Never Collected
- Application logs (`stdout`, `stderr`, Monolog, programmatic logs)
- HTTP request paths, URLs, query parameters, headers, or bodies
- HTTP response payloads or stack traces
- Client IP addresses or server hostnames/domains
- Usernames, passwords, API keys, tokens, `.master.key`, or database credentials
- Personally Identifiable Information (PII)

---

## Performance, Deduplication & Resilience

- **Zero External Dependencies:** Uses native `fetch` + `AbortController` in Node.js and Laravel's built-in HTTP client / PHP stream fallback.
- **Asynchronous & Non-Blocking:** Dispatched via `queueMicrotask` after initialization (Node.js) or `$app->terminating(...)` after sending the HTTP response (Laravel), with short timeouts and `.unref()` timers so it never blocks requests or keeps processes alive.
- **Deduplicated:** Activation is sent once per persisted `(installationId, installationSecret)` pair, and heartbeats are rate-limited locally to at most once every ~24 hours (`86,400,000 ms` + up to 10% positive startup jitter to prevent midnight/deploy bursts), with server-side daily uniqueness enforced via partitioned Backblaze B2 queue objects (`pending/{YYYY-MM-DD}/{installationId}.json`).
- **Per-Installation Authenticated Control:** Each opted-in installation generates a random 256-bit credential (`X-TracerNest-Install-Secret`) alongside its UUID, stored only locally (`tracernest_system_meta` / `tracenest_meta` with `0600` file permissions on PHP cache fallback) and hashed via SHA-256 (`secretHash`) on the server. Heartbeats and `DELETE` erasure requests include `X-TracerNest-Install-Secret`, `X-TracerNest-Timestamp`, and `X-TracerNest-Nonce` headers (never included inside logs or telemetry bodies). If a Collector returns `401` on a heartbeat (e.g. after 365-day expiration or manual deletion), the client automatically resets activation state for the next scheduled cycle.
- **Silent Failure Isolation:** Network outages, firewall blocks, DNS errors, timeouts, or 5xx responses from the collector are silently caught and never impact application stability.

---

## Easy Opt-Out & Data Deletion Support

### 1. Opt Out Anytime
Change `telemetry: false` in `TracerNestLogger` options (or `TRACERNEST_TELEMETRY=false` in Laravel `.env`). Outbound telemetry stops immediately.

### 2. Programmatic Data Deletion (Right to Erasure)

Delete both remote Backblaze B2 objects and local telemetry metadata cleanly from code:

**Node.js:**
```typescript
await tracer.deleteTelemetryData();
```

**Laravel (PHP):**
```php
\TracerNest\TracerNestTelemetry::deleteRemoteData();
```

**Direct HTTP Deletion API (requires local installation secret or admin Bearer token):**
```bash
curl -X DELETE https://telemetry.tracernest.online/v1/installations/<YOUR_INSTALLATION_UUID> \
  -H "X-TracerNest-Install-Secret: <YOUR_INSTALLATION_SECRET>" \
  -H "X-TracerNest-Timestamp: $(date +%s)" \
  -H "X-TracerNest-Nonce: $(uuidgen)"
```

---

## Collector Architecture (Cloudflare Worker + Backblaze B2 S3)

The self-contained collector source lives in [`cloudflare-telemetry/`](../cloudflare-telemetry):

- [`cloudflare-telemetry/src/b2-s3.ts`](../cloudflare-telemetry/src/b2-s3.ts): Zero-dependency Backblaze B2 S3-compatible client using native Web Crypto API (`crypto.subtle`) AWS SigV4 signing, pure-JS RFC 1321 MD5 (`Content-MD5` for S3 batch `DeleteObjects`), optimistic concurrency via `ETag` / `If-Match`, request timeouts via `AbortController`, and XML `ListObjectsV2` / `ListObjectVersions` parsing for permanent versioned erasure.
- [`cloudflare-telemetry/src/worker.ts`](../cloudflare-telemetry/src/worker.ts): Strict allowlist validator (rejects unknown fields), per-installation 256-bit secret hashing & replay nonce/timestamp validation (`900s` window), Cloudflare free-tier `[[ratelimits]]` + PoP Cache + isolate rate limiting (`429 Retry-After`), partitioned per-installation & pending activity objects (`installations/{id}.json`, `pending/{date}/{id}.json`), resumable batched compaction with lease locks, checkpoints, ETag retries, and 16-shard monthly rollups (`rollups/months/{YYYY-MM}/{0..f}.json`), production adoption metrics, Day-1/7/30 cohort retention, constant-time Bearer auth for `/v1/stats` & `/v1/admin/*`, permanent versioned self-service/admin erasure, and scheduled retention/compaction cron.
- [`cloudflare-telemetry/wrangler.toml`](../cloudflare-telemetry/wrangler.toml): Dedicated Worker configuration (`name = "tracernest-telemetry"`, `workers_dev = false`, `preview_urls = false`, custom domain `telemetry.tracernest.online`) with Backblaze B2 endpoint vars, `[[ratelimits]]` bindings, free-tier quotas/batch settings, and `0 3 * * *` cron trigger.

### Manual Collector Provisioning (Operator Reference)

1. Provision a dedicated **Private** Backblaze B2 bucket (e.g., `tracernest-telemetry-private`) and a scoped Application Key restricted to that bucket.
2. Set `B2_S3_ENDPOINT` and `B2_REGION` in `cloudflare-telemetry/wrangler.toml` (for example `https://s3.us-west-004.backblazeb2.com` and `us-west-004`).
3. Configure secrets and deploy manually (isolated from existing Workers such as Mailflare):

```bash
cd cloudflare-telemetry
npx wrangler secret put B2_BUCKET_NAME
npx wrangler secret put B2_KEY_ID
npx wrangler secret put B2_APPLICATION_KEY
npx wrangler secret put TELEMETRY_ADMIN_TOKEN
npx wrangler deploy
```

> **Note:** Provisioning or deploying the Cloudflare Worker is strictly a manual operator step and is never run automatically by the package or build scripts. See [`cloudflare-telemetry/README.md`](../cloudflare-telemetry/README.md) for detailed bucket, endpoint, and route configuration instructions.

---

## Privacy Policy & License

- Read our full [Privacy Policy](privacy-policy.md).
- TracerNest Logger remains licensed under the [Apache License, Version 2.0](../LICENSE).
