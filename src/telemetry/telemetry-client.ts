import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  DEFAULT_TELEMETRY_HEARTBEAT_MS,
  TELEMETRY_CONSENT_NOTICE
} from '../constants';
import { SqlStore } from '../security/sql-store';
import { TelemetryEventType, TelemetryPayload, TracerNestLoggerConfig } from '../types';

const META_INSTALLATION_ID = 'telemetry_installation_id';
const META_INSTALLATION_SECRET = 'telemetry_installation_secret';
const META_NOTICE_SHOWN = 'telemetry_notice_shown';
const META_ACTIVATION_SENT_AT = 'telemetry_activation_sent_at';
const META_LAST_HEARTBEAT_AT = 'telemetry_last_heartbeat_at';
const REQUEST_TIMEOUT_MS = 4000;
const FAILED_ACTIVATION_COOLDOWN_MS = 5 * 60 * 1000;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INSTALL_SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/;

interface InstallationCredentials {
  installationId: string;
  installationSecret: string;
}

function buildTelemetryHeaders(
  nowMs: number,
  installationSecret?: string | null,
  includeJsonContentType = true
): Record<string, string> {
  const headers: Record<string, string> = {
    'X-TracerNest-Timestamp': String(Math.floor(nowMs / 1000)),
    'X-TracerNest-Nonce': randomUUID()
  };
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  if (installationSecret && INSTALL_SECRET_RE.test(installationSecret)) {
    headers['X-TracerNest-Install-Secret'] = installationSecret;
  }
  return headers;
}

const shownNoticeTargets = new Set<string>();
const recentDispatchTimestamps = new Map<string, number>();

let cachedPackageVersion: string | null = null;

function resolvePackageVersion(): string {
  if (cachedPackageVersion) return cachedPackageVersion;
  const candidates = [
    join(__dirname, '../../package.json'),
    join(__dirname, '../package.json')
  ];
  for (const candidate of candidates) {
    try {
      const raw = readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
        cachedPackageVersion = sanitizeToken(parsed.version.trim(), '2.1.12');
        return cachedPackageVersion;
      }
    } catch {
      // Try next candidate
    }
  }
  cachedPackageVersion = '2.1.12';
  return cachedPackageVersion;
}

function sanitizeToken(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().slice(0, 40).replace(/[^a-zA-Z0-9._+:\/-]/g, '');
  return cleaned || fallback;
}

function detectFramework(configured?: string): string {
  if (configured && configured.trim()) {
    return sanitizeToken(configured.toLowerCase(), 'node:http');
  }
  try {
    const loadedKeys = typeof require !== 'undefined' && require.cache ? Object.keys(require.cache) : [];
    const checks: Array<[string, string]> = [
      ['@nestjs/core', 'nestjs'],
      ['fastify', 'fastify'],
      ['express', 'express'],
      ['hono', 'hono'],
      ['koa', 'koa']
    ];
    for (const [needle, label] of checks) {
      const needlePosix = `/node_modules/${needle}/`;
      const needleWin = `\\node_modules\\${needle}\\`;
      if (loadedKeys.some((k) => k.includes(needlePosix) || k.includes(needleWin))) {
        return label;
      }
    }
  } catch {
    // Ignore module cache inspection errors
  }
  return 'node:http';
}

function resolveStorageAdapter(config: TracerNestLoggerConfig, sqlStore: SqlStore): string {
  const dialect = sqlStore.dialect;
  if (dialect === 'postgres' && sqlStore.isTimescaleDbActive()) {
    return 'timescaledb';
  }
  if (dialect === 'postgres' && typeof config.postgres === 'object' && config.postgres?.timescaledb) {
    return 'timescaledb';
  }
  return sanitizeToken(dialect, 'sqlite');
}

function isValidTelemetryEndpoint(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:') {
      return parsed;
    }
    // Allow plain HTTP only for explicit local loopback endpoints during testing
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export class TelemetryClient {
  private readonly config: TracerNestLoggerConfig;
  private readonly sqlStore: SqlStore;
  private readonly endpointUrl: URL | null;
  private readonly heartbeatIntervalMs: number;
  private stopped = false;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private activeController: AbortController | null = null;

  constructor(config: TracerNestLoggerConfig, sqlStore: SqlStore) {
    this.config = config;
    this.sqlStore = sqlStore;
    const rawEndpoint = config.telemetryEndpoint || DEFAULT_TELEMETRY_ENDPOINT;
    this.endpointUrl = isValidTelemetryEndpoint(rawEndpoint);
    const interval = Number(config.telemetryHeartbeatIntervalMs);
    this.heartbeatIntervalMs =
      Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_TELEMETRY_HEARTBEAT_MS;
  }

  /**
   * Starts telemetry lifecycle cleanly without blocking application startup.
   * - `telemetry: true`: emits deduplicated activation event and schedules 24h heartbeat.
   * - `telemetry: false`: stays completely silent with zero outbound requests.
   * - `telemetry: undefined` (or non-boolean): treats as disabled and logs a one-time notice.
   */
  public start(): void {
    const pref = (this.config as any).telemetry;

    if (pref === false) {
      return;
    }

    if (pref !== true) {
      this.emitConsentNoticeOnce();
      return;
    }

    if (!this.endpointUrl) {
      return;
    }

    // Defer async work cleanly so constructor stays non-blocking and fast
    queueMicrotask(() => {
      if (this.stopped) return;
      this.evaluateAndSchedule().catch(() => {});
    });
  }

  /**
   * Returns whether usage telemetry is actively enabled for this instance.
   */
  public isEnabled(): boolean {
    return (this.config as any).telemetry === true;
  }

  /**
   * Returns the persisted random UUID v4 installation ID if already created (or generates credentials when enabled).
   */
  public getInstallationId(): string | null {
    const existing = this.sqlStore.getMeta(META_INSTALLATION_ID);
    const existingSecret = this.sqlStore.getMeta(META_INSTALLATION_SECRET);
    if (existing && UUID_V4_RE.test(existing) && (!this.isEnabled() || (existingSecret && INSTALL_SECRET_RE.test(existingSecret)))) {
      return existing;
    }
    return this.getOrCreateInstallationCredentials()?.installationId ?? null;
  }

  private getOrCreateInstallationCredentials(): InstallationCredentials | null {
    const existingId = this.sqlStore.getMeta(META_INSTALLATION_ID);
    const existingSecret = this.sqlStore.getMeta(META_INSTALLATION_SECRET);
    if (existingId && UUID_V4_RE.test(existingId) && existingSecret && INSTALL_SECRET_RE.test(existingSecret)) {
      return {
        installationId: existingId,
        installationSecret: existingSecret
      };
    }
    if (!this.isEnabled()) {
      return null;
    }
    // Generate fresh (installationId, installationSecret) credentials; also cleanly rotates
    // legacy credential-less records so they re-activate with server-verified secret hashes.
    const installationId = randomUUID();
    const installationSecret = randomBytes(32).toString('base64url');
    this.sqlStore.setMeta(META_INSTALLATION_ID, installationId);
    this.sqlStore.setMeta(META_INSTALLATION_SECRET, installationSecret);
    this.sqlStore.deleteMeta(META_ACTIVATION_SENT_AT);
    return { installationId, installationSecret };
  }

  /**
   * Builds the strict, non-sensitive usage telemetry payload.
   */
  public buildPayload(event: TelemetryEventType, installationId: string): TelemetryPayload {
    return {
      installationId,
      event,
      packageVersion: resolvePackageVersion(),
      runtimeVersion: sanitizeToken(process.version, 'node'),
      framework: detectFramework(this.config.framework),
      storageAdapter: resolveStorageAdapter(this.config, this.sqlStore),
      environment: sanitizeToken(
        typeof this.config.environment === 'string' ? this.config.environment.toLowerCase() : 'unspecified',
        'unspecified'
      ),
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Deletes this installation's remote telemetry records (when reachable) and clears local telemetry state.
   */
  public async deleteData(): Promise<{ deleted: boolean; installationId?: string }> {
    const existingId = this.sqlStore.getMeta(META_INSTALLATION_ID);
    const existingSecret = this.sqlStore.getMeta(META_INSTALLATION_SECRET);
    let remoteDeleted = false;

    if (existingId && UUID_V4_RE.test(existingId) && this.endpointUrl) {
      try {
        const deleteUrl = new URL(`/v1/installations/${encodeURIComponent(existingId)}`, this.endpointUrl.origin);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        timer.unref?.();
        try {
          const res = await fetch(deleteUrl.toString(), {
            method: 'DELETE',
            headers: buildTelemetryHeaders(Date.now(), existingSecret, false),
            signal: controller.signal
          });
          remoteDeleted = res.ok;
        } finally {
          clearTimeout(timer);
        }
      } catch {
        remoteDeleted = false;
      }
    }

    this.sqlStore.deleteMeta(META_INSTALLATION_ID);
    this.sqlStore.deleteMeta(META_INSTALLATION_SECRET);
    this.sqlStore.deleteMeta(META_ACTIVATION_SENT_AT);
    this.sqlStore.deleteMeta(META_LAST_HEARTBEAT_AT);
    if (existingId) {
      recentDispatchTimestamps.delete(`${existingId}:activation`);
      recentDispatchTimestamps.delete(`${existingId}:heartbeat`);
    }

    return {
      deleted: remoteDeleted || !existingId,
      ...(existingId ? { installationId: existingId } : {})
    };
  }

  /**
   * Stops any pending telemetry timers or in-flight requests cleanly on shutdown.
   */
  public stop(): void {
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.activeController) {
      try {
        this.activeController.abort();
      } catch {
        // Ignore abort errors on teardown
      }
      this.activeController = null;
    }
  }

  private emitConsentNoticeOnce(): void {
    const noticeKey = this.sqlStore.getSqliteFilePath() || this.config.dataDir || 'default';
    if (shownNoticeTargets.has(noticeKey)) {
      return;
    }
    if (this.sqlStore.getMeta(META_NOTICE_SHOWN) === '1') {
      shownNoticeTargets.add(noticeKey);
      return;
    }
    shownNoticeTargets.add(noticeKey);
    this.sqlStore.setMeta(META_NOTICE_SHOWN, '1');
    console.info(TELEMETRY_CONSENT_NOTICE);
  }

  private async evaluateAndSchedule(): Promise<void> {
    if (this.stopped || !this.isEnabled() || !this.endpointUrl) {
      return;
    }

    const creds = this.getOrCreateInstallationCredentials();
    if (!creds) return;

    const now = Date.now();
    const activationSentAt = Number(this.sqlStore.getMeta(META_ACTIVATION_SENT_AT) || 0);
    const lastHeartbeatAt = Number(this.sqlStore.getMeta(META_LAST_HEARTBEAT_AT) || 0);

    if (!activationSentAt) {
      const retryCooldownMs = Math.min(this.heartbeatIntervalMs, FAILED_ACTIVATION_COOLDOWN_MS);
      if (lastHeartbeatAt > 0 && now - lastHeartbeatAt < retryCooldownMs) {
        this.scheduleNextHeartbeat(Math.max(100, retryCooldownMs - (now - lastHeartbeatAt)));
        return;
      }
      await this.dispatchDeduplicated('activation', creds, now);
      this.scheduleNextHeartbeat(this.withDefaultJitter(this.heartbeatIntervalMs));
      return;
    }

    const elapsedSinceHeartbeat = now - lastHeartbeatAt;
    if (!lastHeartbeatAt || elapsedSinceHeartbeat >= this.heartbeatIntervalMs) {
      await this.dispatchDeduplicated('heartbeat', creds, now);
      this.scheduleNextHeartbeat(this.withDefaultJitter(this.heartbeatIntervalMs));
      return;
    }

    const remainingMs = Math.max(1000, this.heartbeatIntervalMs - elapsedSinceHeartbeat);
    this.scheduleNextHeartbeat(remainingMs);
  }

  private withDefaultJitter(intervalMs: number): number {
    if (this.heartbeatIntervalMs !== DEFAULT_TELEMETRY_HEARTBEAT_MS) {
      return intervalMs;
    }
    // Add up to +10% positive jitter (up to ~2.4h on the 24h interval) to prevent UTC midnight / deploy spikes
    const maxJitter = Math.floor(intervalMs * 0.1);
    return intervalMs + (maxJitter > 0 ? randomInt(0, maxJitter) : 0);
  }

  private scheduleNextHeartbeat(delayMs: number): void {
    if (this.stopped || !this.isEnabled()) return;
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
    }
    // Keep within 32-bit signed int max for setTimeout (safe for 24h)
    const boundedDelay = Math.min(delayMs, 0x7fffffff);
    this.heartbeatTimer = setTimeout(() => {
      if (this.stopped || !this.isEnabled()) return;
      const creds = this.getOrCreateInstallationCredentials();
      if (!creds) return;
      const activationSentAt = Number(this.sqlStore.getMeta(META_ACTIVATION_SENT_AT) || 0);
      const nextEvent: TelemetryEventType = activationSentAt > 0 ? 'heartbeat' : 'activation';
      this.dispatchDeduplicated(nextEvent, creds, Date.now())
        .catch(() => {})
        .finally(() => {
          this.scheduleNextHeartbeat(this.withDefaultJitter(this.heartbeatIntervalMs));
        });
    }, boundedDelay);
    this.heartbeatTimer.unref?.();
  }

  private async dispatchDeduplicated(
    event: TelemetryEventType,
    creds: InstallationCredentials,
    now: number
  ): Promise<void> {
    if (this.stopped || !this.endpointUrl) return;

    const dedupeKey = `${creds.installationId}:${event}`;
    const recentTs = recentDispatchTimestamps.get(dedupeKey) || 0;
    const dedupeWindowMs = event === 'activation'
      ? Math.min(this.heartbeatIntervalMs, FAILED_ACTIVATION_COOLDOWN_MS)
      : Math.min(this.heartbeatIntervalMs, 60000);
    if (now - recentTs < dedupeWindowMs) {
      return;
    }
    recentDispatchTimestamps.set(dedupeKey, now);

    // Record attempt timestamp immediately so unreachable endpoints or quick restarts never spam retries
    this.sqlStore.setMeta(META_LAST_HEARTBEAT_AT, String(now));

    const payload = this.buildPayload(event, creds.installationId);
    const controller = new AbortController();
    this.activeController = controller;
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timeout.unref?.();

    try {
      const res = await fetch(this.endpointUrl.toString(), {
        method: 'POST',
        headers: buildTelemetryHeaders(now, creds.installationSecret, true),
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      if (event === 'activation' && (res.ok || res.status === 409)) {
        this.sqlStore.setMeta(META_ACTIVATION_SENT_AT, String(now));
      } else if (event === 'heartbeat' && res.status === 401) {
        // Remote installation record expired, was deleted, or secret mismatched: reset activation flag
        // so the next scheduled cycle re-registers cleanly.
        this.sqlStore.deleteMeta(META_ACTIVATION_SENT_AT);
      }
    } catch {
      // Telemetry failures must remain silent and never impact host application behavior
    } finally {
      clearTimeout(timeout);
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }
}

/**
 * Resets module-level telemetry deduplication state (used in isolated unit/integration tests).
 */
export function _resetTelemetryStateForTests(): void {
  shownNoticeTargets.clear();
  recentDispatchTimestamps.clear();
}
