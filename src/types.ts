export * from './constants';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface HttpLogMetadata {
  method: string;
  url: string;
  path: string;
  statusCode: number;
  durationMs: number;
  clientIp: string;
  realIp?: string;
  headers?: Record<string, string>;
  requestBody?: any;
  responseBody?: any;
  encrypted?: boolean;
  decrypted?: boolean;
}

export interface TraceContext {
  /** 32-character lowercase hex W3C trace ID */
  traceId: string;
  /** 16-character lowercase hex W3C span ID for the current operation */
  spanId: string;
  /** 16-character lowercase hex W3C parent span ID when extracted from an upstream request */
  parentSpanId?: string;
  /** 2-character lowercase hex W3C trace flags (e.g. '01' for sampled) */
  traceFlags: string;
  /** Whether the sampled bit is set in traceFlags */
  sampled: boolean;
  /** Sanitized W3C tracestate header value */
  traceState?: string;
  /** Sanitized W3C baggage key-value pairs */
  baggage?: Record<string, string>;
}

export interface BaggageConfig {
  /** Enable W3C baggage parsing and propagation. @default true */
  enabled?: boolean;
  /** Maximum baggage header size in bytes. @default 8192 */
  maxBytes?: number;
  /** Maximum number of baggage entries to parse/serialize. @default 64 */
  maxItems?: number;
  /** Additional baggage keys whose values should be masked as [REDACTED]. */
  redactedKeys?: string[];
  /** Baggage keys to exclude completely from parsing and propagation. */
  excludedKeys?: string[];
  /** Optional allowlist of baggage keys; when set, only listed keys are retained. */
  allowKeys?: string[];
}

export interface TraceContextConfig {
  /** Enable W3C Trace Context (traceparent, tracestate, baggage) extraction & propagation. @default true */
  enabled?: boolean;
  /** Baggage parsing, redaction, and size-limit options. */
  baggage?: BaggageConfig;
  /** Attach traceparent header to HTTP responses. @default false */
  propagateResponseHeaders?: boolean;
}

export interface ArchiveConfig {
  /** Enable streaming NDJSON archival and compaction of expired logs. @default false */
  enabled?: boolean;
  /** Directory where compressed archive files are written. @default './logs/archive' */
  directory?: string;
  /** Archival schedule interval ('hourly' | 'daily' | 'weekly' | milliseconds). @default 'daily' */
  interval?: 'hourly' | 'daily' | 'weekly' | number;
  /** Compression format for archived NDJSON files. @default 'gzip' */
  compression?: 'gzip' | 'none';
  /** Number of log records fetched and streamed per database batch. @default 1000 */
  batchSize?: number;
  /** Archive logs older than this age in seconds when no per-log expiresAt is set. */
  maxAgeSeconds?: number;
  /** Verify that the output archive file is non-empty before deleting source records. @default true */
  verifyArchive?: boolean;
}

export interface ArchiveResult {
  archivedCount: number;
  deletedCount: number;
  filePath?: string;
  skipped?: boolean;
  reason?: string;
}

export interface RuntimeMonitorConfig {
  /** Enable real-time V8 memory & event-loop lag monitoring. @default true */
  enabled?: boolean;
  /** Sampling interval in milliseconds. @default 2000 */
  samplingIntervalMs?: number;
  /** Maximum number of historical samples kept in memory. @default 60 */
  historySize?: number;
  /** Event-loop lag p99 threshold in ms to flag a latency spike. @default 100 */
  lagSpikeThresholdMs?: number;
  /** Heap utilization percentage threshold to flag memory pressure. @default 85 */
  heapWarningPercent?: number;
}

export interface RuntimeMetricsSample {
  timestamp: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  heapLimitBytes: number;
  rssBytes: number;
  externalBytes: number;
  heapUsagePercent: number;
  eventLoopLagMs: {
    p50: number;
    p95: number;
    p99: number;
    max: number;
    mean: number;
  };
}

export interface RuntimeMetricsSnapshot {
  enabled: boolean;
  samplingIntervalMs: number;
  current: RuntimeMetricsSample;
  history: RuntimeMetricsSample[];
  alerts: {
    highHeapUsage: boolean;
    eventLoopSpike: boolean;
  };
}

export interface StorageAdapter {
  appendLog(entry: LogEntry): void | Promise<void>;
  queryLogs(options?: LogQueryOptions, now?: number): LogQueryResult | Promise<LogQueryResult>;
  clearLogs(): void | Promise<void>;
  close?(): void | Promise<void>;
}

export interface FastifyPluginOptions {
  /** Custom route exclusions for Fastify HTTP logging. */
  excludeRoutes?: RouteFilterRule[];
  /** Whether to mount the TracerNest dashboard & API on this Fastify instance. @default true */
  mountDashboard?: boolean;
}

export interface NestInterceptorOptions {
  /** Custom route exclusions for NestJS HTTP interceptor logging. */
  excludeRoutes?: RouteFilterRule[];
}

export interface LogEntry {
  id: string;
  timestamp: number;
  expiresAt?: number; // Epoch timestamp when log expires via TTL
  level: LogLevel;
  source: 'stdout' | 'stderr' | 'api' | 'http' | 'internal';
  message: string;
  raw: string;
  metadata?: Record<string, unknown> & { http?: HttpLogMetadata; trace?: TraceContext };
  tags?: string[];
}

export type Role = 'admin' | 'operator' | 'auditor' | 'viewer' | string;

export type Permission =
  | 'logs:read'
  | 'logs:stream'
  | 'logs:clear'
  | 'logs:export'
  | 'users:manage'
  | 'alerts:manage'
  | 'ttl:manage'
  | 'audit:read'
  | 'system:manage';

export interface User {
  id: string;
  username: string;
  passwordHash: string;
  salt: string;
  role: Role;
  createdAt: number;
  lastLoginAt?: number;
  mustChangePassword?: boolean;
  tokenVersion?: number;
  isActive?: boolean;
}

export interface UserProfile {
  id: string;
  username: string;
  role: Role;
  permissions: Permission[];
  createdAt: number;
  lastLoginAt?: number;
  mustChangePassword?: boolean;
  tokenVersion?: number;
  isActive?: boolean;
}

export interface SessionRecord {
  id: string;
  userId: string;
  tokenVersion: number;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  revoked: boolean;
}

export interface AuditLogEntry {
  id: string;
  timestamp: number;
  userId?: string;
  username?: string;
  action: string;
  details?: Record<string, unknown>;
  ip?: string;
  realIp?: string;
}

export interface LogQueryOptions {
  search?: string;
  isRegex?: boolean;
  level?: LogLevel | 'all';
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
  source?: string;
  traceId?: string;
  order?: 'asc' | 'desc';
  sortBy?: 'timestamp' | 'level';
}

export interface LogQueryResult {
  logs: LogEntry[];
  total: number;
  offset: number;
  limit: number;
  counts?: {
    all: number;
    error: number;
    warn: number;
    info: number;
    debug: number;
    http: number;
  };
}

export interface StorageHealthInfo {
  degraded: boolean;
  status: 'healthy' | 'degraded' | 'disabled' | 'unhealthy';
  dialect: DatabaseDialect | 'memory';
  errorCount: number;
  consecutiveFailures: number;
  lastError?: string;
  lastErrorOperation?: string;
  lastErrorAt?: number;
  lastSuccessAt?: number;
  persistedCount?: number;
  maxPersistedLogs?: number;
}

export interface StreamHealthStats {
  activeClients: number;
  maxClients: number;
  rejectedConnections: number;
  droppedEvents: number;
  backpressuredClients: number;
  serializationFailures: number;
}

export interface TracerNestLoggerStats {
  totalLogs: number;
  errorCount: number;
  warnCount: number;
  infoCount: number;
  debugCount: number;
  logsPerSecond: number;
  bufferUsagePercent: number;
  bufferBytes?: number;
  maxMemoryBytes?: number;
  bufferByteUsagePercent?: number;
  droppedByMemoryLimit?: number;
  memoryUsageMb: number;
  uptimeSeconds: number;
  expiredLogsPurged: number;
  storage?: StorageHealthInfo;
  stream?: StreamHealthStats;
}

export type TraceNestStats = TracerNestLoggerStats;
export type LogVaultStats = TracerNestLoggerStats;

export interface TTLRule {
  id?: string;
  name?: string;
  level?: LogLevel | 'all';
  source?: 'stdout' | 'stderr' | 'api' | 'http' | 'internal' | 'all';
  pattern?: string; // Regex or substring to match in message or URL
  compiledRegex?: { test(input: string): boolean };
  ttlSeconds: number; // Duration before deletion
  createdAt?: number;
}

export interface TTLConfig {
  /**
   * Default expiration in seconds for logs that do not match specific rules.
   * If undefined or 0, logs without matching rules do not expire by time (only FIFO buffer capacity).
   */
  defaultTtlSeconds?: number;

  /**
   * Specific rules targeting particular log levels, sources, or patterns.
   */
  rules?: TTLRule[];

  /**
   * How often the background eviction sweep runs (in ms). Default: 30000 (30 seconds)
   */
  sweepIntervalMs?: number;
}

export type AlertChannel = 'email' | 'teams';
export type AlertLevel = 'error' | 'warn' | 'all';

export interface EmailSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password?: string;
  from: string;
  to: string;
}

export interface TeamsSettings {
  webhookUrl: string;
  title?: string;
}

export interface AlertIntegrationRecord {
  channel: AlertChannel;
  enabled: boolean;
  levelThreshold: AlertLevel;
  createdAt: number;
  updatedAt: number;
  settings: EmailSettings | TeamsSettings;
}

export type DatabaseDialect = 'sqlite' | 'mysql' | 'postgres' | 'postgresql';

export interface SqlQueryable {
  query(sql: string, params?: any[]): Promise<any>;
  [key: string]: any;
}

export interface MySqlConfig {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean | Record<string, unknown>;
  /** Existing mysql2 pool or connection instance from the host application */
  client?: SqlQueryable;
  /** Existing mysql2 pool instance from the host application */
  pool?: SqlQueryable;
}

export interface TimescaleDbConfig {
  /** Enable TimescaleDB hypertable creation and management (default: false; or true when timescaledb object is provided) */
  enabled?: boolean;
  /** Time-partitioning column name (default: 'timestamp'). Supports 'timestamp' (BIGINT epoch ms) or a custom TIMESTAMPTZ column (e.g. 'created_at') */
  timeColumn?: string;
  /** Chunk time interval for hypertables (e.g. '7 days', '1 day', '24 hours', or milliseconds for BIGINT columns) */
  chunkTimeInterval?: string | number;
  /** Automatic data retention policy interval (e.g. '30 days', '90 days', or milliseconds for BIGINT columns) */
  retentionInterval?: string | number;
  /** Telemetry tables to convert to hypertables (default: ['logs']) */
  hypertables?: Array<'logs' | 'audit'>;
  /** Automatically attempt CREATE EXTENSION IF NOT EXISTS timescaledb CASCADE (default: false) */
  createExtension?: boolean;
  /** Migrate existing rows when converting an existing table to a hypertable (default: true) */
  migrateData?: boolean;
  /** When true, throw/log error instead of falling back to standard PostgreSQL if TimescaleDB is unavailable (default: false) */
  strict?: boolean;
}

export interface PostgresConfig {
  /** PostgreSQL connection string (postgres://... or postgresql://...) */
  connectionString?: string;
  /** Alias for connectionString */
  url?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean | Record<string, unknown>;
  /** Existing pg.Pool or compatible pool instance from the host application */
  pool?: SqlQueryable;
  /** Existing pg.Client or compatible client instance from the host application */
  client?: SqlQueryable;
  /** Maximum number of connections in the built-in zero-dependency pool (default: 10) */
  max?: number;
  /** Alias for max */
  poolSize?: number;
  /** Minimum number of connections in pool (default: 0) */
  min?: number;
  /** Idle connection timeout in ms (default: 30000) */
  idleTimeoutMillis?: number;
  /** Connection acquisition timeout in ms (default: 10000) */
  connectionTimeoutMillis?: number;
  /** Application name sent in PostgreSQL startup packet (default: 'tracernest-logger') */
  applicationName?: string;
  /** Optional TimescaleDB hypertable, chunk interval, and retention policy configuration */
  timescaledb?: boolean | TimescaleDbConfig;
}

export type RouteFilterRule =
  | string
  | RegExp
  | { path: string | RegExp; method?: string }
  | ((req: import('node:http').IncomingMessage) => boolean);

export interface ExcludedRouteRule {
  id: string;
  path: string;
  method?: string; // 'ALL' | 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'
  description?: string;
  enabled: boolean;
  createdAt: number;
}

export type TrustProxyOption =
  | boolean
  | string
  | string[]
  | ((ip: string) => boolean);

export type TelemetryEventType = 'activation' | 'heartbeat';

export interface TelemetryPayload {
  installationId: string;
  event: TelemetryEventType;
  packageVersion: string;
  runtimeVersion: string;
  framework: string;
  storageAdapter: string;
  environment: string;
  timestamp: string;
}

export interface TracerNestLoggerConfig {
  /**
   * Path where the dashboard and API are mounted (e.g. '/tracernest-logger', '/tracenest', or '/api/tracenest')
   * Default: '/tracernest-logger'
   */
  path?: string;

  /**
   * Alias for `path`: Base path where the dashboard and API are hosted.
   */
  basePath?: string;

  /**
   * Optional public URL path exposed to browser clients through Nginx or API gateways (e.g. '/api/tracenest').
   * If not specified, automatically derived from browser location or `apiPrefix` + `path`.
   */
  publicPath?: string;

  /**
   * Optional global API prefix to prepend to all routes (e.g. '/api' -> '/api/tracenest')
   * Useful when Nginx or an API gateway forwards all backend requests under an '/api' route.
   */
  apiPrefix?: string;

  /**
   * Database dialect to use for persistent storage.
   * Options: 'sqlite' | 'mysql' | 'postgres' | 'postgresql'
   * Default: 'sqlite'
   */
  dialect?: DatabaseDialect;

  /**
   * MySQL configuration when dialect is 'mysql'.
   * Can accept host/port/user/password/database or an existing mysql2 client/pool from your host application.
   */
  mysql?: MySqlConfig;

  /**
   * PostgreSQL & TimescaleDB configuration when dialect is 'postgres' or 'postgresql'.
   * Accepts a connection string ('postgres://...' / 'postgresql://...'), connection settings,
   * an existing pg.Pool / pg.Client, and optional TimescaleDB hypertable settings.
   */
  postgres?: string | PostgresConfig;

  /**
   * Alias for `postgres` configuration.
   */
  postgresql?: string | PostgresConfig;

  /**
   * Prefix for persistent database table names.
   * Default: 'tracenest_'
   * Tables created:
   *   - tracenest_users
   *   - tracenest_alert_configs
   *   - tracenest_audit_logs
   *   - tracenest_system_meta
   */
  tablePrefix?: string;

  /**
   * Custom logo image URL, Data URI (base64/SVG), or local file path.
   * If omitted, TracerNest-Logger's built-in vector telemetry logo is used automatically.
   */
  logo?: string;

  /**
   * Secret or master key used for HMAC tokens and AES-256-GCM SQL data encryption.
   */
  secret?: string;

  /**
   * Alias for secret: user-defined master key for encrypting SQL data at rest.
   * In containerized environments (Docker/Kubernetes), pass this during initialization
   * to ensure key persistence across container lifecycles.
   */
  masterKey?: string;

  /**
   * Primary encryption key used for AES-256-GCM encryption of intercepted HTTP request
   * and response payloads, SQL data at rest, and HMAC tokens.
   */
  encryptionKey?: string;

  /**
   * Explicitly enable or disable AES-256-GCM encryption for captured HTTP request and response payloads.
   * Defaults to `true` whenever an `encryptionKey`, `masterKey`, or `secret` is provided in initialization parameters.
   */
  encryptPayloads?: boolean;

  /**
   * Dedicated directory folder where storage files, SQLite database, journal files,
   * and the persistent encryption key (.master.key) are initialized.
   * Default: './.tracernest'
   *
   * Example:
   *   dataDir: './my-telemetry-folder'
   */
  dataDir?: string;

  /**
   * Alias for `dataDir`: Custom folder where TracerNest initializes its storage and key files.
   */
  storageDir?: string;

  /**
   * Alias for `dataDir`: Custom folder where TracerNest initializes its storage and key files.
   */
  folder?: string;

  /**
   * Alias for `dataDir`: Custom folder where TracerNest initializes its storage and key files.
   */
  initFolder?: string;

  /**
   * File path where the SQL schema and encrypted data are saved.
   * Default: './.tracernest/tracernest-logger.sql'
   */
  sqlFilePath?: string;

  /**
   * File path for the native SQLite database.
   * Default: './.tracernest/tracernest-logger.sqlite'
   */
  sqliteFilePath?: string;

  /**
   * Maximum number of log entries to retain in the in-memory circular ring buffer.
   * Default: 5000
   */
  bufferSize?: number;

  /**
   * Maximum in-memory byte budget for entries stored in the circular ring buffer.
   * Default: 67108864 (64 MB)
   */
  maxMemoryBytes?: number;

  /**
   * Alias for `maxMemoryBytes`: Maximum byte budget for the in-memory circular ring buffer.
   */
  maxBufferBytes?: number;

  /**
   * Maximum estimated byte size allowed for a single in-memory log entry before safe compaction.
   */
  maxEntryBytes?: number;

  /**
   * Automatically persist terminal logs (stdout/stderr) and intercepted HTTP logs to SQLite or MySQL.
   * On server restarts, the latest logs are automatically reloaded into memory and displayed on the dashboard.
   * Default: true
   */
  persistLogs?: boolean;

  /**
   * Maximum number of historical logs to retain in persistent database storage.
   * Default: 50000
   */
  maxPersistedLogs?: number;

  /**
   * Automatically redact sensitive information (credit cards, passwords, authorization tokens, API keys)
   * Default: true
   */
  redactSensitive?: boolean;

  /**
   * Custom regular expressions to mask in log messages
   */
  customRedactionPatterns?: RegExp[];

  /**
   * Intercept process.stdout. Default: true
   */
  interceptStdout?: boolean;

  /**
   * Intercept process.stderr. Default: true
   */
  interceptStderr?: boolean;

  /**
   * Automatically intercept application HTTP requests and log URL, request JSON, response JSON, and latency.
   * Default: true
   */
  interceptHttp?: boolean;

  /**
   * Additional HTTP header names to redact in HTTP request logging.
   * Default includes: authorization, cookie, x-api-key, set-cookie, proxy-authorization, x-auth-token, x-access-token, x-csrf-token, x-xsrf-token
   */
  sensitiveHeaders?: string[];

  /**
   * Additional JSON object keys / field name fragments to mask as [REDACTED] in request and response bodies.
   * Default includes: password, passwd, secret, token, apikey, api_key, auth, creditcard, cardnumber, cvv, cvc, ssn, privatekey, passcode, pin, access_token, refresh_token
   */
  sensitiveFieldKeys?: string[];

  /**
   * Application route paths, wildcards (e.g. '/api/auth/*'), RegExps, or predicates to exclude completely
   * from HTTP request/response interception and telemetry logging (ideal for sensitive auth/payment endpoints).
   *
   * Example:
   *   excludeRoutes: [
   *     '/api/auth/login',
   *     '/api/payments/*',
   *     new RegExp('^/api/v1/checkout'),
   *     { path: '/api/webhooks/stripe', method: 'POST' },
   *     (req) => req.headers['x-skip-logging'] === 'true'
   *   ]
   */
  excludeRoutes?: RouteFilterRule[];

  /**
   * Alias for `excludeRoutes`.
   */
  excludePaths?: RouteFilterRule[];

  /**
   * Alias for `excludeRoutes`.
   */
  ignoreRoutes?: RouteFilterRule[];

  /**
   * Maximum body size in bytes to buffer and parse for HTTP request/response JSON logging.
   * Default: 524288 (512 KB)
   */
  maxHttpBodyBytes?: number;

  /**
   * Time-To-Live (TTL) configuration for automated log deletion based on levels and patterns.
   */
  ttl?: TTLConfig;

  /**
   * Rate limiting configuration for login attempts
   */
  rateLimit?: {
    windowMs?: number;
    maxAttempts?: number;
    maxEntries?: number;
    overflowPolicy?: 'evict-lru' | 'reject-new';
  };

  /**
   * Maximum number of concurrent SSE log stream clients.
   * Default: 100
   */
  maxSseClients?: number;

  /**
   * Maximum per-client queued buffer size in bytes during SSE backpressure.
   * Default: 1048576 (1 MB)
   */
  sseMaxBufferedBytes?: number;

  /**
   * Live Server-Sent Events (SSE) stream resource and backpressure limits.
   */
  sse?: {
    maxClients?: number;
    maxBufferedBytes?: number;
    maxQueueSize?: number;
    heartbeatIntervalMs?: number;
  };

  /**
   * Trusted proxy configuration for reverse proxy deployments (Nginx, ALB, Cloudflare, etc.).
   * - false: Only trust socket peer remoteAddress (safest for direct-to-app deployments).
   * - true: Trust all upstream proxies and honor proxy headers.
   * - string: Single trusted proxy IP, keyword ('loopback', 'uniquelocal'), or CIDR block (e.g. '127.0.0.1', '10.0.0.0/8').
   * - string[]: Array of trusted proxy IPs, keywords, or CIDR blocks.
   * - (ip: string) => boolean: Custom predicate function.
   * Default: false (peer socket remoteAddress is used unless explicitly trusted).
   */
  trustProxy?: TrustProxyOption;

  /**
   * Absolute session lifetime in seconds. Default: 86400 (24 hours)
   */
  sessionDurationSeconds?: number;

  /**
   * Maximum idle session inactivity duration in seconds before re-authentication is required.
   * Default: 1800 (30 minutes)
   */
  sessionIdleTimeoutSeconds?: number;

  /**
   * Custom application title displayed on the dashboard
   */
  title?: string;

  /**
   * Custom RBAC role-to-permissions map to extend or override default roles
   */
  customRolePermissions?: Record<string, Permission[]>;

  /**
   * Automatically attach graceful shutdown handlers (SIGTERM, SIGINT)
   * Default: true
   */
  gracefulShutdown?: boolean | GracefulShutdownOptions;

  /**
   * Enable/configure built-in server health check endpoint (/api/health)
   * Options:
   *  - true: Enabled. Unauthenticated requests receive minimal status/uptime (SEC-05); authenticated requests receive full diagnostics.
   *  - false: Disabled.
   *  - 'detailed': Unauthenticated requests also receive full diagnostics (recommended only for trusted internal private networks).
   * Default: true
   */
  healthCheck?: boolean | 'minimal' | 'detailed';

  /**
   * Custom Content-Security-Policy (CSP) header string, or false to disable built-in CSP headers.
   * Default: Strict self-hosted air-gapped policy permitting local dashboard styles, fonts, images, and same-origin requests.
   */
  csp?: string | boolean;

  /**
   * Pre-seed or auto-provision root administrator credentials on startup.
   * If provided and no users exist in the database, TracerNest automatically creates this admin account,
   * completely eliminating the need for the interactive web setup API behind Nginx/Docker.
   */
  initialAdmin?: {
    username: string;
    password: string;
  };

  /**
   * Disable the interactive web first-time setup API (`POST /api/auth/setup`).
   * When true, administrators can only be provisioned via `initialAdmin` config, environment variables, or CLI reset utility.
   * Recommended for locked-down production Nginx reverse proxy deployments.
   * Default: false
   */
  disableSetupApi?: boolean;

  /**
   * W3C Trace Context (traceparent, tracestate, baggage) extraction & AsyncLocalStorage propagation.
   * Default: true
   */
  traceContext?: boolean | TraceContextConfig;

  /**
   * Streaming NDJSON archival and automated log compaction configuration.
   */
  archive?: ArchiveConfig;

  /**
   * Real-time V8 memory & event-loop lag monitoring widget configuration.
   * Default: true
   */
  runtimeMonitor?: boolean | RuntimeMonitorConfig;

  /**
   * Explicitly optional boolean preference for privacy-first usage telemetry (`true` | `false`).
   *
   * Telemetry helps improve TracerNest by collecting limited usage statistics (a randomly
   * generated persistent installation ID, package version, runtime version, framework,
   * storage adapter, and application environment) without collecting application logs,
   * request data, credentials, or sensitive information.
   *
   * Set `telemetry: true` to opt in or `telemetry: false` to opt out.
   * For backward compatibility, omitted/`undefined` values at runtime are treated as disabled
   * (`false`) and emit a one-time informational notice.
   */
  telemetry?: boolean;

  /**
   * Optional application environment name reported when `telemetry: true`
   * (e.g. 'production', 'staging', 'development'). Defaults to 'unspecified'.
   */
  environment?: string;

  /**
   * Optional host framework label reported when `telemetry: true`
   * (e.g. 'express', 'fastify', 'node:http', 'standalone'). Auto-detected if omitted.
   */
  framework?: string;

  /**
   * Optional override URL for the usage telemetry collector endpoint (HTTPS required in production).
   */
  telemetryEndpoint?: string;

  /**
   * Optional heartbeat interval in milliseconds when `telemetry: true`.
   * Default: 86400000 (24 hours).
   */
  telemetryHeartbeatIntervalMs?: number;
}

export type TraceNestConfig = TracerNestLoggerConfig;
export type LogVaultConfig = TracerNestLoggerConfig;

export interface ServerHealthInfo {
  status: 'healthy' | 'degraded' | 'unhealthy';
  uptime: number;
  uptimeFormatted: string;
  timestamp: string;
  process?: {
    pid: number;
    nodeVersion: string;
    platform: string;
    arch: string;
  };
  memory?: {
    heapUsedMb: number;
    heapTotalMb: number;
    rssMb: number;
    heapUsagePercent: number;
  };
  database?: {
    status: 'connected' | 'error';
    dialect: DatabaseDialect;
    hasUsers: boolean;
    degraded?: boolean;
    errorCount?: number;
    lastError?: string;
    lastErrorAt?: number;
  };
  storage?: StorageHealthInfo;
  logs?: {
    bufferCount: number;
    capacity: number;
    bufferUsagePercent: number;
    bufferBytes?: number;
    maxMemoryBytes?: number;
    bufferByteUsagePercent?: number;
    droppedByMemoryLimit?: number;
    totalPurged: number;
    throughputPerSec: number;
  };
  stream?: StreamHealthStats;
}

export interface GracefulShutdownOptions {
  timeoutMs?: number; // Maximum time to wait for shutdown before forced exit, default 5000ms
  signals?: ('SIGTERM' | 'SIGINT' | 'beforeExit')[];
  onShutdown?: () => Promise<void> | void;
  exitProcess?: boolean; // Default: true when signal arrives
}
