# Configuration Reference

TracerNest is configured by passing a `TracerNestLoggerConfig` object when instantiating `TracerNestLogger`.

```typescript
import { TracerNestLogger, TracerNestLoggerConfig } from 'tracernest-logger';

const config: TracerNestLoggerConfig = {
  path: '/tracernest',
  title: 'Production Telemetry Console',
  telemetry: false, // Optional (default: false): true (anonymous opt-in) or false (silent opt-out)
  bufferSize: 5000,
  // ... options
};

const tracer = new TracerNestLogger(config);
```

---

## Complete Options Reference

| Property | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| **`path`** | `string` | `'/tracernest'` | The base URL route where the dashboard and telemetry APIs will be mounted. |
| **`title`** | `string` | `'TracerNest Logger'` | Custom title displayed in the browser tab and dashboard topbar. |
| **`logo`** | `string` | Built-in SVG | Custom SVG or image URL to brand the dashboard interface. |
| **`dataDir`** | `string` | `'./.tracernest'` | Directory path where SQLite files, encrypted SQL mirrors, and encryption keys are stored. |
| **`sqlFilePath`** | `string` | `'./.tracernest/tracernest-logger.sql'` | Target file path for the auto-synchronized encrypted SQL mirror. |
| **`sqliteFilePath`** | `string` | `'./.tracernest/tracernest-logger.sqlite'` | Path to the active SQLite database file. |
| **`masterKey`** / **`secret`** | `string` | Auto-generated | 32+ character passphrase used for AES-256-GCM database encryption and HMAC tokens. |
| **`encryptionKey`** | `string` | `undefined` | 32+ character passphrase used for AES-256-GCM encryption of all captured HTTP request & response payloads. Defaults to `masterKey`/`secret` if set. |
| **`encryptPayloads`** | `boolean` | `true` if key present | Explicit flag to enable or disable HTTP request and response payload encryption. |
| **`bufferSize`** | `number` | `5000` | In-memory circular ring buffer entry limit. Must be a positive integer. |
| **`maxMemoryBytes`** / **`maxBufferBytes`** | `number` | `67108864` (64 MB) | Maximum byte budget for logs retained in the in-memory ring buffer. |
| **`maxEntryBytes`** | `number` | `min(2 MB, maxMemoryBytes)` | Maximum estimated byte size of a single buffered log entry before safe compaction. |
| **`persistLogs`** | `boolean` | `true` | Persists logs to SQLite/MySQL/PostgreSQL and reloads recent history on startup. |
| **`maxPersistedLogs`** | `number` | `50000` | Hard cap on historical rows retained in SQL storage (oldest rows pruned on insert & sweep). |
| **`dialect`** | `'sqlite' \| 'mysql' \| 'postgres' \| 'postgresql'` | `'sqlite'` | Storage engine dialect. Defaults to embedded zero-config SQLite. |
| **`mysql`** | `MySQLConnectionConfig` | `undefined` | Configuration options when using MySQL storage. |
| **`postgres`** / **`postgresql`** | `string \| PostgresConfig` | `undefined` | Configuration options or `postgres://`/`postgresql://` connection string when using PostgreSQL & TimescaleDB storage. |
| **`tablePrefix`** | `string` | `'tracernest_'` | Prefix applied to all database tables (`_users`, `_logs`, `_ttl`, `_alerts`, etc.). |
| **`interceptStdout`** | `boolean` | `true` | When `true`, intercepts `process.stdout.write` for application logging. |
| **`interceptStderr`** | `boolean` | `true` | When `true`, intercepts `process.stderr.write` for error logging. |
| **`interceptHttp`** | `boolean` | `true` | When `true`, intercepts incoming HTTP requests and responses. |
| **`maxHttpBodyBytes`** | `number` | `524288` (512 KB) | Maximum request/response body size captured in memory. Oversized payloads are truncated. |
| **`trustProxy`** | `TrustProxyOption` | `false` | Reverse proxy trust configuration for client IP extraction (`boolean`, `string[]`, or custom predicate). |
| **`sensitiveHeaders`** | `string[]` | `[...]` | Additional request header names to redact from logs. |
| **`sensitiveFieldKeys`** | `string[]` | `[...]` | Additional JSON object keys to redact in request and response bodies. |
| **`customRedactionPatterns`** | `RegExp[]` | `[]` | Additional regular expressions to mask in URLs, logs, and payloads. |
| **`excludeRoutes`** | `RouteFilterRule[]` | `[]` | Route patterns, globs, RegExps, or predicates excluded from HTTP logging. |
| **`ttl`** | `TTLConfig` | Built-in defaults | Automated TTL configuration object (`defaultTtlSeconds`, `rules[]`, `sweepIntervalMs`). When omitted with no `defaultTtlSeconds`, `debug` logs expire after `3600s` (1h) and `http` `info` logs after `86400s` (24h). |
| **`sse`** | `SseConfig` | `maxClients: 100`, `maxBufferedBytes: 1048576` | Resource & backpressure limits for live SSE streams (`maxClients`, `maxBufferedBytes`, `maxQueueSize`, `heartbeatIntervalMs`). Also accepts `maxSseClients` / `sseMaxBufferedBytes`. |
| **`healthCheck`** | `'minimal' \| 'detailed'` | `'minimal'` | Public detail level for `/api/health`. Unauthenticated probes default to minimal. |
| **`gracefulShutdown`** | `boolean \| object` | `true` | Automatically hooks `SIGINT`/`SIGTERM` to close HTTP connections and flush SQL stores. |
| **`rateLimit`** | `RateLimitConfig` | Defaults | Memory-bounded rate limiter configuration for login routes. |
| **`customRolePermissions`** | `Record<string, Permission[]>` | `undefined` | Custom overrides for built-in role permissions (`admin`, `operator`, `auditor`, `viewer`). |
| **`sessionDurationSeconds`** | `number` | `86400` (24 hours) | Absolute maximum lifetime of an authenticated session before `401 Unauthorized` re-authentication is required. |
| **`sessionIdleTimeoutSeconds`** | `number` | `1800` (30 minutes) | Sliding idle inactivity timeout for authenticated sessions before automatic server-side revocation (`401`). |
| **`telemetry`** | `boolean` (optional) | `false` | Optional privacy-first usage telemetry opt-in (`true`) or silent opt-out (`false`). When omitted (`undefined`), stays disabled and prints a one-time consent notice. |
| **`environment`** | `string` | `'unspecified'` | Optional application environment label reported when `telemetry: true` (e.g. `'production'`, `'staging'`, `'development'`). |
| **`framework`** | `string` | Auto-detected | Optional host framework label reported when `telemetry: true` (e.g. `'express'`, `'fastify'`, `'node:http'`). |
| **`telemetryEndpoint`** | `string` | Official collector URL | Optional override endpoint URL for the usage telemetry collector. |
| **`telemetryHeartbeatIntervalMs`** | `number` | `86400000` (24h) | Optional heartbeat interval in ms when `telemetry: true`. |

---

## Detailed Configuration Examples

### 1. Reverse Proxy Trust Configuration (`trustProxy`)

When running behind reverse proxies (Nginx, AWS ALB, Cloudflare, Traefik), configure `trustProxy` to resolve the true client IP while defending against header spoofing (SEC-10):

```typescript
// Option A: Trust specific internal proxy IP addresses
const tracer = new TracerNestLogger({
  trustProxy: ['127.0.0.1', '10.0.0.1', '10.0.0.2']
});

// Option B: Trust internal CIDR blocks (e.g., Kubernetes pod subnet)
const tracer = new TracerNestLogger({
  trustProxy: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']
});

// Option C: Custom validation predicate
const tracer = new TracerNestLogger({
  trustProxy: (remoteIp: string) => remoteIp.startsWith('10.244.')
});
```

---

### 2. Custom Redaction & Sensitive Header Masking

TracerNest redacts standard secrets automatically (`Authorization`, `Cookie`, `X-Api-Key`, `password`, `token`, `ssn`, `creditcard`). Add domain-specific fields:

```typescript
const tracer = new TracerNestLogger({
  sensitiveHeaders: ['x-internal-secret', 'x-tenant-token'],
  sensitiveFieldKeys: ['accountNumber', 'billingZip', 'nationalId'],
  customRedactionPatterns: [
    /SECRET-[A-Z0-9]{16}/gi,
    /\b4[0-9]{12}(?:[0-9]{3})?\b/g // Custom card regex
  ]
});
```

---

### 3. Automated Retention Rules (`ttl` & `maxPersistedLogs`)

Configure automated time-based expiration (`ttl`) and row-count retention (`maxPersistedLogs`) to prevent database bloat:

- **Default TTL behavior (when neither `ttl.rules` nor `ttl.defaultTtlSeconds` is set):** `debug` logs expire after **1 hour** (`3600s`) and `http` `info` logs expire after **24 hours** (`86400s`). `warn` and `error` logs remain retained until pruned by `maxPersistedLogs` (`50000` default) or an explicit `ttl` rule / `defaultTtlSeconds`.
- **`ttl.defaultTtlSeconds: 0`:** Disables default time-based expiration for logs that do not match an explicit rule (bounded only by `bufferSize`/`maxMemoryBytes` in memory and `maxPersistedLogs` in SQL storage).
- **Sweep & enforcement:** `TTLManager` sweeps expired entries every `sweepIntervalMs` (default `30000` ms) and enforces `maxPersistedLogs` across both startup, inserts, and periodic sweeps.

```typescript
const tracer = new TracerNestLogger({
  maxPersistedLogs: 50000,
  ttl: {
    defaultTtlSeconds: 604800, // Fallback 7-day TTL for unmatched logs (0 = disable fallback expiration)
    sweepIntervalMs: 30000,
    rules: [
      // Purge health check HTTP logs after 60 seconds
      {
        name: 'Purge Health Checks',
        source: 'http',
        pattern: '/healthz',
        ttlSeconds: 60
      },
      // Retain HTTP info logs for 24 hours
      {
        name: 'HTTP Info Logs',
        level: 'info',
        source: 'http',
        ttlSeconds: 86400
      },
      // Retain errors for 30 days
      {
        name: 'Production Errors',
        level: 'error',
        ttlSeconds: 2592000
      }
    ]
  }
});
```

---

### 4. MySQL Storage Configuration

By default, TracerNest uses zero-config SQLite. For clustered containers, Kubernetes, or multi-instance deployments, point TracerNest to an external MySQL database.

#### Option A: Existing `mysql2` Pool (Recommended)
Reuse your application's existing connection pool without creating extra connections or installing extra dependencies:

```typescript
import mysql from 'mysql2/promise'; // or 'mysql2'
import { TracerNestLogger } from 'tracernest-logger';

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10
});

const tracer = new TracerNestLogger({
  dialect: 'mysql',
  tablePrefix: 'prod_telemetry_',
  mysql: {
    pool: pool // Pass your existing mysql2 pool
  }
});
```

#### Option B: Standalone Credentials

```typescript
const tracer = new TracerNestLogger({
  dialect: 'mysql',
  tablePrefix: 'prod_telemetry_',
  mysql: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: 3306,
    user: process.env.DB_USER || 'tracernest_user',
    password: process.env.DB_PASSWORD,
    database: 'production_logs'
  }
});
```

---

### 5. PostgreSQL & TimescaleDB Storage Configuration

TracerNest supports **PostgreSQL** and **TimescaleDB** with zero runtime dependencies using either its built-in native PostgreSQL wire-protocol v3 connection pool (supporting `SCRAM-SHA-256`, `MD5`, `cleartext`, and TLS/SSL) or an externally supplied `pg.Pool` / `pg.Client`.

#### Option A: Connection String (`postgres://` or `postgresql://`)

```typescript
import { TracerNestLogger } from 'tracernest-logger';

const tracer = new TracerNestLogger({
  dialect: 'postgres',
  postgres: {
    connectionString: process.env.DATABASE_URL, // e.g. postgres://user:pass@db.example.com:5432/telemetry?sslmode=require
    max: 15, // Built-in pool size (default: 10)
    idleTimeoutMillis: 30000
  }
});
```

You can also pass the connection string directly:

```typescript
const tracer = new TracerNestLogger({
  dialect: 'postgresql',
  postgres: process.env.DATABASE_URL
});
```

#### Option B: Existing `pg.Pool` or `pg.Client`

```typescript
import { Pool } from 'pg';
import { TracerNestLogger } from 'tracernest-logger';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20
});

const tracer = new TracerNestLogger({
  dialect: 'postgres',
  postgres: {
    pool // Reuse your application's pg.Pool
  }
});
```

#### Option C: TimescaleDB Hypertables, Partitioning & Retention Policies

When running against TimescaleDB, enable `timescaledb` to automatically convert telemetry tables (`logs`, and optionally `audit`) into time-partitioned hypertables with configurable timestamp columns, chunk intervals, and retention policies:

```typescript
const tracer = new TracerNestLogger({
  dialect: 'postgres',
  postgres: {
    connectionString: process.env.TIMESCALE_URL,
    timescaledb: {
      enabled: true,
      timeColumn: 'recorded_at', // Optional: 'timestamp' (BIGINT ms, default) or a TIMESTAMPTZ column name
      chunkTimeInterval: '1 day', // Partition chunk interval (e.g. '7 days', '1 day', '24 hours')
      retentionInterval: '30 days', // Automatic TimescaleDB retention policy
      hypertables: ['logs', 'audit'], // Tables to convert (default: ['logs'])
      createExtension: true // Attempt CREATE EXTENSION IF NOT EXISTS timescaledb CASCADE
    }
  }
});
```

> **Graceful Fallback:** If `timescaledb.enabled` is `true` on a standard PostgreSQL server without the TimescaleDB extension installed, TracerNest logs a notice and falls back to standard PostgreSQL tables and B-tree indexes unless `strict: true` is set.

#### Migrating from SQLite to PostgreSQL

When switching an existing TracerNest deployment from `dialect: 'sqlite'` to `dialect: 'postgres'` (pointing to the same `dataDir` / `folder`):
1. TracerNest automatically initializes the PostgreSQL schema (and TimescaleDB hypertables if enabled).
2. Existing users, AES-256-GCM encrypted alert configurations, audit logs, telemetry logs, and excluded routes are migrated automatically from SQLite to PostgreSQL.
3. Temporary `.sqlite` and `.sql` files are cleaned up while strictly preserving `.master.key` so all encrypted data remains readable.


