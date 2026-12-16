# TracerNest Privacy Policy

**Last Updated:** December 4, 2026  
**Project:** TracerNest Logger (`tracernest-logger` / `tracernest/tracernest-logger`)  
**License:** Apache License, Version 2.0 (unchanged)

---

## 1. Self-Hosted Application Data Stays 100% With You

TracerNest is a self-hosted observability dashboard and log vault. All application logs, HTTP request/response payloads, client IPs, audit trails, alert webhooks, and operator credentials captured by your application are stored **exclusively inside your own configured infrastructure** (local SQLite, MySQL, PostgreSQL/TimescaleDB, or your Laravel database).

TracerNest **never** uploads, inspects, or shares your application logs or payloads with the TracerNest maintainers or any third party.

---

## 2. Opt-In Anonymous Usage Telemetry

To help maintainers prioritize runtime compatibility, database adapters, and release stability, TracerNest offers a **strictly opt-in** usage telemetry option (`telemetry: true` in Node.js; `TRACERNEST_TELEMETRY=true` in Laravel).

- **Default / Unset Behavior:** If `telemetry` is omitted (`undefined` / `null`) or set to `false`, usage telemetry is **disabled** and **zero outbound telemetry requests** are ever made.
- **Optional Opt-In Consent:** Configuring `telemetry` is optional. You may explicitly configure `telemetry: true` to opt in or `telemetry: false` to opt out silently. When omitted (`undefined` / `null`), telemetry stays disabled and TracerNest emits a single informational notice explaining the option without sending any network request.

### Data Collected When Opted In

Only these minimal technical fields are transmitted:

| Field | Example | Purpose |
| :--- | :--- | :--- |
| `installationId` | `f47ac10b-58cc-4372-a567-0e02b2c3d479` | Random CSPRNG UUID v4 to deduplicate DAU/WAU/MAU & retention without tracking identities |
| `event` | `"activation"` or `"heartbeat"` | Distinguish initial setup from 24-hour active check-ins |
| `packageVersion` | `"2.1.10"` | Track version adoption and upgrade health |
| `runtimeVersion` | `"v22.11.0"` or `"php/8.3.6"` | Inform Node.js / PHP version support |
| `framework` | `"express"`, `"fastify"`, `"laravel/13.x"` | Guide framework adapter testing |
| `storageAdapter` | `"sqlite"`, `"mysql"`, `"postgres"`, `"timescaledb"` | Prioritize SQL adapter maintenance |
| `environment` | `"production"`, `"development"`, `"unspecified"` | Understand production vs local usage mix |
| `timestamp` | `"2026-12-04T12:00:00.000Z"` | UTC event date bucketing |

### Data Excluded From Telemetry

TracerNest's usage telemetry system **never** collects or stores:
- Application log messages, error stack traces, or console output
- HTTP request URLs, headers, cookies, query strings, or request/response bodies
- Client IP addresses, server IP addresses, hostnames, or User-Agent headers
- Credentials, API keys, `.master.key`, or database connection strings
- Names, email addresses, usernames, or any Personally Identifiable Information (PII)

---

## 3. Infrastructure & Data Processing

When opted in, events are sent asynchronously over HTTPS to `https://telemetry.tracernest.online` (TracerNest's dedicated Cloudflare Worker collector with `workers.dev` and previews disabled) and stored in a **private Backblaze B2 object storage bucket** accessed via Backblaze B2's S3-compatible API using isolated per-installation records (`installations/{uuid}.json`), partitioned pending activity queues (`pending/{YYYY-MM-DD}/{uuid}.json`), and sharded anonymous aggregate rollups (`rollups/months/{YYYY-MM}/{0..f}.json`).

To prevent spoofing and unauthorized deletion, each installation generates a local 256-bit `installationSecret`; only its salted SHA-256 hash (`secretHash`) is stored on the server (plaintext secrets are never stored or echoed). Edge rate-limit and replay-nonce checks derive short-lived salted SHA-256 cache keys in memory / PoP cache only; raw IP addresses and request headers are never written to Backblaze B2.

---

## 4. Configurable Data Retention

- Collector retention defaults to **365 days** from an installation's most recent activity date (`TELEMETRY_RETENTION_DAYS = "365"`).
- A scheduled daily cleanup job removes expired `daily/` objects, inactive `installations/` objects, and stale rollup entries automatically once the configured retention window passes.
- Operators hosting their own telemetry collector can configure `TELEMETRY_RETENTION_DAYS` in `cloudflare-telemetry/wrangler.toml`.

---

## 5. Opt-Out & Right to Deletion (Erasure)

You remain in full control of your installation data at all times:

1. **Immediate Opt-Out:** Set `telemetry: false` (Node.js) or `TRACERNEST_TELEMETRY=false` (Laravel) to halt all future events immediately.
2. **SDK Deletion Helper:**
   - Node.js: `await tracer.deleteTelemetryData()`
   - Laravel: `\TracerNest\TracerNestTelemetry::deleteRemoteData()`
3. **Direct API Deletion:** Issue `DELETE https://telemetry.tracernest.online/v1/installations/<installationId>` (with your installation's `X-TracerNest-Install-Secret`, `X-TracerNest-Timestamp`, and `X-TracerNest-Nonce` headers — or `POST /v1/installations/delete` with `{"installationId": "<uuid>"}` + matching headers) to permanently purge installation metadata, pending/daily markers, historical B2 object versions (`VersionId` + delete markers), and sharded rollup entries from private Backblaze B2 storage. UUID alone without the secret is rejected (`401`).

---

## 6. Telemetry Security & Application Isolation

TracerNest usage telemetry operates as an outbound-only, non-blocking HTTPS communication mechanism and does not provide remote access to the host application.

The telemetry collector cannot execute commands, install software, modify application configurations, access application databases, or remotely control TracerNest installations through the telemetry protocol.

The telemetry client:

- Never executes code, scripts, or commands received from the telemetry collector.
- Never accepts remote configuration or software updates through telemetry responses.
- Communicates exclusively with the configured, trusted HTTPS telemetry endpoint.
- Enforces TLS certificate validation, bounded network timeouts, and response-size limits.
- Rejects unexpected redirects and treats all remote responses as untrusted data.
- Requires no elevated system privileges.
- Introduces no additional third-party runtime dependencies.
- Is designed to isolate network failures, invalid responses, and collector unavailability from the host application.

Telemetry failures do not prevent the core logging, monitoring, storage, or dashboard functionality of TracerNest from operating.

When telemetry is disabled, no background telemetry events or automatic telemetry network requests are initiated. Explicitly requested data deletion operations may still communicate with the collector.

---

## 7. Contact Information

For privacy questions, compliance inquiries, or assistance with telemetry data deletion:

- **General & Privacy Inquiries:** `info@tracernest.online`
- **Technical Support:** `support@tracernest.online`
- **Security Disclosures:** `security@tracernest.online`
- **Project Maintainer:** Ankit Khandelwal (`ankit@tracernest.online`)
