# TracerNest Telemetry Collector (Cloudflare Worker + Backblaze B2 S3)

Privacy-first usage telemetry collector powered by **Cloudflare Workers** and **Backblaze B2** object storage via its S3-compatible API — designed to run within Cloudflare Workers and Backblaze B2 free-tier limits with zero Cloudflare D1/SQL databases and zero third-party runtime dependencies.

Live custom endpoint: **`https://telemetry.tracernest.online`** (`workers.dev` and preview URLs are disabled).

---

## Architecture Highlights

- **Zero Single-File Write Conflicts:** Stores isolated per-installation JSON (`installations/{uuid}.json`) and partitioned pending event markers (`pending/{YYYY-MM-DD}/{uuid}.json`) plus `dirty/{YYYY-MM-DD}.flag` hints. Concurrent activations across installations never contend on one object.
- **Resumable, Subrequest-Safe Compaction & Sharded Rollups:**
  - Compacts bounded batches (`TELEMETRY_COMPACT_BATCH_SIZE` = `10`, `TELEMETRY_COMPACT_MAX_SUBREQUESTS` = `32`, bounded concurrency `<= 4`) using a short-lived lease lock (`locks/compaction.lock`), persistent continuation checkpoints (`checkpoints/compaction.json`), and S3 `ETag` + `If-Match` optimistic concurrency retries (`412 PreconditionFailed` recovery).
  - Compacted `pending/` items are deleted incrementally as each batch commits into `rollups/daily/{YYYY-MM-DD}.json` and 16 hex-sharded monthly rollups (`rollups/months/{YYYY-MM}/{0..f}.json`), keeping per-object CPU and JSON sizes within Cloudflare's 10 ms CPU / 128 MB free-tier limits.
  - Caches aggregated stats in `rollups/latest-stats.json` (`TELEMETRY_STATS_CACHE_TTL_SEC = 300`).
- **Backblaze B2 Free-Tier & True Deletion Semantics:**
  - Uses native S3 `If-Match` (`ETag`) conditional writes for atomic lock/rollup updates and omits unsupported `x-amz-checksum-*` headers.
  - Supports B2 **object version purging** (`TELEMETRY_PURGE_VERSIONS = "true"`): deletion uses `ListObjectVersions` (`GET ?versions`) and batch `DeleteObjects` with `<VersionId>` so both object versions and B2 hide markers are permanently removed rather than retained in version history. Large-history deletions queue `deletions/{uuid}.json` tombstones drained by compaction within subrequest budgets.
- **Security, Authentication & Abuse Defense:**
  - **Per-Installation 256-Bit Credentials (`X-TracerNest-Install-Secret`):** Generated randomly on each SDK client and stored server-side only as salted SHA-256 (`tn-inst-v1:<id>:<secret>`). Heartbeats and self-service `DELETE` requests require matching secret verification (constant-time comparison). UUID alone (`401`) never authorizes deletion; duplicate `activation` on an existing ID returns `409`; unknown heartbeat returns `401`; legacy credential-less records require `Bearer TELEMETRY_ADMIN_TOKEN`.
  - **Replay & Payload Hardening:** Enforces `X-TracerNest-Timestamp` + `X-TracerNest-Nonce` within `TELEMETRY_REPLAY_WINDOW_SEC` (`900s`) across isolate memory, PoP cache, and per-installation `recentNonces`. Requires `Content-Type: application/json` (`415`), enforces HTTP methods (`405`), bounds streaming request bodies at `2048` bytes even without `Content-Length` (`413`), and rejects unallowlisted JSON fields (`400`).
  - **Multi-Layer Rate Limiting & Quotas:** Uses Cloudflare's GA Worker `[[ratelimits]]` bindings (`TELEMETRY_RATE_LIMITER`: 30/60s per hashed client bucket; `TELEMETRY_INSTALL_LIMITER`: 5/60s per installation), PoP `caches.default`, bounded in-isolate buckets, per-installation daily mutation cap (`6/day`), and a soft daily new-registration guard (`TELEMETRY_DAILY_MAX_NEW_REGISTRATIONS = 5000`).
  - **Privacy:** Never persists IP addresses, cookies, User-Agent strings, hostnames, plaintext installation secrets, logs, or PII. Security response headers (`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, strict CSP) are applied to all responses.

---

## Prerequisites & Provisioning Steps

### 1. Create a Dedicated Private Backblaze B2 Bucket, Lifecycle & Scoped Key
1. In Backblaze B2, create a dedicated **Private** bucket (e.g. `tracernest-telemetry-private`). Do **not** share this bucket with Mailflare or other services.
2. Under **Bucket Settings -> Lifecycle Settings**, choose **Custom Lifecycle Rules** (or **Keep only the last version of the file** with **1 day** before hiding/deleting prior versions) so B2 does not accumulate historical versions indefinitely if a write or delete fails mid-flight.
3. Note the S3 Endpoint shown on the bucket card (for example `https://s3.us-west-004.backblazeb2.com` and region `us-west-004`).
4. Under **App Keys**, create an Application Key restricted **only** to that private bucket with read/write/delete capabilities (`listBuckets`, `listFiles`, `readFiles`, `writeFiles`, `deleteFiles`).

### 2. Configure `wrangler.toml`
[`wrangler.toml`](wrangler.toml) already disables public worker preview URLs (`workers_dev = false`, `preview_urls = false`), pins the custom domain (`telemetry.tracernest.online`), and binds free-tier Worker Rate Limiting:
```toml
B2_S3_ENDPOINT = "https://s3.us-west-004.backblazeb2.com"
B2_REGION = "us-west-004"
```

> **Note for Mailflare Isolation:** This Worker uses `name = "tracernest-telemetry"`, attaches only `pattern = "telemetry.tracernest.online"` (`custom_domain = true`), and disables `workers.dev` and preview URLs. Keep wildcard routes off and remember that Cloudflare's Free plan **100,000 requests/day** limit is shared account-wide across all Workers (including Mailflare).

### 3. Set Cloudflare Worker Secrets
Run inside `cloudflare-telemetry/`:
```bash
cd cloudflare-telemetry

npx wrangler secret put B2_BUCKET_NAME
# Enter: tracernest-telemetry-private

npx wrangler secret put B2_KEY_ID
# Enter: <Your Backblaze Key ID>

npx wrangler secret put B2_APPLICATION_KEY
# Enter: <Your Backblaze Application Key>

npx wrangler secret put TELEMETRY_ADMIN_TOKEN
# Enter a high-entropy 32+ character secret token

npx wrangler secret put TELEMETRY_RATE_LIMIT_SECRET
# Enter a separate high-entropy secret of at least 32 characters
```

### 4. Manual Deployment
```bash
cd cloudflare-telemetry
npx wrangler deploy
```

Ensure `telemetry.tracernest.online` Custom Domain is attached **only** to `tracernest-telemetry` in the Cloudflare Dashboard (`Workers & Pages -> tracernest-telemetry -> Settings -> Domains & Routes`).

---

## API Endpoints

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /health` | Public | Health check (`status`, `storage: "backblaze-b2-s3"`, `retentionDays`) |
| `POST /v1/events` (alias `/v1/telemetry`) | Rate-limited + `X-TracerNest-Install-Secret` + Nonce/Timestamp | Registers initial activation or records secret-verified daily heartbeat |
| `DELETE /v1/installations/:id` (alias `POST /v1/installations/delete`) | Rate-limited owner `X-TracerNest-Install-Secret` + Nonce/Timestamp **OR** `Bearer TELEMETRY_ADMIN_TOKEN` | Permanently deletes installation record, pending/legacy markers, all B2 object versions, and rollup references |
| `GET /v1/stats` | `Bearer TELEMETRY_ADMIN_TOKEN` | Returns DAU, WAU, MAU, `totalRetained`, `production` breakdown, adoption & D1/D7/D30 retention |
| `GET /v1/admin/ready` | `Bearer TELEMETRY_ADMIN_TOKEN`, rate limited | Runs one read-only B2 ListObjectsV2 request within the configured prefix |
| `POST /v1/admin/compact` | `Bearer TELEMETRY_ADMIN_TOKEN` | Runs one bounded compaction pass from `pending/` & checkpoints into sharded rollups |
| `POST /v1/admin/prune` | `Bearer TELEMETRY_ADMIN_TOKEN` | Executes bounded UTC retention pruning and B2 version cleanup |

---

## Operational diagnostics

`/health` reports that the Worker is running. It performs no storage requests. The admin readiness endpoint checks connectivity, signing, bucket access, and listing scope. It performs no writes and does not test object reads, conditional writes, deletion, or aggregation.

Set `TELEMETRY_LOG_LEVEL` in Wrangler to `error`, `warn` (default), `info`, or `debug`. Errors include the operation, lifecycle stage, safe message and code, retryability, upstream status and an allowlisted S3 code when present, elapsed time, and the invocation's actual storage subrequests used, remaining and limit. The public HTTP body stays generic. Every Worker response includes its generated `X-Request-ID`. Match it to `requestId` in the structured log. Scheduled invocations have their own IDs and distinguish compaction from retention.

`warn` includes fallbacks that recover an operation, such as a failed edge rate limiter or nonce cache. `info` adds one completion record per invocation. `debug` adds stage transitions. Use the default for ordinary operation on the Free plan. Logs emitted by this Worker omit request paths, storage keys, headers, credential values, client IPs, object contents and upstream messages. Cloudflare's tail event envelope can independently include request URLs. Keep unfiltered tail output private, especially for the legacy installation deletion URL.

| Codes | What to check |
| --- | --- |
| `CONFIG_MISSING`, `CONFIG_INVALID`, `CONFIG_REGION_MISMATCH` | The log names the relevant binding when available. Match the Backblaze S3 endpoint and region to the private bucket card. Use the B2 application key ID and key, and verify the bucket and key prefix scope. |
| `STORAGE_CREDENTIALS`, `STORAGE_SIGNATURE`, `STORAGE_REGION_MISMATCH` | Check the allowlisted provider error code, the key pair and the endpoint/region. Signature rejection can also indicate an incorrect signing time. Redirects are recorded and never followed. |
| `STORAGE_ACCESS_DENIED`, `STORAGE_BUCKET_NOT_FOUND`, `STORAGE_OBJECT_NOT_FOUND`, `STORAGE_NOT_FOUND` | Check bucket name, key scope and the capability for the logged operation. A normal cache miss stays a miss. A rollup that disappears after listing fails the scan instead of lowering counts. An ambiguous 404 is distinct from an explicit missing bucket or key. |
| `STORAGE_NETWORK`, `STORAGE_TIMEOUT`, `STORAGE_THROTTLED`, `STORAGE_UPSTREAM`, `STORAGE_HTTP` | Check the upstream status, retryability and operation. The timeout covers the request and response stream. |
| `STORAGE_INVALID_JSON`, `STORAGE_INVALID_XML`, `STORAGE_RESPONSE_TOO_LARGE`, `STORAGE_OBJECT_TOO_LARGE`, `STORAGE_SERIALIZATION` | Check response shape, storage limits and any recent data or schema changes. Raw bodies are omitted from logs. |
| `STORAGE_CONFLICT`, `STORAGE_MISSING_ETAG`, `STORAGE_INVALID_CONDITION`, `STORAGE_PARTIAL_DELETE`, `STORAGE_SIGNING` | Inspect conditional-write, batch-delete, or signing failures. Existing ETag retries and lease ownership rules still apply. |
| `STORAGE_BUDGET_EXHAUSTED` | Compare `storageSubrequestsUsed`, `storageSubrequestsRemaining`, `requiredSubrequests`, `monthlyRollups` and `compactionSubrequestsUsed`. Do not raise the limit as a first response. |
| `DIRTY_LIST_FAILED`, `CACHE_READ_FAILED`, `CACHE_WRITE_FAILED`, `ROLLUP_READ_FAILED`, `STATS_AGGREGATION_FAILED`, `COMPACTION_FAILED`, `RETENTION_FAILED`, `SCHEDULED_FAILED`, `READINESS_LIST_FAILED`, `WORKER_OPERATION_FAILED` | The stage or step identifies where the operation failed. If an error already has a specific B2 classification, the log preserves that code. |
| `EDGE_RATE_LIMIT_FAILED`, `EDGE_NONCE_CACHE_FAILED`, `QUOTA_CHECK_FAILED`, `REQUEST_BODY_READ_FAILED` | Check platform bindings or stream behavior. Existing fallback guards and HTTP responses remain in effect. |

The default Worker budget is 32 B2 requests per invocation. A clean stats cache miss uses one dirty-date list, one cache read, at least one monthly listing, one read per rollup shard, and one cache write. With one listing page that leaves space for at most 28 rollup reads. Inline compaction uses the same budget. Its leases, deletion tombstones, checkpoints, and conditional retries can consume more of the remaining allowance. The Worker now checks whether the complete rollup scan and cache write fit before reading the shards. It does not publish a partial scan as a complete statistic. Scheduled retention also shares one budget with its initial compaction pass. A ready probe can therefore succeed while stats or retention hit the budget.

### Windows CMD troubleshooting

Run these from the repository root. The dry run bundles the Worker without creating a deployment.

```cmd
npx tsc --noEmit -p cloudflare-telemetry\tsconfig.json
npm run build
npm test
cd cloudflare-telemetry
npx wrangler deploy --dry-run --outdir "%TEMP%\tracernest-telemetry-dry-run"
```

When ready to deploy manually, run the following inside `cloudflare-telemetry` and leave the second command running in its own terminal.

```cmd
npx wrangler deploy
npx wrangler tail tracernest-telemetry --format pretty
```

In another CMD window, check liveness first. Then use the masked prompt to send the existing token through curl's standard input. Run the command once per endpoint and match the returned `X-Request-ID` in the tail. No credential appears in the curl command-line arguments.

```cmd
curl.exe -sS -i https://telemetry.tracernest.online/health
powershell -NoProfile -Command "$cred=[pscredential]::new('admin',(Read-Host 'Existing admin token' -AsSecureString)); $q=[char]34; ('header = '+$q+'Authorization: Bearer '+$cred.GetNetworkCredential().Password+$q) | curl.exe --config - -sS -i 'https://telemetry.tracernest.online/v1/admin/ready'"
powershell -NoProfile -Command "$cred=[pscredential]::new('admin',(Read-Host 'Existing admin token' -AsSecureString)); $q=[char]34; ('header = '+$q+'Authorization: Bearer '+$cred.GetNetworkCredential().Password+$q) | curl.exe --config - -sS -i 'https://telemetry.tracernest.online/v1/stats'"
```

---

## Free-Tier Capabilities & Known Architectural Limits

- **No Proof of Genuine Adoption on Public Registration:** Because TracerNest is open source with zero embedded shared secret, any external script can still `POST` fresh `(UUID, secret)` activation pairs. Per-installation credentials protect existing installations against tampering, spoofing, and unauthorized deletion — they cannot cryptographically attest that an initial activation came from a real unmodified server without introducing paid/closed attestation.
- **PoP-Local Rate Limiting:** Cloudflare Free-tier `[[ratelimits]]` and `caches.default` maintain per-PoP eventually consistent counters rather than globally linearizable cross-region state (which requires Durable Objects / external Redis).
- **100,000 req/day Free Account Cap:** Cloudflare Workers Free tier caps total requests at **100,000/day across the entire Cloudflare account**. At ~100k DAU, daily heartbeats alone consume the free request budget and require upgrading to Workers Paid (\$5/mo) or sampling.
