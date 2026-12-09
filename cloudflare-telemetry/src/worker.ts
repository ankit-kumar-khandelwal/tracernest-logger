/**
 * TracerNest Privacy-First Usage Telemetry Collector (Cloudflare Worker + Backblaze B2 S3)
 *
 * Security, Privacy & Scalability Architecture:
 * - Zero third-party runtime dependencies (native Web Crypto SigV4 + fetch).
 * - Dedicated private Backblaze B2 bucket accessed over HTTPS S3-compatible API.
 * - Per-installation 256-bit credentials (`X-TracerNest-Install-Secret`) stored server-side
 *   only as salted SHA-256 hashes (`secretHash`) — installation IDs alone cannot spoof
 *   heartbeats or delete records.
 * - Replay protection via timestamp freshness checks and bounded per-installation + PoP nonces.
 * - Multi-layer rate limiting (Cloudflare Rate Limiting binding + PoP Cache API + bounded
 *   isolate buckets) and per-installation/daily ingestion quotas.
 * - Streaming byte-bounded body reader (`413` before buffering large streams) + strict schema
 *   allowlist rejecting unallowlisted fields.
 * - Resumable, checkpointed, lease-locked, ETag (`If-Match`) protected compaction processing
 *   partitioned `pending/` objects in bounded batches (`<= 34` subrequests, concurrency `<= 4`),
 *   storing monthly rollups in 16 hex shards (`0`..`f`) to stay under 10 ms CPU.
 * - Permanent versioned B2 deletion (`ListObjectVersions` + `DeleteObjects` with `VersionId`)
 *   plus queued historical rollup tombstones (`deletions/{id}.json`).
 */

import {
  B2S3ObjectStore,
  ObjectVersionRef,
  PreconditionFailedError,
  TelemetryObjectStore,
  parseB2RegionFromEndpoint
} from './b2-s3';
import { BindingName, Diagnostics, Invocation, OperationalError } from './diagnostics';

export interface EdgeRateLimitResult {
  success: boolean;
}

export interface EdgeRateLimiterBinding {
  limit(options: { key: string }): Promise<EdgeRateLimitResult>;
}

export interface TelemetryWorkerEnv {
  OBJECT_STORE?: TelemetryObjectStore;
  TELEMETRY_RATE_LIMITER?: EdgeRateLimiterBinding;
  TELEMETRY_INSTALL_LIMITER?: EdgeRateLimiterBinding;
  B2_S3_ENDPOINT?: string;
  B2_REGION?: string;
  B2_BUCKET_NAME?: string;
  B2_KEY_ID?: string;
  B2_APPLICATION_KEY?: string;
  B2_KEY_PREFIX?: string;
  TELEMETRY_ADMIN_TOKEN?: string;
  TELEMETRY_RATE_LIMIT_SECRET?: string;
  TELEMETRY_INGESTION_ENABLED?: string;
  TELEMETRY_REGISTRATION_ENABLED?: string;
  TELEMETRY_STORAGE_TIMEOUT_MS?: string;
  TELEMETRY_MAX_STORAGE_RESPONSE_BYTES?: string;
  TELEMETRY_RETENTION_DAYS?: string;
  TELEMETRY_MAX_BODY_BYTES?: string;
  TELEMETRY_RATE_LIMIT_MAX?: string;
  TELEMETRY_RATE_LIMIT_WINDOW_SEC?: string;
  TELEMETRY_INSTALL_RATE_LIMIT_MAX?: string;
  TELEMETRY_DAILY_MAX_NEW_REGISTRATIONS?: string;
  TELEMETRY_REPLAY_WINDOW_SEC?: string;
  TELEMETRY_STATS_CACHE_TTL_SEC?: string;
  TELEMETRY_COMPACT_BATCH_SIZE?: string;
  TELEMETRY_COMPACT_MAX_SUBREQUESTS?: string;
  TELEMETRY_REQUIRE_ADMIN_DELETE?: string;
  TELEMETRY_PURGE_VERSIONS?: string;
  TELEMETRY_LOG_LEVEL?: string;
}

export interface ValidatedTelemetryEvent {
  installationId: string;
  event: 'activation' | 'heartbeat';
  packageVersion: string;
  runtimeVersion: string;
  framework: string;
  storageAdapter: string;
  environment: string;
  timestampMs: number;
  activityDate: string;
}

interface NonceEntry {
  h: string;
  exp: number;
}

export interface InstallationRecord {
  installationId: string;
  secretHash?: string;
  packageVersion: string;
  runtimeVersion: string;
  framework: string;
  storageAdapter: string;
  environment: string;
  firstSeenDate: string;
  lastSeenDate: string;
  firstSeenAt: number;
  lastSeenAt: number;
  activationCount: number;
  heartbeatCount: number;
  recentDates: string[];
  dailyEventCountDate?: string;
  dailyEventCount?: number;
  recentNonces?: NonceEntry[];
}

export interface PendingActivityRecord {
  installationId: string;
  activityDate: string;
  packageVersion: string;
  runtimeVersion: string;
  framework: string;
  storageAdapter: string;
  environment: string;
  firstSeenDate: string;
  firstEventAt: number;
  lastEventAt: number;
}

export type DailyActivityRecord = PendingActivityRecord;

export interface CompactInstallSnapshot {
  v: string;   // packageVersion
  rt: string;  // runtimeVersion
  fw: string;  // framework
  st: string;  // storageAdapter
  env: string; // environment
  fs: string;  // firstSeenDate (YYYY-MM-DD)
  ls: string;  // lastSeenDate (YYYY-MM-DD)
}

export interface DailyRollup {
  date: string;
  updatedAt: number;
  activeCount: number;
  installations: Record<string, CompactInstallSnapshot>;
}

export interface MonthlyRollup {
  month: string;
  shard?: string;
  updatedAt: number;
  installations: Record<string, CompactInstallSnapshot>;
}

interface DirtyFlagRecord {
  date: string;
  markedAt: number;
}

interface CompactionLockRecord {
  owner: string;
  expiresAt: number;
}

interface CompactionCheckpointRecord {
  activeDate?: string;
  legacyContinuationToken?: string;
  processedCount: number;
  updatedAt: number;
}

interface DeletionTombstoneRecord {
  installationId: string;
  pendingDates: string[];
  pendingMonths: string[];
  createdAt: number;
}

interface StatsCacheRecord {
  asOfUtcDate: string;
  generatedAt: number;
  partial?: boolean;
  stats: Record<string, unknown>;
}

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INSTALL_SECRET_RE = /^[A-Za-z0-9._-]{32,128}$/;
const NONCE_RE = /^[A-Za-z0-9._-]{16,64}$/;
const TOKEN_RE = /^[a-zA-Z0-9._+:\/-]{1,40}$/;
const VERSION_RE = /^[a-zA-Z0-9._+-]{1,32}$/;
const ADAPTER_RE = /^[a-zA-Z0-9._+-]{1,32}$/;
const ENV_RE = /^[a-zA-Z0-9._-]{1,32}$/;

const ALLOWED_PAYLOAD_KEYS = new Set([
  'installationId',
  'event',
  'packageVersion',
  'runtimeVersion',
  'framework',
  'storageAdapter',
  'environment',
  'timestamp'
]);

const HEX_SHARDS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f'];

const DEFAULT_MAX_BODY_BYTES = 2048;
const DEFAULT_RETENTION_DAYS = 365;
const DEFAULT_RATE_LIMIT_MAX = 30;
const DEFAULT_RATE_LIMIT_WINDOW_SEC = 60;
const DEFAULT_INSTALL_RATE_LIMIT_MAX = 5;
const DEFAULT_DAILY_MAX_NEW_REGISTRATIONS = 5000;
const DEFAULT_REPLAY_WINDOW_SEC = 900; // 15 minutes
const DEFAULT_STATS_CACHE_TTL_SEC = 300;
const DEFAULT_COMPACT_BATCH_SIZE = 10;
const DEFAULT_COMPACT_MAX_SUBREQUESTS = 32;
const MAX_EVENTS_PER_INSTALL_PER_DAY = 6;
const MAX_RECENT_DATES_TRACKED = 400;
const MAX_RECENT_NONCES = 24;
const MAX_RATE_BUCKET_ENTRIES = 2000;
const MAX_NONCE_CACHE_ENTRIES = 4000;
const COMPACTION_LOCK_TTL_MS = 45000;
const B2_FETCH_CONCURRENCY = 4;
const ETAG_RETRY_LIMIT = 3;

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
};

const rateBuckets = new Map<string, { count: number; resetAt: number }>();
const isolateSeenNonces = new Map<string, number>();
const isolateDailyCounts = new Map<string, number>();
const textEncoder = new TextEncoder();

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: extraHeaders ? { ...SECURITY_HEADERS, ...extraHeaders } : SECURITY_HEADERS
  });
}

function methodNotAllowed(allowed: string[]): Response {
  return jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: allowed.join(', ') });
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input) as BufferSource);
  const bytes = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function deriveInstallationSecretHash(installationId: string, secret: string): Promise<string> {
  return sha256Hex(`tn-inst-v1:${installationId.toLowerCase()}:${secret}`);
}

function isAuthorizedAdmin(request: Request, env: TelemetryWorkerEnv, diagnostics?: Diagnostics): boolean {
  const token = env.TELEMETRY_ADMIN_TOKEN;
  if (!token || token.length < 16) {
    if (request.headers.has('authorization')) {
      diagnostics?.recovered(new OperationalError(token ? 'CONFIG_INVALID' : 'CONFIG_MISSING', {
        binding: 'TELEMETRY_ADMIN_TOKEN', operation: 'verify_admin'
      }), 'CONFIG_INVALID', 'verify_admin');
    }
    return false;
  }
  const authHeader = request.headers.get('authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;
  return constantTimeEqual(provided, token);
}

async function enforceAdminAuth(
  request: Request,
  env: TelemetryWorkerEnv,
  diagnostics?: Diagnostics
): Promise<Response | null> {
  if (isAuthorizedAdmin(request, env, diagnostics)) {
    return null;
  }
  const bucketKey =
    env.TELEMETRY_RATE_LIMIT_SECRET && env.TELEMETRY_RATE_LIMIT_SECRET.length >= 32
      ? await getClientBucketKey(request, env, 'admin-fail')
      : 'admin-fail:unconfigured';
  const authFailLimit = checkRateLimit(bucketKey, 10, 60000);
  if (!authFailLimit.allowed) {
    return jsonResponse({ error: 'Too many unauthorized attempts' }, 429, { 'Retry-After': '60' });
  }
  return jsonResponse({ error: 'Unauthorized' }, 401);
}

export function checkRateLimit(
  bucketKey: string,
  maxRequests: number,
  windowMs: number,
  nowMs = Date.now()
): { allowed: boolean; remaining: number; retryAfterSec: number } {
  if (rateBuckets.size >= MAX_RATE_BUCKET_ENTRIES) {
    for (const [k, entry] of rateBuckets.entries()) {
      if (entry.resetAt <= nowMs) {
        rateBuckets.delete(k);
      }
      if (rateBuckets.size < MAX_RATE_BUCKET_ENTRIES * 0.75) {
        break;
      }
    }
    if (rateBuckets.size >= MAX_RATE_BUCKET_ENTRIES) {
      rateBuckets.clear();
    }
  }

  const existing = rateBuckets.get(bucketKey);
  if (!existing || existing.resetAt <= nowMs) {
    rateBuckets.set(bucketKey, { count: 1, resetAt: nowMs + windowMs });
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - 1),
      retryAfterSec: Math.ceil(windowMs / 1000)
    };
  }

  if (existing.count >= maxRequests) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000))
    };
  }

  existing.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - existing.count),
    retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000))
  };
}

export function _resetRateLimitsForTests(): void {
  rateBuckets.clear();
  isolateSeenNonces.clear();
  isolateDailyCounts.clear();
}

async function getClientBucketKey(request: Request, env: TelemetryWorkerEnv, scope: string): Promise<string> {
  const secret = env.TELEMETRY_RATE_LIMIT_SECRET;
  if (!secret || secret.length < 32) {
    throw new OperationalError(secret ? 'CONFIG_INVALID' : 'CONFIG_MISSING', {
      binding: 'TELEMETRY_RATE_LIMIT_SECRET', operation: 'rate_limit'
    });
  }
  const key = await crypto.subtle.importKey('raw', textEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, textEncoder.encode(request.headers.get('cf-connecting-ip') || 'anon'));
  return `${scope}:${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')}`;
}

async function checkEdgeRateLimit(
  limiter: EdgeRateLimiterBinding | undefined,
  key: string,
  fallbackMax: number,
  windowMs: number,
  diagnostics?: Diagnostics
): Promise<{ allowed: boolean; retryAfterSec: number }> {
  if (limiter && typeof limiter.limit === 'function') {
    try {
      const outcome = await limiter.limit({ key });
      if (!outcome.success) {
        return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(windowMs / 1000)) };
      }
    } catch (error) {
      diagnostics?.recovered(error, 'EDGE_RATE_LIMIT_FAILED', 'rate_limit');
    }
  }
  const local = checkRateLimit(key, fallbackMax, windowMs);
  return { allowed: local.allowed, retryAfterSec: local.retryAfterSec };
}

function checkAndRecordIsolateNonce(nonceKey: string, expiresAtMs: number, nowMs = Date.now()): boolean {
  if (isolateSeenNonces.size >= MAX_NONCE_CACHE_ENTRIES) {
    for (const [k, exp] of isolateSeenNonces.entries()) {
      if (exp <= nowMs) isolateSeenNonces.delete(k);
    }
    if (isolateSeenNonces.size >= MAX_NONCE_CACHE_ENTRIES) {
      isolateSeenNonces.clear();
    }
  }
  const existingExp = isolateSeenNonces.get(nonceKey);
  if (existingExp && existingExp > nowMs) {
    return false;
  }
  isolateSeenNonces.set(nonceKey, expiresAtMs);
  return true;
}

async function tryCheckEdgeCacheNonce(nonceKey: string, ttlSec: number, diagnostics?: Diagnostics): Promise<boolean> {
  try {
    if (typeof caches === 'undefined' || !(caches as any).default) {
      return true;
    }
    const cache = (caches as any).default as Cache;
    const reqUrl = `https://telemetry-cache.internal/nonce/${encodeURIComponent(nonceKey)}`;
    const cached = await cache.match(reqUrl);
    if (cached) {
      return false;
    }
    await cache.put(
      reqUrl,
      new Response('1', {
        headers: { 'Cache-Control': `public, max-age=${Math.max(60, ttlSec)}` }
      })
    );
    return true;
  } catch (error) {
    diagnostics?.recovered(error, 'EDGE_NONCE_CACHE_FAILED', 'nonce_cache');
    return true;
  }
}

async function readBoundedBodyText(
  request: Request,
  maxBytes: number,
  diagnostics?: Diagnostics
): Promise<{ ok: true; text: string } | { ok: false; status: 400 | 413 }> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (!Number.isFinite(contentLength) || contentLength < 0) {
      return { ok: false, status: 400 };
    }
    if (contentLength > maxBytes) {
      return { ok: false, status: 413 };
    }
  }

  if (!request.body) {
    return { ok: true, text: '' };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch (error) {
            diagnostics?.recovered(error, 'REQUEST_BODY_READ_FAILED', 'read_body');
          }
          return { ok: false, status: 413 };
        }
        chunks.push(value);
      }
    }
  } catch (error) {
    diagnostics?.recovered(error, 'REQUEST_BODY_READ_FAILED', 'read_body');
    return { ok: false, status: 400 };
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

function formatUtcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function shiftUtcDate(baseMs: number, deltaDays: number): string {
  return formatUtcDate(baseMs + deltaDays * 86400000);
}

function addUtcDaysToDateString(dateStr: string, deltaDays: number): string {
  const baseMs = Date.parse(`${dateStr}T00:00:00.000Z`);
  if (!Number.isFinite(baseMs)) return dateStr;
  return formatUtcDate(baseMs + deltaDays * 86400000);
}

function parseNumberSetting(raw: string | undefined, fallback: number, min = 0): number {
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= min) {
    return Math.floor(parsed);
  }
  return fallback;
}

export function resolveRetentionDays(env: TelemetryWorkerEnv): number {
  return parseNumberSetting(env.TELEMETRY_RETENTION_DAYS, DEFAULT_RETENTION_DAYS, 0);
}

function resolveRateLimitConfig(env: TelemetryWorkerEnv): {
  maxRequests: number;
  installMaxRequests: number;
  windowMs: number;
} {
  const maxRequests = parseNumberSetting(env.TELEMETRY_RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT_MAX, 1);
  const installMaxRequests = parseNumberSetting(
    env.TELEMETRY_INSTALL_RATE_LIMIT_MAX,
    DEFAULT_INSTALL_RATE_LIMIT_MAX,
    1
  );
  const windowSec = parseNumberSetting(env.TELEMETRY_RATE_LIMIT_WINDOW_SEC, DEFAULT_RATE_LIMIT_WINDOW_SEC, 1);
  return { maxRequests, installMaxRequests, windowMs: windowSec * 1000 };
}

function resolveReplayWindowMs(env: TelemetryWorkerEnv): number {
  return parseNumberSetting(env.TELEMETRY_REPLAY_WINDOW_SEC, DEFAULT_REPLAY_WINDOW_SEC, 30) * 1000;
}

function resolveStatsCacheTtlMs(env: TelemetryWorkerEnv): number {
  return parseNumberSetting(env.TELEMETRY_STATS_CACHE_TTL_SEC, DEFAULT_STATS_CACHE_TTL_SEC, 0) * 1000;
}

function resolveCompactBatchSize(env: TelemetryWorkerEnv): number {
  return Math.max(1, Math.min(25, parseNumberSetting(env.TELEMETRY_COMPACT_BATCH_SIZE, DEFAULT_COMPACT_BATCH_SIZE, 1)));
}

function resolveCompactMaxSubrequests(env: TelemetryWorkerEnv): number {
  return Math.max(12, Math.min(44, parseNumberSetting(env.TELEMETRY_COMPACT_MAX_SUBREQUESTS, DEFAULT_COMPACT_MAX_SUBREQUESTS, 12)));
}

function resolveDailyRegistrationCap(env: TelemetryWorkerEnv): number {
  return parseNumberSetting(env.TELEMETRY_DAILY_MAX_NEW_REGISTRATIONS, DEFAULT_DAILY_MAX_NEW_REGISTRATIONS, 0);
}

function shouldPurgeVersions(env: TelemetryWorkerEnv): boolean {
  return (env.TELEMETRY_PURGE_VERSIONS || 'true').toLowerCase() !== 'false';
}

function storageSetting(env: TelemetryWorkerEnv, binding: BindingName, fallback: number, min: number, max: number): number {
  const raw = env[binding];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new OperationalError('CONFIG_INVALID', { binding, operation: 'initialize_storage' });
  }
  return value;
}

export function resolveObjectStore(env: TelemetryWorkerEnv): TelemetryObjectStore {
  if (env.OBJECT_STORE) {
    return env.OBJECT_STORE;
  }
  const endpoint = (env.B2_S3_ENDPOINT || '').trim();
  const bucketName = (env.B2_BUCKET_NAME || '').trim();
  const keyId = (env.B2_KEY_ID || '').trim();
  const applicationKey = (env.B2_APPLICATION_KEY || '').trim();
  const region = (env.B2_REGION || parseB2RegionFromEndpoint(endpoint) || 'us-west-004').trim();

  return new B2S3ObjectStore({
    endpoint,
    region,
    bucketName,
    keyId,
    applicationKey,
    keyPrefix: env.B2_KEY_PREFIX,
    requestTimeoutMs: storageSetting(env, 'TELEMETRY_STORAGE_TIMEOUT_MS', 8000, 100, 2147483647),
    maxResponseBytes: storageSetting(env, 'TELEMETRY_MAX_STORAGE_RESPONSE_BYTES', 1048576, 2048, Number.MAX_SAFE_INTEGER),
    maxSubrequests: storageSetting(env, 'TELEMETRY_COMPACT_MAX_SUBREQUESTS', DEFAULT_COMPACT_MAX_SUBREQUESTS, 12, 44)
  });
}

function openStore(env: TelemetryWorkerEnv, diagnostics: Diagnostics): TelemetryObjectStore {
  diagnostics.begin('storage_initialization', 'CONFIG_INVALID', 'initialize_storage');
  if (!env.OBJECT_STORE) {
    const limit = resolveCompactMaxSubrequests(env);
    diagnostics.trackBudget(() => ({ limit, used: 0, remaining: limit }));
  }
  const store = resolveObjectStore(env);
  diagnostics.trackBudget(() => store.storageBudget?.());
  return store;
}

function installationKey(id: string): string {
  return `installations/${id}.json`;
}

function pendingActivityKey(dateStr: string, id: string): string {
  return `pending/${dateStr}/${id}.json`;
}

function legacyDailySeenKey(dateStr: string, id: string): string {
  return `daily/${dateStr}/seen/${id}.json`;
}

function dirtyDateKey(dateStr: string): string {
  return `dirty/${dateStr}.flag`;
}

function dailyRollupKey(dateStr: string): string {
  return `rollups/daily/${dateStr}.json`;
}

function shardForId(id: string): string {
  const ch = (id[0] || '0').toLowerCase();
  return /^[0-9a-f]$/.test(ch) ? ch : '0';
}

function monthlyShardRollupKey(monthStr: string, shard: string): string {
  return `rollups/months/${monthStr}/${shard}.json`;
}

function legacyMonthlyRollupKey(monthStr: string): string {
  return `rollups/months/${monthStr}.json`;
}

function deletionTombstoneKey(id: string): string {
  return `deletions/${id}.json`;
}

const COMPACTION_LOCK_KEY = 'locks/compaction.lock';
const COMPACTION_CHECKPOINT_KEY = 'checkpoints/compaction.json';
const STATS_CACHE_KEY = 'rollups/latest-stats.json';

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;
  let failed = false;
  let firstError: unknown;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const runners = Array.from({ length: workerCount }, async () => {
    while (!failed) {
      const current = idx++;
      if (current >= items.length) break;
      try {
        results[current] = await fn(items[current]);
      } catch (error) {
        if (!failed) {
          firstError = error;
          failed = true;
        }
      }
    }
  });

  await Promise.all(runners);
  if (failed) throw firstError;
  return results;
}

async function getJsonWithOptionalMeta<T>(
  store: TelemetryObjectStore,
  key: string
): Promise<{ data: T; etag?: string } | null> {
  if (typeof store.getJsonWithMeta === 'function') {
    return store.getJsonWithMeta<T>(key);
  }
  const data = await store.getJson<T>(key);
  return data ? { data } : null;
}

function requireEtag(etag?: string): string {
  if (!etag) throw new OperationalError('STORAGE_MISSING_ETAG', { operation: 'put_object' });
  return etag;
}

async function updateJsonAtomic<T>(
  store: TelemetryObjectStore,
  key: string,
  updater: (current: T | null) => T,
  onSubrequestUsed?: (delta: number) => void
): Promise<void> {
  for (let attempt = 0; attempt < ETAG_RETRY_LIMIT; attempt++) {
    const existing = await getJsonWithOptionalMeta<T>(store, key);
    onSubrequestUsed?.(1);
    const nextValue = updater(existing ? existing.data : null);
    try {
      await store.putJson(
        key,
        nextValue,
        existing ? { ifMatch: requireEtag(existing.etag) } : { ifNoneMatch: "*" }
      );
      onSubrequestUsed?.(1);
      return;
    } catch (err: any) {
      onSubrequestUsed?.(1);
      if (
        (err instanceof PreconditionFailedError || err?.status === 412) &&
        attempt < ETAG_RETRY_LIMIT - 1
      ) {
        continue;
      }
      throw err;
    }
  }
}

async function purgeAllVersionsForKeys(
  store: TelemetryObjectStore,
  keys: string[],
  maxSubrequests = 20
): Promise<{ deletedCount: number; subrequestsUsed: number; remainingKeys: string[] }> {
  const uniqueKeys = Array.from(new Set(keys.filter(Boolean)));
  if (uniqueKeys.length === 0) {
    return { deletedCount: 0, subrequestsUsed: 0, remainingKeys: [] };
  }

  let subrequestsUsed = 0;
  let deletedCount = 0;

  if (
    typeof store.listObjectVersionsPage === 'function' &&
    typeof store.deleteObjectVersions === 'function'
  ) {
    const refsToDelete: ObjectVersionRef[] = [];
    const remainingKeys: string[] = [];

    for (let i = 0; i < uniqueKeys.length; i++) {
      const k = uniqueKeys[i];
      if (subrequestsUsed + 2 > maxSubrequests) {
        remainingKeys.push(...uniqueKeys.slice(i));
        break;
      }

      let keyMarker: string | undefined;
      let versionIdMarker: string | undefined;
      let listedAllForKey = true;

      do {
        if (subrequestsUsed + 2 > maxSubrequests) {
          listedAllForKey = false;
          break;
        }
        const page = await store.listObjectVersionsPage({
          prefix: k,
          maxKeys: 200,
          ...(keyMarker ? { keyMarker } : {}),
          ...(versionIdMarker ? { versionIdMarker } : {})
        });
        subrequestsUsed++;
        for (const v of page.versions) {
          if (v.key === k) {
            refsToDelete.push({ key: v.key, versionId: v.versionId });
          }
        }
        if (page.isTruncated && page.nextKeyMarker) {
          keyMarker = page.nextKeyMarker;
          versionIdMarker = page.nextVersionIdMarker;
        } else {
          keyMarker = undefined;
          versionIdMarker = undefined;
        }
      } while (keyMarker);

      if (!listedAllForKey) {
        remainingKeys.push(...uniqueKeys.slice(i));
        break;
      }
    }

    if (refsToDelete.length > 0) {
      deletedCount = await store.deleteObjectVersions(refsToDelete);
      subrequestsUsed += Math.ceil(refsToDelete.length / 1000);
    }

    return { deletedCount, subrequestsUsed, remainingKeys };
  }

  // Fallback if store implementation does not expose version listing
  deletedCount = await store.deleteObjects(uniqueKeys);
  subrequestsUsed += Math.ceil(uniqueKeys.length / 1000);
  return { deletedCount, subrequestsUsed, remainingKeys: [] };
}

export function validateTelemetryPayload(
  raw: unknown,
  nowMs = Date.now(),
  replayWindowMs = DEFAULT_REPLAY_WINDOW_SEC * 1000
): { ok: true; event: ValidatedTelemetryEvent } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Invalid telemetry payload schema' };
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_PAYLOAD_KEYS.has(key)) {
      return { ok: false, error: 'Invalid telemetry payload schema' };
    }
  }

  const installationId = typeof obj.installationId === 'string' ? obj.installationId.trim().toLowerCase() : '';
  if (!UUID_V4_RE.test(installationId)) {
    return { ok: false, error: 'Invalid installation identifier' };
  }

  const event = obj.event === 'activation' || obj.event === 'heartbeat' ? obj.event : null;
  if (!event) {
    return { ok: false, error: 'Invalid event type' };
  }

  const packageVersion = typeof obj.packageVersion === 'string' ? obj.packageVersion.trim() : '';
  const runtimeVersion = typeof obj.runtimeVersion === 'string' ? obj.runtimeVersion.trim() : '';
  const framework = typeof obj.framework === 'string' ? obj.framework.trim().toLowerCase() : '';
  const storageAdapter = typeof obj.storageAdapter === 'string' ? obj.storageAdapter.trim().toLowerCase() : '';
  const environment =
    obj.environment === undefined
      ? 'unspecified'
      : typeof obj.environment === 'string'
        ? obj.environment.trim().toLowerCase()
        : '';

  if (
    !VERSION_RE.test(packageVersion) ||
    !TOKEN_RE.test(runtimeVersion) ||
    !TOKEN_RE.test(framework) ||
    !ADAPTER_RE.test(storageAdapter) ||
    !ENV_RE.test(environment)
  ) {
    return { ok: false, error: 'Invalid telemetry metadata field' };
  }

  let timestampMs = nowMs;
  if (obj.timestamp !== undefined) {
    if (typeof obj.timestamp !== 'string' || !obj.timestamp.trim() || obj.timestamp.length > 40) {
      return { ok: false, error: 'Invalid timestamp format' };
    }
    const parsedMs = Date.parse(obj.timestamp);
    if (!Number.isFinite(parsedMs)) {
      return { ok: false, error: 'Invalid timestamp format' };
    }
    if (Math.abs(nowMs - parsedMs) > replayWindowMs) {
      return { ok: false, error: 'Stale or out-of-window timestamp' };
    }
    timestampMs = parsedMs;
  }

  return {
    ok: true,
    event: {
      installationId,
      event,
      packageVersion,
      runtimeVersion,
      framework,
      storageAdapter,
      environment,
      timestampMs,
      activityDate: formatUtcDate(timestampMs)
    }
  };
}

function parseTimestampHeader(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 40) return null;
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    return trimmed.length === 10 ? num * 1000 : num;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function mergeSnapshot(
  existing: CompactInstallSnapshot | undefined,
  incoming: CompactInstallSnapshot
): CompactInstallSnapshot {
  if (!existing) return incoming;
  const fs = existing.fs <= incoming.fs ? existing.fs : incoming.fs;
  const incomingNewer = incoming.ls >= existing.ls;
  return {
    v: incomingNewer ? incoming.v : existing.v,
    rt: incomingNewer ? incoming.rt : existing.rt,
    fw: incomingNewer ? incoming.fw : existing.fw,
    st: incomingNewer ? incoming.st : existing.st,
    env: incomingNewer ? incoming.env : existing.env,
    fs,
    ls: incomingNewer ? incoming.ls : existing.ls
  };
}

async function checkDailyRegistrationQuota(
  store: TelemetryObjectStore,
  today: string,
  cap: number,
  diagnostics?: Diagnostics
): Promise<boolean> {
  if (cap <= 0) return true;
  const memCount = isolateDailyCounts.get(today) || 0;
  if (memCount >= cap) {
    return false;
  }
  isolateDailyCounts.set(today, memCount + 1);
  if (isolateDailyCounts.size > 7) {
    for (const key of isolateDailyCounts.keys()) {
      if (key !== today) isolateDailyCounts.delete(key);
    }
  }

  // Also check last compacted daily rollup or cached stats (via edge cache if available)
  try {
    const rollup = await store.getJson<DailyRollup>(dailyRollupKey(today));
    if (rollup && rollup.activeCount >= cap) {
      return false;
    }
  } catch (error) {
    diagnostics?.recovered(error, 'QUOTA_CHECK_FAILED', 'registration_quota');
  }
  return true;
}

/**
 * Records an authenticated activation or heartbeat event into partitioned B2 objects.
 */
export async function recordTelemetryEvent(
  store: TelemetryObjectStore,
  evt: ValidatedTelemetryEvent,
  options?: {
    installationSecret?: string;
    nonce?: string;
    nowMs?: number;
    enforceAuth?: boolean;
    dailyCap?: number;
    registrationEnabled?: boolean;
    diagnostics?: Diagnostics;
  }
): Promise<{
  statusCode: number;
  deduplicatedSameDay: boolean;
  error?: string;
}> {
  const nowMs = options?.nowMs ?? Date.now();
  const instKey = installationKey(evt.installationId);
  const existingWrap = await getJsonWithOptionalMeta<InstallationRecord>(store, instKey);
  const existing = existingWrap ? existingWrap.data : null;

  const enforceAuth = options?.enforceAuth !== false;
  const rawSecret = options?.installationSecret || '';
  const nonce = options?.nonce || '';

  if (enforceAuth) {
    if (!INSTALL_SECRET_RE.test(rawSecret)) {
      return { statusCode: 401, deduplicatedSameDay: false, error: 'Unauthorized' };
    }
    const providedSecretHash = await deriveInstallationSecretHash(evt.installationId, rawSecret);

    if (!existing) {
      if (options?.registrationEnabled === false) return { statusCode: 503, deduplicatedSameDay: false, error: "Registration paused" };
      // Public registration is permitted only on initial 'activation' with valid credentials
      if (evt.event !== 'activation') {
        return { statusCode: 401, deduplicatedSameDay: false, error: 'Unauthorized' };
      }
      const allowedCap = await checkDailyRegistrationQuota(
        store,
        evt.activityDate,
        options?.dailyCap ?? DEFAULT_DAILY_MAX_NEW_REGISTRATIONS,
        options?.diagnostics
      );
      if (!allowedCap) {
        return { statusCode: 429, deduplicatedSameDay: false, error: 'Daily ingestion quota exceeded' };
      }
    } else {
      // Existing installation MUST match its registered secretHash
      if (!existing.secretHash || !constantTimeEqual(providedSecretHash, existing.secretHash)) {
        return { statusCode: 401, deduplicatedSameDay: false, error: 'Unauthorized' };
      }
      // Prevent activation replay on an already activated installation
      if (evt.event === 'activation' && existing.activationCount >= 1) {
        return { statusCode: 409, deduplicatedSameDay: true, error: 'Installation already activated' };
      }
    }
  }

  // Persistent nonce replay verification for existing installations
  let nextNonces: NonceEntry[] = (existing?.recentNonces || []).filter((n) => n.exp > nowMs);
  if (nonce) {
    const nonceHash = await sha256Hex(`event:${evt.installationId}:${nonce}`);
    if (existing && nextNonces.some((n) => n.h === nonceHash)) {
      return { statusCode: 409, deduplicatedSameDay: false, error: 'Replay detected' };
    }
    nextNonces.push({ h: nonceHash, exp: nowMs + 1800000 });
    nextNonces = nextNonces.slice(-MAX_RECENT_NONCES);
  }

  // Per-installation daily quota guard against misconfigured restart loops
  const prevDailyCount = existing?.dailyEventCountDate === evt.activityDate ? existing.dailyEventCount || 0 : 0;
  if (existing && prevDailyCount >= MAX_EVENTS_PER_INSTALL_PER_DAY) {
    return { statusCode: 429, deduplicatedSameDay: true, error: 'Daily installation event quota exceeded' };
  }

  const sameDayAlreadyRecorded =
    existing !== null &&
    Array.isArray(existing.recentDates) &&
    existing.recentDates.includes(evt.activityDate);

  const metadataUnchanged =
    existing !== null &&
    existing.packageVersion === evt.packageVersion &&
    existing.runtimeVersion === evt.runtimeVersion &&
    existing.framework === evt.framework &&
    existing.storageAdapter === evt.storageAdapter &&
    existing.environment === evt.environment;

  const isActivation = evt.event === 'activation' ? 1 : 0;
  const isHeartbeat = evt.event === 'heartbeat' ? 1 : 0;

  const dateSet = new Set<string>(existing?.recentDates || []);
  dateSet.add(evt.activityDate);
  const recentDates = Array.from(dateSet).sort().slice(-MAX_RECENT_DATES_TRACKED);
  const incomingIsNewerOrEqual = !existing || evt.activityDate >= existing.lastSeenDate;

  const computedSecretHash =
    existing?.secretHash ||
    (rawSecret ? await deriveInstallationSecretHash(evt.installationId, rawSecret) : undefined);

  const updatedInstall: InstallationRecord = existing
    ? {
      installationId: evt.installationId,
      ...(computedSecretHash ? { secretHash: computedSecretHash } : {}),
      packageVersion: incomingIsNewerOrEqual ? evt.packageVersion : existing.packageVersion,
      runtimeVersion: incomingIsNewerOrEqual ? evt.runtimeVersion : existing.runtimeVersion,
      framework: incomingIsNewerOrEqual ? evt.framework : existing.framework,
      storageAdapter: incomingIsNewerOrEqual ? evt.storageAdapter : existing.storageAdapter,
      environment: incomingIsNewerOrEqual ? evt.environment : existing.environment,
      firstSeenDate: existing.firstSeenDate <= evt.activityDate ? existing.firstSeenDate : evt.activityDate,
      lastSeenDate: existing.lastSeenDate >= evt.activityDate ? existing.lastSeenDate : evt.activityDate,
      firstSeenAt: Math.min(existing.firstSeenAt, evt.timestampMs),
      lastSeenAt: Math.max(existing.lastSeenAt, evt.timestampMs),
      activationCount: existing.activationCount + isActivation,
      heartbeatCount: existing.heartbeatCount + isHeartbeat,
      recentDates,
      dailyEventCountDate: evt.activityDate,
      dailyEventCount: prevDailyCount + 1,
      ...(nextNonces.length > 0 ? { recentNonces: nextNonces } : {})
    }
    : {
      installationId: evt.installationId,
      ...(computedSecretHash ? { secretHash: computedSecretHash } : {}),
      packageVersion: evt.packageVersion,
      runtimeVersion: evt.runtimeVersion,
      framework: evt.framework,
      storageAdapter: evt.storageAdapter,
      environment: evt.environment,
      firstSeenDate: evt.activityDate,
      lastSeenDate: evt.activityDate,
      firstSeenAt: evt.timestampMs,
      lastSeenAt: evt.timestampMs,
      activationCount: isActivation,
      heartbeatCount: isHeartbeat,
      recentDates,
      dailyEventCountDate: evt.activityDate,
      dailyEventCount: 1,
      ...(nextNonces.length > 0 ? { recentNonces: nextNonces } : {})
    };

  await store.putJson(
    instKey,
    updatedInstall,
    existingWrap ? { ifMatch: requireEtag(existingWrap.etag) } : { ifNoneMatch: "*" }
  );

  // Skip pending/dirty writes when same UTC day heartbeat carries unchanged metadata
  if (sameDayAlreadyRecorded && metadataUnchanged && evt.event === 'heartbeat') {
    return { statusCode: 202, deduplicatedSameDay: true };
  }

  const pendingMarker: PendingActivityRecord = {
    installationId: evt.installationId,
    activityDate: evt.activityDate,
    packageVersion: evt.packageVersion,
    runtimeVersion: evt.runtimeVersion,
    framework: evt.framework,
    storageAdapter: evt.storageAdapter,
    environment: evt.environment,
    firstSeenDate: updatedInstall.firstSeenDate,
    firstEventAt: evt.timestampMs,
    lastEventAt: evt.timestampMs
  };

  const dirtyMarker: DirtyFlagRecord = {
    date: evt.activityDate,
    markedAt: nowMs
  };

  await Promise.all([
    store.putJson(pendingActivityKey(evt.activityDate, evt.installationId), pendingMarker),
    store.putJson(dirtyDateKey(evt.activityDate), dirtyMarker)
  ]);

  return { statusCode: 202, deduplicatedSameDay: sameDayAlreadyRecorded };
}

async function removeIdFromRollups(
  store: TelemetryObjectStore,
  cleanId: string,
  dates: string[],
  months: string[],
  maxSubrequests: number
): Promise<{ pendingDates: string[]; pendingMonths: string[]; subrequestsUsed: number }> {
  let subrequestsUsed = 0;
  const remainingDates: string[] = [];
  const remainingMonths: string[] = [];

  for (let i = 0; i < dates.length; i++) {
    const dateStr = dates[i];
    if (subrequestsUsed + 2 > maxSubrequests) {
      remainingDates.push(...dates.slice(i));
      break;
    }
    const dKey = dailyRollupKey(dateStr);
    const wrap = await getJsonWithOptionalMeta<DailyRollup>(store, dKey);
    subrequestsUsed++;
    if (wrap && wrap.data.installations && wrap.data.installations[cleanId]) {
      const nextMap = { ...wrap.data.installations };
      delete nextMap[cleanId];
      const nextCount = Object.keys(nextMap).length;
      if (nextCount === 0) {
        await store.deleteObject(dKey);
      } else {
        await store.putJson(
          dKey,
          { date: dateStr, updatedAt: Date.now(), activeCount: nextCount, installations: nextMap },
          wrap.etag ? { ifMatch: wrap.etag } : undefined
        );
      }
      subrequestsUsed++;
    }
  }

  const shard = shardForId(cleanId);
  for (let i = 0; i < months.length; i++) {
    const monthStr = months[i];
    if (subrequestsUsed + 4 > maxSubrequests) {
      remainingMonths.push(...months.slice(i));
      break;
    }

    // Remove from sharded monthly rollup + legacy unsharded monthly rollup if present
    for (const mKey of [monthlyShardRollupKey(monthStr, shard), legacyMonthlyRollupKey(monthStr)]) {
      const wrap = await getJsonWithOptionalMeta<MonthlyRollup>(store, mKey);
      subrequestsUsed++;
      if (wrap && wrap.data.installations && wrap.data.installations[cleanId]) {
        const nextMap = { ...wrap.data.installations };
        delete nextMap[cleanId];
        if (Object.keys(nextMap).length === 0) {
          await store.deleteObject(mKey);
        } else {
          await store.putJson(
            mKey,
            { ...wrap.data, updatedAt: Date.now(), installations: nextMap },
            wrap.etag ? { ifMatch: wrap.etag } : undefined
          );
        }
        subrequestsUsed++;
      }
    }
  }

  return {
    pendingDates: remainingDates,
    pendingMonths: remainingMonths,
    subrequestsUsed
  };
}

/**
 * Deletes an installation record (including all B2 versions if versioned), pending/daily markers,
 * and cleans rollups cleanly within Worker subrequest budgets. Queues a tombstone for async cleanup
 * if an installation spans many months/days.
 */
export async function deleteInstallationData(
  store: TelemetryObjectStore,
  installationId: string,
  options?: {
    installationSecret?: string;
    isAdmin?: boolean;
    purgeVersions?: boolean;
    maxSubrequests?: number;
  }
): Promise<{ statusCode: number; removedKeys: number; queuedForBackgroundRollupCleanup?: boolean }> {
  const cleanId = installationId.trim().toLowerCase();
  const isAdmin = Boolean(options?.isAdmin);
  const instWrap = await getJsonWithOptionalMeta<InstallationRecord>(store, installationKey(cleanId));
  const inst = instWrap ? instWrap.data : null;

  if (!isAdmin) {
    const rawSecret = options?.installationSecret || '';
    if (!inst || !inst.secretHash || !INSTALL_SECRET_RE.test(rawSecret)) {
      return { statusCode: 401, removedKeys: 0 };
    }
    const secretHash = await deriveInstallationSecretHash(cleanId, rawSecret);
    if (!constantTimeEqual(secretHash, inst.secretHash)) {
      return { statusCode: 401, removedKeys: 0 };
    }
  }

  if (!inst) {
    return { statusCode: 200, removedKeys: 0 };
  }

  const maxBudget = options?.maxSubrequests ?? 28;
  const purgeVersions = options?.purgeVersions !== false;

  const candidateDates = Array.from(
    new Set<string>([
      ...(inst.recentDates || []),
      ...(inst.firstSeenDate ? [inst.firstSeenDate] : []),
      ...(inst.lastSeenDate ? [inst.lastSeenDate] : [])
    ])
  ).sort();

  const keysToDelete: string[] = [installationKey(cleanId)];
  for (const dateStr of candidateDates) {
    keysToDelete.push(pendingActivityKey(dateStr, cleanId));
    keysToDelete.push(legacyDailySeenKey(dateStr, cleanId));
  }

  let removedKeys = 0;
  let subrequestsUsed = 0;

  if (purgeVersions) {
    const purgeRes = await purgeAllVersionsForKeys(store, keysToDelete, Math.max(8, Math.floor(maxBudget * 0.5)));
    removedKeys = purgeRes.deletedCount;
    subrequestsUsed += purgeRes.subrequestsUsed;
    if (purgeRes.remainingKeys.length > 0) {
      removedKeys += await store.deleteObjects(purgeRes.remainingKeys);
      subrequestsUsed++;
    }
  } else {
    removedKeys = await store.deleteObjects(keysToDelete);
    subrequestsUsed += Math.ceil(keysToDelete.length / 1000);
  }

  const candidateMonths = Array.from(new Set(candidateDates.map((d) => d.slice(0, 7)))).sort();
  const rollupCleanRes = await removeIdFromRollups(
    store,
    cleanId,
    candidateDates,
    candidateMonths,
    Math.max(4, maxBudget - subrequestsUsed - 2)
  );

  let queuedForBackgroundRollupCleanup = false;
  if (rollupCleanRes.pendingDates.length > 0 || rollupCleanRes.pendingMonths.length > 0) {
    queuedForBackgroundRollupCleanup = true;
    const tombstone: DeletionTombstoneRecord = {
      installationId: cleanId,
      pendingDates: rollupCleanRes.pendingDates,
      pendingMonths: rollupCleanRes.pendingMonths,
      createdAt: Date.now()
    };
    await store.putJson(deletionTombstoneKey(cleanId), tombstone);
  }

  await store.deleteObject(STATS_CACHE_KEY);
  return { statusCode: 200, removedKeys, queuedForBackgroundRollupCleanup };
}

async function drainDeletionTombstones(
  store: TelemetryObjectStore,
  maxSubrequests: number
): Promise<number> {
  if (maxSubrequests < 6) return 0;
  let used = 0;
  const page = await store.listObjectsPage({ prefix: 'deletions/', maxKeys: 5 });
  used++;

  for (const entry of page.objects) {
    if (used + 4 > maxSubrequests) break;
    const tombstone = await store.getJson<DeletionTombstoneRecord>(entry.key);
    used++;
    if (!tombstone) {
      await store.deleteObject(entry.key);
      used++;
      continue;
    }

    const res = await removeIdFromRollups(
      store,
      tombstone.installationId,
      tombstone.pendingDates,
      tombstone.pendingMonths,
      maxSubrequests - used - 1
    );
    used += res.subrequestsUsed;

    if (res.pendingDates.length === 0 && res.pendingMonths.length === 0) {
      await store.deleteObject(entry.key);
      used++;
    } else {
      await store.putJson(entry.key, {
        ...tombstone,
        pendingDates: res.pendingDates,
        pendingMonths: res.pendingMonths
      });
      used++;
      break;
    }
  }

  return used;
}

/**
 * Resumable, paginated, lease-locked, ETag-protected compaction.
 * Never stalls permanently when installations exceed Cloudflare's subrequest cap:
 * compacts a bounded batch of `pending/{date}/` objects per invocation, merges
 * them atomically into `rollups/daily/{date}.json` and sharded `rollups/months/{YYYY-MM}/{shard}.json`,
 * deletes only the compacted pending objects, and tracks legacy cursors in `checkpoints/compaction.json`.
 */
export async function compactDirtyDates(
  store: TelemetryObjectStore,
  maxSubrequestBudget = DEFAULT_COMPACT_MAX_SUBREQUESTS,
  batchSize = DEFAULT_COMPACT_BATCH_SIZE,
  diagnostics?: Diagnostics
): Promise<{
  compactedDates: string[];
  processedObjects: number;
  remainingDirtyDates: number;
  status: 'idle' | 'complete' | 'partial' | 'locked';
}> {
  let subrequestsUsed = 0;
  const runId = crypto.randomUUID();

  // 1. Acquire short-lived lease lock to prevent concurrent compaction overwrite races
  diagnostics?.at('lock_read');
  const lockWrap = await getJsonWithOptionalMeta<CompactionLockRecord>(store, COMPACTION_LOCK_KEY);
  subrequestsUsed++;
  if (lockWrap && lockWrap.data.expiresAt > Date.now()) {
    return { compactedDates: [], processedObjects: 0, remainingDirtyDates: 1, status: 'locked' };
  }

  let myLockEtag: string | undefined;
  try {
    diagnostics?.at('lock_acquire');
    const lockPutRes = await store.putJson(
      COMPACTION_LOCK_KEY,
      { owner: runId, expiresAt: Date.now() + COMPACTION_LOCK_TTL_MS } satisfies CompactionLockRecord,
      lockWrap ? { ifMatch: requireEtag(lockWrap.etag) } : { ifNoneMatch: "*" }
    );
    myLockEtag = lockPutRes && 'etag' in lockPutRes ? lockPutRes.etag : undefined;
    subrequestsUsed++;
  } catch (err) {
    if (err instanceof PreconditionFailedError) {
      return { compactedDates: [], processedObjects: 0, remainingDirtyDates: 1, status: 'locked' };
    }
    throw err;
  }

  const compactedDates: string[] = [];
  let processedObjects = 0;
  let remainingDirtyDates = 0;

  try {
    // 2. Drain any queued large-history deletion tombstones first
    diagnostics?.at('tombstone_cleanup');
    subrequestsUsed += await drainDeletionTombstones(
      store,
      Math.max(0, Math.floor((maxSubrequestBudget - subrequestsUsed) / 3))
    );

    diagnostics?.at('checkpoint_read');
    const checkpointWrap = await getJsonWithOptionalMeta<CompactionCheckpointRecord>(store, COMPACTION_CHECKPOINT_KEY);
    subrequestsUsed++;
    const checkpoint = checkpointWrap?.data || null;

    diagnostics?.at('dirty_list');
    const dirtyPage = await store.listObjectsPage({ prefix: 'dirty/', maxKeys: 100 });
    subrequestsUsed++;

    const uniqueDates = Array.from(
      new Set(
        dirtyPage.objects
          .map((o) => {
            const m = /^dirty\/(\d{4}-\d{2}-\d{2})\.flag$/.exec(o.key);
            return m ? m[1] : null;
          })
          .filter((d): d is string => Boolean(d))
      )
    ).sort();

    if (uniqueDates.length === 0 && !checkpoint?.activeDate) {
      return { compactedDates: [], processedObjects: 0, remainingDirtyDates: 0, status: 'idle' };
    }

    const orderedDates =
      checkpoint?.activeDate && !uniqueDates.includes(checkpoint.activeDate)
        ? [checkpoint.activeDate, ...uniqueDates].sort()
        : uniqueDates;

    remainingDirtyDates = orderedDates.length;

    for (const dateStr of orderedDates) {
      if (subrequestsUsed + 8 > maxSubrequestBudget) {
        break;
      }

      // Compute safe batch limit leaving room for list + rollup reads/writes + delete + lock cleanup
      const remainingBudget = maxSubrequestBudget - subrequestsUsed;
      const safeBatchLimit = Math.max(1, Math.min(batchSize, Math.floor((remainingBudget - 10) / 4)));

      // Check partitioned pending queue first
      diagnostics?.at('pending_list');
      const pendingPage = await store.listObjectsPage({
        prefix: `pending/${dateStr}/`,
        maxKeys: safeBatchLimit
      });
      subrequestsUsed++;

      let legacyPageKeys: string[] = [];
      let legacyToken = checkpoint?.activeDate === dateStr ? checkpoint.legacyContinuationToken : undefined;
      let legacyHasMore = false;

      if (pendingPage.objects.length === 0) {
        // Check legacy daily/{date}/seen/ markers with resumable continuationToken
        diagnostics?.at('legacy_list');
        const legacyPage = await store.listObjectsPage({
          prefix: `daily/${dateStr}/seen/`,
          maxKeys: safeBatchLimit,
          ...(legacyToken ? { continuationToken: legacyToken } : {})
        });
        subrequestsUsed++;
        legacyPageKeys = legacyPage.objects.map((o) => o.key);
        legacyHasMore = legacyPage.isTruncated;
        legacyToken = legacyPage.isTruncated ? legacyPage.nextContinuationToken : undefined;
      }

      const keysToRead =
        pendingPage.objects.length > 0 ? pendingPage.objects.map((o) => o.key) : legacyPageKeys;

      if (keysToRead.length > 0) {
        diagnostics?.at('activity_read');
        const records = await mapWithConcurrency(keysToRead, B2_FETCH_CONCURRENCY, (k) =>
          store.getJson<PendingActivityRecord>(k)
        );
        subrequestsUsed += keysToRead.length;

        const batchSnapshots: Record<string, CompactInstallSnapshot> = {};
        for (const rec of records) {
          if (!rec || !rec.installationId) continue;
          batchSnapshots[rec.installationId] = {
            v: rec.packageVersion,
            rt: rec.runtimeVersion,
            fw: rec.framework,
            st: rec.storageAdapter,
            env: rec.environment,
            fs: rec.firstSeenDate || rec.activityDate,
            ls: rec.activityDate
          };
        }

        processedObjects += keysToRead.length;
        const batchIds = Object.keys(batchSnapshots);

        if (batchIds.length > 0) {
          // Atomically merge batch into daily rollup using ETag If-Match
          diagnostics?.at('daily_rollup_update');
          await updateJsonAtomic<DailyRollup>(
            store,
            dailyRollupKey(dateStr),
            (existing) => {
              const merged = { ...(existing?.installations || {}) };
              for (const id of batchIds) {
                merged[id] = mergeSnapshot(merged[id], batchSnapshots[id]);
              }
              return {
                date: dateStr,
                updatedAt: Date.now(),
                activeCount: Object.keys(merged).length,
                installations: merged
              };
            },
            (delta) => {
              subrequestsUsed += delta;
            }
          );

          // Group snapshots by hex shard (`0`..`f`) to keep rollup objects small (<1 MB even at 100k MAU)
          const monthStr = dateStr.slice(0, 7);
          const byShard = new Map<string, Record<string, CompactInstallSnapshot>>();
          for (const id of batchIds) {
            const shard = shardForId(id);
            const bucket = byShard.get(shard) || {};
            bucket[id] = batchSnapshots[id];
            byShard.set(shard, bucket);
          }

          diagnostics?.at('monthly_rollup_update');
          for (const [shard, shardSnaps] of byShard.entries()) {
            await updateJsonAtomic<MonthlyRollup>(
              store,
              monthlyShardRollupKey(monthStr, shard),
              (existing) => {
                const merged = { ...(existing?.installations || {}) };
                for (const [id, snap] of Object.entries(shardSnaps)) {
                  merged[id] = mergeSnapshot(merged[id], snap);
                }
                return {
                  month: monthStr,
                  shard,
                  updatedAt: Date.now(),
                  installations: merged
                };
              },
              (delta) => {
                subrequestsUsed += delta;
              }
            );
          }
        }

        // Delete compacted `pending/` objects so subsequent runs process only remaining items
        if (pendingPage.objects.length > 0) {
          diagnostics?.at('pending_delete');
          await store.deleteObjects(keysToRead);
          subrequestsUsed++;
        }
      }

      const morePending = pendingPage.isTruncated;
      if (morePending || legacyHasMore) {
        // Persist resumable checkpoint so next invocation picks up cleanly without stalling
        diagnostics?.at('checkpoint_write');
        await store.putJson(COMPACTION_CHECKPOINT_KEY, {
          activeDate: dateStr,
          ...(legacyToken ? { legacyContinuationToken: legacyToken } : {}),
          processedCount: (checkpoint?.activeDate === dateStr ? checkpoint.processedCount : 0) + keysToRead.length,
          updatedAt: Date.now()
        } satisfies CompactionCheckpointRecord);
        subrequestsUsed++;
        break;
      }

      // Finished all items for `dateStr`: remove dirty flag and checkpoint
      diagnostics?.at('dirty_delete');
      await store.deleteObject(dirtyDateKey(dateStr));
      subrequestsUsed++;
      if (checkpoint?.activeDate === dateStr) {
        diagnostics?.at('checkpoint_delete');
        await store.deleteObject(COMPACTION_CHECKPOINT_KEY);
        subrequestsUsed++;
      }

      compactedDates.push(dateStr);
      remainingDirtyDates = Math.max(0, remainingDirtyDates - 1);
    }

    if (processedObjects > 0 || compactedDates.length > 0) {
      diagnostics?.at('cache_invalidate');
      await store.deleteObject(STATS_CACHE_KEY);
    }

    return {
      compactedDates,
      processedObjects,
      remainingDirtyDates,
      status: remainingDirtyDates > 0 ? 'partial' : 'complete'
    };
  } finally {
    try {
      // Conditionally expire only our own lease via If-Match so a newer replaced lease is never cleared
      if (myLockEtag) {
        await store.putJson(
          COMPACTION_LOCK_KEY,
          { owner: runId, expiresAt: 0 } satisfies CompactionLockRecord,
          { ifMatch: myLockEtag }
        );
      } else {
        const current = await store.getJson<CompactionLockRecord>(COMPACTION_LOCK_KEY);
        if (current?.owner === runId) {
          await store.deleteObject(COMPACTION_LOCK_KEY);
        }
      }
    } catch (error) {
      // A replaced lease is expected. Other cleanup failures leave the lease to expire naturally.
      if (!(error instanceof PreconditionFailedError)) {
        diagnostics?.recovered(error, 'COMPACTION_FAILED', 'execute', 'lock_release');
      }
    }
  }
}

function toSortedDistribution<K extends string>(
  counts: Map<string, number>,
  keyName: K
): Array<Record<K, string> & { installations: number }> {
  return Array.from(counts.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .map(([val, installations]) => ({ [keyName]: val, installations } as Record<K, string> & { installations: number }));
}

export async function queryTelemetryStats(
  store: TelemetryObjectStore,
  nowMs = Date.now(),
  cacheTtlMs = DEFAULT_STATS_CACHE_TTL_SEC * 1000,
  compactBatchSize = DEFAULT_COMPACT_BATCH_SIZE,
  compactMaxSubrequests = DEFAULT_COMPACT_MAX_SUBREQUESTS,
  diagnostics?: Diagnostics
): Promise<Record<string, unknown>> {
  diagnostics?.begin('statistics_calculation', 'STATS_AGGREGATION_FAILED', 'calculate_statistics');
  const today = formatUtcDate(nowMs);
  const wauStart = shiftUtcDate(nowMs, -6);
  const mauStart = shiftUtcDate(nowMs, -29);
  const day1Cutoff = shiftUtcDate(nowMs, -1);
  const day7Cutoff = shiftUtcDate(nowMs, -7);
  const day30Cutoff = shiftUtcDate(nowMs, -30);

  diagnostics?.begin('dirty_date_listing', 'DIRTY_LIST_FAILED', 'list_objects_v2');
  const dirtyPage = await store.listObjectsPage({ prefix: 'dirty/', maxKeys: 50 });
  if (dirtyPage.objects.length === 0 && cacheTtlMs > 0) {
    diagnostics?.begin('cache_retrieval', 'CACHE_READ_FAILED', 'get_object');
    const cached = await store.getJson<StatsCacheRecord>(STATS_CACHE_KEY);
    if (
      cached &&
      cached.asOfUtcDate === today &&
      !cached.partial &&
      nowMs - cached.generatedAt <= cacheTtlMs
    ) {
      if (!cached.stats || typeof cached.stats !== 'object' || Array.isArray(cached.stats)) {
        throw new OperationalError('CACHE_READ_FAILED', { operation: 'get_object', retryable: false });
      }
      return cached.stats;
    }
  }

  let compactionPartial = false;
  if (dirtyPage.objects.length > 0) {
    diagnostics?.begin('compaction', 'COMPACTION_FAILED');
    const before = store.storageBudget?.().used;
    try {
      const compaction = await compactDirtyDates(store, Math.min(24, compactMaxSubrequests), compactBatchSize, diagnostics);
      compactionPartial = compaction.remainingDirtyDates > 0;
    } finally {
      if (before !== undefined) diagnostics?.recordCompaction((store.storageBudget?.().used ?? before) - before);
    }
  }

  // Load monthly rollups (supports both sharded `rollups/months/YYYY-MM/{shard}.json` and legacy `rollups/months/YYYY-MM.json`)
  diagnostics?.begin('monthly_rollup_retrieval', 'ROLLUP_READ_FAILED', 'list_objects_v2');
  diagnostics?.at('monthly_list');
  const monthKeys: string[] = [];
  let monthToken: string | undefined;
  do {
    const page = await store.listObjectsPage({
      prefix: 'rollups/months/',
      maxKeys: 250,
      ...(monthToken ? { continuationToken: monthToken } : {})
    });
    for (const obj of page.objects) {
      if (obj.key.endsWith('.json')) {
        monthKeys.push(obj.key);
      }
    }
    if (page.isTruncated && (!page.nextContinuationToken || page.nextContinuationToken === monthToken)) {
      throw new OperationalError('STORAGE_INVALID_XML', { operation: 'list_objects_v2' });
    }
    monthToken = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (monthToken && monthKeys.length < 300);

  diagnostics?.recordRollups(monthKeys.length);
  const remaining = store.storageBudget?.().remaining;
  const requiredSubrequests = monthKeys.length + (!compactionPartial && cacheTtlMs > 0 ? 1 : 0);
  if (monthToken || (remaining !== undefined && requiredSubrequests > remaining)) {
    diagnostics?.at('monthly_read');
    throw new OperationalError('STORAGE_BUDGET_EXHAUSTED', {
      operation: 'check_budget', requiredSubrequests, retryable: dirtyPage.objects.length > 0
    });
  }

  // Bounded concurrency fetch to stay within Cloudflare outbound socket limits
  diagnostics?.at('monthly_read');
  const monthRollups = await mapWithConcurrency(monthKeys, B2_FETCH_CONCURRENCY, async (key) => {
    const rollup = await store.getJson<MonthlyRollup>(key, { requireObject: true });
    if (!rollup) throw new OperationalError('STORAGE_OBJECT_NOT_FOUND', { operation: 'get_object' });
    return rollup;
  });

  diagnostics?.begin('statistics_calculation', 'STATS_AGGREGATION_FAILED', 'calculate_statistics');
  const allInstalls = new Map<string, CompactInstallSnapshot>();
  for (const rollup of monthRollups) {
    if (!rollup.installations || typeof rollup.installations !== 'object' || Array.isArray(rollup.installations)) {
      throw new OperationalError('STATS_AGGREGATION_FAILED', { operation: 'calculate_statistics' });
    }
    for (const [id, snap] of Object.entries(rollup.installations)) {
      if (!snap || typeof snap !== 'object' ||
        ![snap.v, snap.rt, snap.fw, snap.st, snap.env].every((value) => typeof value === 'string') ||
        ![snap.fs, snap.ls].every((value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value))) {
        throw new OperationalError('STATS_AGGREGATION_FAILED', { operation: 'calculate_statistics' });
      }
      allInstalls.set(id, mergeSnapshot(allInstalls.get(id), snap));
    }
  }

  let dau = 0;
  let wau = 0;
  let mau = 0;
  const totalRetained = allInstalls.size;

  const versions = new Map<string, number>();
  const frameworks = new Map<string, number>();
  const storageAdapters = new Map<string, number>();
  const runtimes = new Map<string, number>();
  const environments = new Map<string, number>();

  let prodTotal = 0;
  let prodDau = 0;
  let prodWau = 0;
  let prodMau = 0;
  const prodVersions = new Map<string, number>();
  const prodFrameworks = new Map<string, number>();
  const prodStorage = new Map<string, number>();

  let day1Cohort = 0;
  let day1Retained = 0;
  let day7Cohort = 0;
  let day7Retained = 0;
  let day30Cohort = 0;
  let day30Retained = 0;

  for (const snap of allInstalls.values()) {
    const isProduction = snap.env === 'production';
    if (isProduction) prodTotal++;

    if (snap.ls === today) {
      dau++;
      if (isProduction) prodDau++;
    }
    if (snap.ls >= wauStart) {
      wau++;
      if (isProduction) prodWau++;
    }
    if (snap.ls >= mauStart) {
      mau++;
      versions.set(snap.v, (versions.get(snap.v) || 0) + 1);
      frameworks.set(snap.fw, (frameworks.get(snap.fw) || 0) + 1);
      storageAdapters.set(snap.st, (storageAdapters.get(snap.st) || 0) + 1);
      runtimes.set(snap.rt, (runtimes.get(snap.rt) || 0) + 1);
      environments.set(snap.env, (environments.get(snap.env) || 0) + 1);

      if (isProduction) {
        prodMau++;
        prodVersions.set(snap.v, (prodVersions.get(snap.v) || 0) + 1);
        prodFrameworks.set(snap.fw, (prodFrameworks.get(snap.fw) || 0) + 1);
        prodStorage.set(snap.st, (prodStorage.get(snap.st) || 0) + 1);
      }
    }

    if (snap.fs <= day1Cutoff) {
      day1Cohort++;
      if (snap.ls >= addUtcDaysToDateString(snap.fs, 1)) day1Retained++;
    }
    if (snap.fs <= day7Cutoff) {
      day7Cohort++;
      if (snap.ls >= addUtcDaysToDateString(snap.fs, 7)) day7Retained++;
    }
    if (snap.fs <= day30Cutoff) {
      day30Cohort++;
      if (snap.ls >= addUtcDaysToDateString(snap.fs, 30)) day30Retained++;
    }
  }

  const denominator = mau > 0 ? mau : totalRetained;
  const prodShareBase = mau > 0 ? prodMau : prodTotal;
  const prodSharePercent = denominator > 0 ? Number(((prodShareBase / denominator) * 100).toFixed(2)) : 0;

  const stats: Record<string, unknown> = {
    asOfUtcDate: today,
    storageBackend: 'backblaze-b2-s3',
    ...(compactionPartial ? { compactionPending: true } : {}),
    activeInstallations: {
      dau,
      wau,
      mau,
      totalRetained
    },
    production: {
      totalInstallations: prodTotal,
      dau: prodDau,
      wau: prodWau,
      mau: prodMau,
      sharePercent: prodSharePercent,
      versions: toSortedDistribution(prodVersions, 'package_version'),
      frameworks: toSortedDistribution(prodFrameworks, 'framework'),
      storageAdapters: toSortedDistribution(prodStorage, 'storage_adapter')
    },
    adoption: {
      versions: toSortedDistribution(versions, 'package_version'),
      frameworks: toSortedDistribution(frameworks, 'framework'),
      storageAdapters: toSortedDistribution(storageAdapters, 'storage_adapter'),
      runtimes: toSortedDistribution(runtimes, 'runtime_version'),
      environments: toSortedDistribution(environments, 'environment')
    },
    retention: {
      day1: { cohort: day1Cohort, retained: day1Retained },
      day7: { cohort: day7Cohort, retained: day7Retained },
      day30: { cohort: day30Cohort, retained: day30Retained }
    }
  };

  if (!compactionPartial && cacheTtlMs > 0) {
    diagnostics?.begin('cache_persistence', 'CACHE_WRITE_FAILED', 'put_object');
    await store.putJson(STATS_CACHE_KEY, {
      asOfUtcDate: today,
      generatedAt: nowMs,
      partial: false,
      stats
    } satisfies StatsCacheRecord);
  }

  return stats;
}

/**
 * Budget-aware retention cleanup removing expired `pending/`, legacy `daily/`,
 * `rollups/daily/`, expired `installations/` (including all B2 file versions),
 * and stale monthly shard entries.
 */
export async function runRetentionPrune(
  store: TelemetryObjectStore,
  retentionDays: number,
  nowMs = Date.now(),
  options?: { purgeVersions?: boolean; maxSubrequests?: number; compactBatchSize?: number; diagnostics?: Diagnostics }
): Promise<{
  pruned: boolean;
  retentionDays: number;
  cutoffDate?: string;
  deletedObjects?: number;
  hasMore?: boolean;
}> {
  if (retentionDays <= 0) {
    return { pruned: false, retentionDays };
  }

  const maxBudget = options?.maxSubrequests ?? DEFAULT_COMPACT_MAX_SUBREQUESTS;
  const purgeVersions = options?.purgeVersions !== false;
  let subrequestsUsed = 0;

  const diagnostics = options?.diagnostics;
  diagnostics?.begin('compaction', 'COMPACTION_FAILED');
  await compactDirtyDates(
    store,
    Math.min(20, maxBudget),
    options?.compactBatchSize ?? DEFAULT_COMPACT_BATCH_SIZE,
    diagnostics
  );

  diagnostics?.begin('retention', 'RETENTION_FAILED');
  diagnostics?.at('expired_activity');
  const cutoffDate = shiftUtcDate(nowMs, -retentionDays);
  let deletedObjects = 0;
  let hasMore = false;

  // 1. Prune expired `pending/{date}/`, `daily/{date}/`, `rollups/daily/{date}.json`, and `dirty/{date}.flag`
  const keysToDelete: string[] = [];
  const expiredDates = new Set<string>();

  for (const dirPrefix of ['pending/', 'daily/']) {
    if (subrequestsUsed + 4 > maxBudget) {
      hasMore = true;
      break;
    }
    const dirPage = await store.listObjectsPage({
      prefix: dirPrefix,
      delimiter: '/',
      maxKeys: 200
    });
    subrequestsUsed++;
    const escapedPrefix = dirPrefix.replace('/', '\\/');
    const dirRx = new RegExp(`^${escapedPrefix}(\\d{4}-\\d{2}-\\d{2})\\/$`);
    for (const cp of dirPage.commonPrefixes) {
      const m = dirRx.exec(cp);
      if (m && m[1] < cutoffDate) {
        expiredDates.add(m[1]);
      }
    }
    if (dirPage.isTruncated) hasMore = true;
  }

  for (const dateStr of Array.from(expiredDates).sort()) {
    keysToDelete.push(dailyRollupKey(dateStr), dirtyDateKey(dateStr));
    for (const daySubPrefix of [`pending/${dateStr}/`, `daily/${dateStr}/`]) {
      if (subrequestsUsed + 3 > maxBudget) {
        hasMore = true;
        break;
      }
      const p = await store.listObjectsPage({ prefix: daySubPrefix, maxKeys: 500 });
      subrequestsUsed++;
      for (const obj of p.objects) {
        keysToDelete.push(obj.key);
      }
      if (p.isTruncated) hasMore = true;
    }
  }

  // Also check `rollups/daily/` directly for expired rollups whose seen prefixes were already cleaned
  if (subrequestsUsed + 3 <= maxBudget) {
    const rollupDayPage = await store.listObjectsPage({ prefix: 'rollups/daily/', maxKeys: 200 });
    subrequestsUsed++;
    for (const obj of rollupDayPage.objects) {
      const m = /^rollups\/daily\/(\d{4}-\d{2}-\d{2})\.json$/.exec(obj.key);
      if (m && m[1] < cutoffDate) {
        keysToDelete.push(obj.key);
      }
    }
  }

  if (keysToDelete.length > 0) {
    if (purgeVersions) {
      const res = await purgeAllVersionsForKeys(
        store,
        keysToDelete,
        Math.max(4, Math.floor((maxBudget - subrequestsUsed) / 2))
      );
      deletedObjects += res.deletedCount;
      subrequestsUsed += res.subrequestsUsed;
      if (res.remainingKeys.length > 0) {
        deletedObjects += await store.deleteObjects(res.remainingKeys);
        subrequestsUsed++;
      }
    } else {
      deletedObjects += await store.deleteObjects(keysToDelete);
      subrequestsUsed++;
    }
  }

  // 2. Prune expired installations across monthly rollups (bounded by remaining subrequests)
  diagnostics?.at('expired_installations');
  if (subrequestsUsed + 4 <= maxBudget) {
    const monthPage = await store.listObjectsPage({ prefix: 'rollups/months/', maxKeys: 100 });
    subrequestsUsed++;
    const monthKeys = monthPage.objects.map((o) => o.key).filter((k) => k.endsWith('.json'));

    const loadedMonths: Array<{ key: string; doc: MonthlyRollup; etag?: string }> = [];
    const globalLatestLastSeen = new Map<string, string>();

    const sliceKeys = monthKeys.slice(0, Math.max(1, maxBudget - subrequestsUsed - 4));
    if (sliceKeys.length < monthKeys.length) hasMore = true;

    const fetched = await mapWithConcurrency(sliceKeys, B2_FETCH_CONCURRENCY, (k) =>
      getJsonWithOptionalMeta<MonthlyRollup>(store, k)
    );
    subrequestsUsed += sliceKeys.length;

    fetched.forEach((wrap, idx) => {
      if (!wrap || !wrap.data || !wrap.data.installations) return;
      loadedMonths.push({ key: sliceKeys[idx], doc: wrap.data, ...(wrap.etag ? { etag: wrap.etag } : {}) });
      for (const [id, snap] of Object.entries(wrap.data.installations)) {
        const prev = globalLatestLastSeen.get(id);
        if (!prev || snap.ls > prev) {
          globalLatestLastSeen.set(id, snap.ls);
        }
      }
    });

    const expiredInstallKeys: string[] = [];
    for (const [id, latestDate] of globalLatestLastSeen.entries()) {
      if (latestDate < cutoffDate) {
        expiredInstallKeys.push(installationKey(id));
      }
    }

    if (expiredInstallKeys.length > 0) {
      if (purgeVersions) {
        const res = await purgeAllVersionsForKeys(store, expiredInstallKeys, Math.max(4, maxBudget - subrequestsUsed));
        deletedObjects += res.deletedCount;
        subrequestsUsed += res.subrequestsUsed;
        if (res.remainingKeys.length > 0) {
          hasMore = true;
        }
      } else {
        deletedObjects += await store.deleteObjects(expiredInstallKeys);
        subrequestsUsed++;
      }
    }

    for (const entry of loadedMonths) {
      diagnostics?.at('expired_rollups');
      if (subrequestsUsed + 1 > maxBudget) {
        hasMore = true;
        break;
      }
      let changed = false;
      for (const id of Object.keys(entry.doc.installations)) {
        if (entry.doc.installations[id].ls < cutoffDate || (globalLatestLastSeen.get(id) ?? '') < cutoffDate) {
          delete entry.doc.installations[id];
          changed = true;
        }
      }
      if (!changed) continue;
      if (Object.keys(entry.doc.installations).length === 0) {
        await store.deleteObject(entry.key);
        deletedObjects++;
      } else {
        entry.doc.updatedAt = Date.now();
        await store.putJson(
          entry.key,
          entry.doc,
          entry.etag ? { ifMatch: entry.etag } : undefined
        );
      }
      subrequestsUsed++;
    }
  } else {
    hasMore = true;
  }

  diagnostics?.at('cache_invalidate');
  await store.deleteObject(STATS_CACHE_KEY);

  return {
    pruned: true,
    retentionDays,
    cutoffDate,
    deletedObjects,
    hasMore
  };
}

function invocationForPath(path: string): Invocation {
  switch (path) {
    case '/': return 'root';
    case '/health': return 'health';
    case '/favicon.ico': return 'favicon';
    case '/v1/events': case '/v1/telemetry': return 'ingestion';
    case '/v1/stats': return 'stats';
    case '/v1/admin/compact': return 'admin_compact';
    case '/v1/admin/prune': return 'admin_prune';
    case '/v1/admin/ready': return 'readiness';
    default: return path.startsWith('/v1/installations/') ? 'installation_delete' : 'unknown';
  }
}

async function handleRequest(request: Request, env: TelemetryWorkerEnv, diagnostics: Diagnostics): Promise<Response> {
  const method = request.method.toUpperCase();
  let path = '/';
  try {
    path = new URL(request.url).pathname;
  } catch {
    return jsonResponse({ error: 'Bad Request' }, 400);
  }
  diagnostics.invocation = invocationForPath(path);
  if (path === '/') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    return jsonResponse({
      status: 'online',
      service: 'TracerNest Telemetry',
      health: '/health'
    });
  }

  if (path === '/favicon.ico') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    return new Response(null, {
      status: 204,
      headers: { ...SECURITY_HEADERS, 'Cache-Control': 'public, max-age=86400' }
    });
  }

  if (path === '/health') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    return jsonResponse({
      status: 'ok',
      service: 'tracernest-telemetry',
      storage: 'backblaze-b2-s3',
      retentionDays: resolveRetentionDays(env)
    });
  }

  const { maxRequests, installMaxRequests, windowMs } = resolveRateLimitConfig(env);
  const replayWindowMs = resolveReplayWindowMs(env);

  if (path === '/v1/events' || path === '/v1/telemetry') {
    if (env.TELEMETRY_INGESTION_ENABLED === 'false') return jsonResponse({ error: 'Ingestion paused' }, 503);
    if (method !== 'POST') return methodNotAllowed(['POST']);

    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return jsonResponse({ error: 'Unsupported Media Type' }, 415);
    }

    diagnostics.begin('rate_limit', 'EDGE_RATE_LIMIT_FAILED', 'rate_limit');
    const edgeLimit = await checkEdgeRateLimit(
      env.TELEMETRY_RATE_LIMITER,
      await getClientBucketKey(request, env, 'events'),
      maxRequests,
      windowMs,
      diagnostics
    );
    if (!edgeLimit.allowed) {
      return jsonResponse({ error: 'Rate limit exceeded' }, 429, {
        'Retry-After': String(edgeLimit.retryAfterSec)
      });
    }

    diagnostics.begin('validation', 'REQUEST_BODY_READ_FAILED', 'read_body');
    const rawSecret = (request.headers.get('x-tracernest-install-secret') || '').trim();
    if (!INSTALL_SECRET_RE.test(rawSecret)) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    const nonce = (request.headers.get('x-tracernest-nonce') || '').trim();
    if (!NONCE_RE.test(nonce)) {
      return jsonResponse({ error: 'Missing or invalid replay nonce' }, 400);
    }

    const maxBytes = parseNumberSetting(env.TELEMETRY_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES, 256);
    const bodyRes = await readBoundedBodyText(request, maxBytes, diagnostics);
    if (!bodyRes.ok) {
      return jsonResponse(
        { error: bodyRes.status === 413 ? 'Payload too large' : 'Invalid request body' },
        bodyRes.status
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bodyRes.text);
    } catch {
      return jsonResponse({ error: 'Malformed JSON body' }, 400);
    }

    const nowMs = Date.now();
    const validatedRes = validateTelemetryPayload(parsedJson, nowMs, replayWindowMs);
    if (!validatedRes.ok) {
      return jsonResponse({ error: validatedRes.error }, 400);
    }
    const validated = validatedRes.event;

    const headerTs = parseTimestampHeader(request.headers.get('x-tracernest-timestamp'));
    if (headerTs === null || Math.abs(nowMs - headerTs) > replayWindowMs) {
      return jsonResponse({ error: 'Stale or out-of-window timestamp' }, 400);
    }

    diagnostics.begin('rate_limit', 'EDGE_RATE_LIMIT_FAILED', 'rate_limit');
    const installLimit = await checkEdgeRateLimit(
      env.TELEMETRY_INSTALL_LIMITER,
      `install:${validated.installationId}`,
      installMaxRequests,
      windowMs,
      diagnostics
    );
    if (!installLimit.allowed) {
      return jsonResponse({ error: 'Installation rate limit exceeded' }, 429, {
        'Retry-After': String(installLimit.retryAfterSec)
      });
    }

    // Fast isolate + PoP nonce deduplication before hitting Backblaze B2
    diagnostics.begin('replay_protection', 'WORKER_OPERATION_FAILED', 'nonce_cache');
    const nonceCacheKey = await sha256Hex(`event:${validated.installationId}:${nonce}`);
    if (!checkAndRecordIsolateNonce(nonceCacheKey, nowMs + replayWindowMs * 2, nowMs)) {
      return jsonResponse({ error: 'Replay detected' }, 409);
    }
    const edgeNonceFresh = await tryCheckEdgeCacheNonce(
      nonceCacheKey,
      Math.ceil((replayWindowMs * 2) / 1000),
      diagnostics
    );
    if (!edgeNonceFresh) {
      return jsonResponse({ error: 'Replay detected' }, 409);
    }

    const store = openStore(env, diagnostics);
    diagnostics.begin('ingestion', 'WORKER_OPERATION_FAILED');
    const outcome = await recordTelemetryEvent(store, validated, {
      installationSecret: rawSecret,
      nonce,
      nowMs,
      enforceAuth: true,
      dailyCap: resolveDailyRegistrationCap(env),
      registrationEnabled: env.TELEMETRY_REGISTRATION_ENABLED !== "false",
      diagnostics
    });

    if (outcome.error) {
      return jsonResponse(
        { error: outcome.error },
        outcome.statusCode,
        outcome.statusCode === 429 ? { 'Retry-After': '3600' } : {}
      );
    }

    return jsonResponse(
      {
        accepted: true,
        deduplicated: outcome.deduplicatedSameDay,
        activityDate: validated.activityDate
      },
      202
    );
  }

  if (path.startsWith('/v1/installations/')) {
    const isPostDelete = path === '/v1/installations/delete';
    if (isPostDelete && method !== 'POST') return methodNotAllowed(['POST']);
    if (!isPostDelete && method !== 'DELETE') return methodNotAllowed(['DELETE']);

    const requireAdminDelete = (env.TELEMETRY_REQUIRE_ADMIN_DELETE || 'false').toLowerCase() === 'true';
    diagnostics.begin('authentication', 'WORKER_OPERATION_FAILED', 'verify_admin');
    const adminAuthorized = isAuthorizedAdmin(request, env, diagnostics);
    if (requireAdminDelete && !adminAuthorized) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    const nowMs = Date.now();
    let rawSecret = '';

    if (!adminAuthorized) {
      diagnostics.begin('rate_limit', 'EDGE_RATE_LIMIT_FAILED', 'rate_limit');
      const delLimit = await checkEdgeRateLimit(
        env.TELEMETRY_RATE_LIMITER,
        await getClientBucketKey(request, env, 'delete'),
        installMaxRequests,
        windowMs,
        diagnostics
      );
      if (!delLimit.allowed) {
        return jsonResponse({ error: 'Rate limit exceeded' }, 429, {
          'Retry-After': String(delLimit.retryAfterSec)
        });
      }

      rawSecret = (request.headers.get('x-tracernest-install-secret') || '').trim();
      const nonce = (request.headers.get('x-tracernest-nonce') || '').trim();
      const headerTs = parseTimestampHeader(request.headers.get('x-tracernest-timestamp'));
      if (
        !INSTALL_SECRET_RE.test(rawSecret) ||
        !NONCE_RE.test(nonce) ||
        headerTs === null ||
        Math.abs(nowMs - headerTs) > replayWindowMs
      ) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }

      const nonceKey = await sha256Hex(`delete:${nonce}:${headerTs}`);
      if (!checkAndRecordIsolateNonce(nonceKey, nowMs + replayWindowMs * 2, nowMs)) {
        return jsonResponse({ error: 'Replay detected' }, 409);
      }
      const edgeDeleteNonceFresh = await tryCheckEdgeCacheNonce(
        nonceKey,
        Math.ceil((replayWindowMs * 2) / 1000),
        diagnostics
      );
      if (!edgeDeleteNonceFresh) {
        return jsonResponse({ error: 'Replay detected' }, 409);
      }
    }

    diagnostics.begin('validation', 'REQUEST_BODY_READ_FAILED', 'read_body');
    let id = '';
    if (method === 'DELETE') {
      try {
        id = decodeURIComponent(path.slice('/v1/installations/'.length));
      } catch {
        return jsonResponse({ error: 'Bad Request' }, 400);
      }
    } else {
      const contentType = (request.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        return jsonResponse({ error: 'Unsupported Media Type' }, 415);
      }
      const maxBytes = parseNumberSetting(env.TELEMETRY_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES, 256);
      const bodyRes = await readBoundedBodyText(request, maxBytes, diagnostics);
      if (!bodyRes.ok) {
        return jsonResponse(
          { error: bodyRes.status === 413 ? 'Payload too large' : 'Invalid request body' },
          bodyRes.status
        );
      }
      try {
        const body: any = JSON.parse(bodyRes.text);
        id = typeof body?.installationId === 'string' ? body.installationId.trim() : '';
      } catch {
        return jsonResponse({ error: 'Malformed JSON body' }, 400);
      }
    }

    if (!UUID_V4_RE.test(id)) {
      return jsonResponse({ error: 'Invalid installationId' }, 400);
    }

    const store = openStore(env, diagnostics);
    diagnostics.begin('installation_delete', 'WORKER_OPERATION_FAILED');
    const delResult = await deleteInstallationData(store, id, {
      installationSecret: rawSecret,
      isAdmin: adminAuthorized,
      purgeVersions: shouldPurgeVersions(env)
    });
    if (delResult.statusCode !== 200) {
      return jsonResponse({ error: 'Unauthorized' }, delResult.statusCode);
    }

    return jsonResponse(
      {
        deleted: true,
        installationId: id.toLowerCase(),
        ...(delResult.queuedForBackgroundRollupCleanup ? { rollupCleanupPending: true } : {})
      },
      200
    );
  }

  if (path === '/v1/stats' || path === '/v1/admin/ready') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    diagnostics.begin('authentication', 'WORKER_OPERATION_FAILED', 'verify_admin');
    const authErr = await enforceAdminAuth(request, env, diagnostics);
    if (authErr) return authErr;
    if (path === '/v1/admin/ready') {
      diagnostics.begin('rate_limit', 'EDGE_RATE_LIMIT_FAILED', 'rate_limit');
      const limit = await checkEdgeRateLimit(
        env.TELEMETRY_RATE_LIMITER, await getClientBucketKey(request, env, 'readiness'), 5, 60_000, diagnostics
      );
      if (!limit.allowed) return jsonResponse({ error: 'Rate limit exceeded' }, 429, {
        'Retry-After': String(limit.retryAfterSec)
      });
      const store = openStore(env, diagnostics);
      diagnostics.begin('readiness', 'READINESS_LIST_FAILED', 'list_objects_v2');
      await store.listObjectsPage({ prefix: 'dirty/', maxKeys: 1 });
      return jsonResponse({ status: 'ready' });
    }
    const store = openStore(env, diagnostics);
    const stats = await queryTelemetryStats(
      store,
      Date.now(),
      resolveStatsCacheTtlMs(env),
      resolveCompactBatchSize(env),
      resolveCompactMaxSubrequests(env),
      diagnostics
    );
    return jsonResponse(stats, 200);
  }

  if (path === '/v1/admin/compact') {
    if (method !== 'POST') return methodNotAllowed(['POST']);
    diagnostics.begin('authentication', 'WORKER_OPERATION_FAILED', 'verify_admin');
    const authErr = await enforceAdminAuth(request, env, diagnostics);
    if (authErr) return authErr;
    const store = openStore(env, diagnostics);
    diagnostics.begin('compaction', 'COMPACTION_FAILED');
    const result = await compactDirtyDates(
      store,
      resolveCompactMaxSubrequests(env),
      resolveCompactBatchSize(env),
      diagnostics
    );
    return jsonResponse(result, 200);
  }

  if (path === '/v1/admin/prune') {
    if (method !== 'POST') return methodNotAllowed(['POST']);
    diagnostics.begin('authentication', 'WORKER_OPERATION_FAILED', 'verify_admin');
    const authErr = await enforceAdminAuth(request, env, diagnostics);
    if (authErr) return authErr;
    const store = openStore(env, diagnostics);
    const result = await runRetentionPrune(store, resolveRetentionDays(env), Date.now(), {
      purgeVersions: shouldPurgeVersions(env),
      maxSubrequests: resolveCompactMaxSubrequests(env),
      compactBatchSize: resolveCompactBatchSize(env),
      diagnostics
    });
    return jsonResponse(result, 200);
  }

  return jsonResponse({ error: 'Not Found' }, 404);
}

export default {
  async fetch(request: Request, env: TelemetryWorkerEnv): Promise<Response> {
    const diagnostics = new Diagnostics(env.TELEMETRY_LOG_LEVEL);
    let response: Response;
    try {
      response = await handleRequest(request, env, diagnostics);
    } catch (error) {
      diagnostics.failure(error, 503);
      response = jsonResponse({ error: 'Service temporarily unavailable' }, 503);
    }
    response.headers.set('X-Request-ID', diagnostics.requestId);
    diagnostics.finished(response.status);
    return response;
  },

  async scheduled(
    _controller: unknown,
    env: TelemetryWorkerEnv,
    ctx?: { waitUntil?: (p: Promise<unknown>) => void }
  ): Promise<void> {
    const isCompaction = (_controller as { cron?: string })?.cron === '*/5 * * * *';
    const diagnostics = new Diagnostics(env.TELEMETRY_LOG_LEVEL);
    diagnostics.invocation = isCompaction ? 'scheduled_compaction' : 'scheduled_retention';
    const prunePromise = (async () => {
      try {
        diagnostics.begin('scheduled_execution', 'SCHEDULED_FAILED');
        const store = openStore(env, diagnostics);
        if (isCompaction) {
          diagnostics.begin('compaction', 'COMPACTION_FAILED');
          await compactDirtyDates(store, resolveCompactMaxSubrequests(env), resolveCompactBatchSize(env), diagnostics);
        } else {
          await runRetentionPrune(store, resolveRetentionDays(env), Date.now(), {
            purgeVersions: shouldPurgeVersions(env),
            maxSubrequests: resolveCompactMaxSubrequests(env),
            compactBatchSize: resolveCompactBatchSize(env),
            diagnostics
          });
        }
        diagnostics.finished();
      } catch (error) {
        diagnostics.failure(error);
      }
    })();
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(prunePromise);
    } else {
      await prunePromise;
    }
  }
};
