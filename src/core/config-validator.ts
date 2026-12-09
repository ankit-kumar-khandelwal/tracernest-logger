import type { TracerNestLoggerConfig } from '../types';
import {
  DEFAULT_APP_TITLE,
  DEFAULT_BASE_PATH,
  DEFAULT_TRACERNEST_LOGO
} from '../constants';

function assertFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`[TracerNest-Logger] Invalid configuration: '${field}' must be a finite number`);
  }
  return value;
}

function assertPositiveInt(value: unknown, field: string, min = 1): number {
  const num = assertFiniteNumber(value, field);
  if (!Number.isInteger(num) || num < min) {
    throw new Error(`[TracerNest-Logger] Invalid configuration: '${field}' must be an integer >= ${min}`);
  }
  return num;
}

function assertPositiveNumber(value: unknown, field: string): number {
  const num = assertFiniteNumber(value, field);
  if (num <= 0) {
    throw new Error(`[TracerNest-Logger] Invalid configuration: '${field}' must be > 0`);
  }
  return num;
}

function assertNonNegativeNumber(value: unknown, field: string): number {
  const num = assertFiniteNumber(value, field);
  if (num < 0) {
    throw new Error(`[TracerNest-Logger] Invalid configuration: '${field}' must be >= 0`);
  }
  return num;
}

function assertPort(value: unknown, field: string): void {
  const port = assertPositiveInt(value, field, 1);
  if (port > 65535) {
    throw new Error(`[TracerNest-Logger] Invalid configuration: '${field}' must be between 1 and 65535`);
  }
}

export interface NormalizedSseConfig {
  maxClients: number;
  maxBufferedBytes: number;
  maxQueueSize: number;
  heartbeatIntervalMs: number;
}

export interface NormalizedTracerNestConfig extends TracerNestLoggerConfig {
  path: string;
  bufferSize: number;
  maxMemoryBytes: number;
  maxPersistedLogs: number;
  maxHttpBodyBytes: number;
  sessionDurationSeconds: number;
  sessionIdleTimeoutSeconds: number;
  sse: NormalizedSseConfig;
}

/**
 * Strictly validates all resource-related configuration options and resolves
 * alias properties so subsystem constructors operate on guaranteed valid limits.
 */
export function validateAndNormalizeConfig(
  config: TracerNestLoggerConfig = {}
): NormalizedTracerNestConfig {
  if (config !== null && typeof config !== 'object') {
    throw new Error('[TracerNest-Logger] Invalid configuration: options must be an object');
  }

  const bufferSize = config.bufferSize !== undefined
    ? assertPositiveInt(config.bufferSize, 'bufferSize', 1)
    : 5000;

  const rawMaxMemoryBytes = config.maxMemoryBytes ?? config.maxBufferBytes;
  const maxMemoryBytes = rawMaxMemoryBytes !== undefined
    ? assertPositiveInt(rawMaxMemoryBytes, config.maxMemoryBytes !== undefined ? 'maxMemoryBytes' : 'maxBufferBytes', 1)
    : 64 * 1024 * 1024;

  let maxEntryBytes = config.maxEntryBytes;
  if (maxEntryBytes !== undefined) {
    maxEntryBytes = assertPositiveInt(maxEntryBytes, 'maxEntryBytes', 1);
    if (maxEntryBytes > maxMemoryBytes) {
      throw new Error(
        `[TracerNest-Logger] Invalid configuration: 'maxEntryBytes' (${maxEntryBytes}) cannot exceed 'maxMemoryBytes' (${maxMemoryBytes})`
      );
    }
  }

  const maxPersistedLogs = config.maxPersistedLogs !== undefined
    ? assertPositiveInt(config.maxPersistedLogs, 'maxPersistedLogs', 1)
    : 50000;

  const maxHttpBodyBytes = config.maxHttpBodyBytes !== undefined
    ? assertPositiveInt(config.maxHttpBodyBytes, 'maxHttpBodyBytes', 1)
    : 512 * 1024;

  const sessionDurationSeconds = config.sessionDurationSeconds !== undefined
    ? assertPositiveNumber(config.sessionDurationSeconds, 'sessionDurationSeconds')
    : 86400;
  if (sessionDurationSeconds < 1) {
    throw new Error("[TracerNest-Logger] Invalid configuration: 'sessionDurationSeconds' must be >= 1");
  }

  const sessionIdleTimeoutSeconds = config.sessionIdleTimeoutSeconds !== undefined
    ? assertPositiveNumber(config.sessionIdleTimeoutSeconds, 'sessionIdleTimeoutSeconds')
    : 1800;
  if (sessionIdleTimeoutSeconds < 1) {
    throw new Error("[TracerNest-Logger] Invalid configuration: 'sessionIdleTimeoutSeconds' must be >= 1");
  }

  const rawMaxSseClients = config.sse?.maxClients ?? config.maxSseClients;
  const sseMaxClients = rawMaxSseClients !== undefined
    ? assertPositiveInt(
        rawMaxSseClients,
        config.sse?.maxClients !== undefined ? 'sse.maxClients' : 'maxSseClients',
        1
      )
    : 100;

  const rawSseMaxBufferedBytes = config.sse?.maxBufferedBytes ?? config.sseMaxBufferedBytes;
  const sseMaxBufferedBytes = rawSseMaxBufferedBytes !== undefined
    ? assertPositiveInt(
        rawSseMaxBufferedBytes,
        config.sse?.maxBufferedBytes !== undefined ? 'sse.maxBufferedBytes' : 'sseMaxBufferedBytes',
        1
      )
    : 1024 * 1024;

  const sseMaxQueueSize = config.sse?.maxQueueSize !== undefined
    ? assertPositiveInt(config.sse.maxQueueSize, 'sse.maxQueueSize', 1)
    : 256;

  const sseHeartbeatIntervalMs = config.sse?.heartbeatIntervalMs !== undefined
    ? assertPositiveInt(config.sse.heartbeatIntervalMs, 'sse.heartbeatIntervalMs', 100)
    : 15000;

  if (config.rateLimit) {
    if (config.rateLimit.windowMs !== undefined) {
      assertPositiveInt(config.rateLimit.windowMs, 'rateLimit.windowMs', 1);
    }
    if (config.rateLimit.maxAttempts !== undefined) {
      assertPositiveInt(config.rateLimit.maxAttempts, 'rateLimit.maxAttempts', 1);
    }
    if (config.rateLimit.maxEntries !== undefined) {
      assertPositiveInt(config.rateLimit.maxEntries, 'rateLimit.maxEntries', 1);
    }
    if (
      config.rateLimit.overflowPolicy !== undefined &&
      config.rateLimit.overflowPolicy !== 'evict-lru' &&
      config.rateLimit.overflowPolicy !== 'reject-new'
    ) {
      throw new Error(
        "[TracerNest-Logger] Invalid configuration: 'rateLimit.overflowPolicy' must be 'evict-lru' or 'reject-new'"
      );
    }
  }

  if (config.ttl) {
    if (config.ttl.defaultTtlSeconds !== undefined) {
      assertNonNegativeNumber(config.ttl.defaultTtlSeconds, 'ttl.defaultTtlSeconds');
    }
    if (config.ttl.sweepIntervalMs !== undefined) {
      assertPositiveInt(config.ttl.sweepIntervalMs, 'ttl.sweepIntervalMs', 100);
    }
    if (Array.isArray(config.ttl.rules)) {
      for (let i = 0; i < config.ttl.rules.length; i++) {
        assertPositiveNumber(config.ttl.rules[i]?.ttlSeconds, `ttl.rules[${i}].ttlSeconds`);
      }
    }
  }

  if (config.archive) {
    if (config.archive.batchSize !== undefined) {
      assertPositiveInt(config.archive.batchSize, 'archive.batchSize', 1);
    }
    if (config.archive.maxAgeSeconds !== undefined) {
      assertPositiveNumber(config.archive.maxAgeSeconds, 'archive.maxAgeSeconds');
    }
    if (typeof config.archive.interval === 'number') {
      assertPositiveInt(config.archive.interval, 'archive.interval', 100);
    } else if (
      config.archive.interval !== undefined &&
      config.archive.interval !== 'hourly' &&
      config.archive.interval !== 'daily' &&
      config.archive.interval !== 'weekly'
    ) {
      throw new Error(
        "[TracerNest-Logger] Invalid configuration: 'archive.interval' must be 'hourly', 'daily', 'weekly', or a positive integer (>= 100 ms)"
      );
    }
  }

  if (config.runtimeMonitor && typeof config.runtimeMonitor === 'object') {
    if (config.runtimeMonitor.samplingIntervalMs !== undefined) {
      const interval = assertFiniteNumber(config.runtimeMonitor.samplingIntervalMs, 'runtimeMonitor.samplingIntervalMs');
      if (interval < 50) {
        throw new Error("[TracerNest-Logger] Invalid configuration: 'runtimeMonitor.samplingIntervalMs' must be >= 50");
      }
    }
    if (config.runtimeMonitor.historySize !== undefined) {
      assertPositiveInt(config.runtimeMonitor.historySize, 'runtimeMonitor.historySize', 1);
    }
    if (config.runtimeMonitor.lagSpikeThresholdMs !== undefined) {
      assertPositiveNumber(config.runtimeMonitor.lagSpikeThresholdMs, 'runtimeMonitor.lagSpikeThresholdMs');
    }
    if (config.runtimeMonitor.heapWarningPercent !== undefined) {
      const pct = assertFiniteNumber(config.runtimeMonitor.heapWarningPercent, 'runtimeMonitor.heapWarningPercent');
      if (pct <= 0 || pct > 100) {
        throw new Error("[TracerNest-Logger] Invalid configuration: 'runtimeMonitor.heapWarningPercent' must be in (0, 100]");
      }
    }
  }

  if (config.gracefulShutdown && typeof config.gracefulShutdown === 'object') {
    if (config.gracefulShutdown.timeoutMs !== undefined) {
      assertNonNegativeNumber(config.gracefulShutdown.timeoutMs, 'gracefulShutdown.timeoutMs');
    }
  }

  if (config.mysql && typeof config.mysql === 'object') {
    if (config.mysql.port !== undefined) {
      assertPort(config.mysql.port, 'mysql.port');
    }
  }

  const rawPg = config.postgres ?? config.postgresql;
  if (rawPg && typeof rawPg === 'object') {
    if (rawPg.port !== undefined) {
      assertPort(rawPg.port, 'postgres.port');
    }
    const maxConn = rawPg.max !== undefined
      ? assertPositiveInt(rawPg.max, 'postgres.max', 1)
      : rawPg.poolSize !== undefined
        ? assertPositiveInt(rawPg.poolSize, 'postgres.poolSize', 1)
        : undefined;
    if (rawPg.poolSize !== undefined && rawPg.max !== undefined) {
      assertPositiveInt(rawPg.poolSize, 'postgres.poolSize', 1);
    }
    if (rawPg.min !== undefined) {
      const minConn = assertPositiveInt(rawPg.min, 'postgres.min', 0);
      if (maxConn !== undefined && minConn > maxConn) {
        throw new Error(
          `[TracerNest-Logger] Invalid configuration: 'postgres.min' (${minConn}) cannot exceed 'postgres.max' (${maxConn})`
        );
      }
    }
    if (rawPg.idleTimeoutMillis !== undefined) {
      assertNonNegativeNumber(rawPg.idleTimeoutMillis, 'postgres.idleTimeoutMillis');
    }
    if (rawPg.connectionTimeoutMillis !== undefined) {
      assertPositiveNumber(rawPg.connectionTimeoutMillis, 'postgres.connectionTimeoutMillis');
    }
  }

  if (config.telemetryHeartbeatIntervalMs !== undefined) {
    assertPositiveNumber(config.telemetryHeartbeatIntervalMs, 'telemetryHeartbeatIntervalMs');
  }

  const resolvedDataDir = config.dataDir || config.storageDir || config.folder || config.initFolder;
  const resolvedPath = config.path || config.basePath || DEFAULT_BASE_PATH;
  const resolvedExcludeRoutes = config.excludeRoutes || config.excludePaths || config.ignoreRoutes;
  const resolvedSecret = config.secret || config.masterKey;

  return {
    ...config,
    path: resolvedPath,
    title: config.title || DEFAULT_APP_TITLE,
    logo: config.logo || DEFAULT_TRACERNEST_LOGO,
    tablePrefix: config.tablePrefix || 'tracernest_',
    ...(resolvedDataDir ? { dataDir: resolvedDataDir } : {}),
    ...(resolvedExcludeRoutes ? { excludeRoutes: resolvedExcludeRoutes } : {}),
    ...(resolvedSecret ? { secret: resolvedSecret, masterKey: resolvedSecret } : {}),
    ...(rawPg ? { postgres: rawPg } : {}),
    bufferSize,
    maxMemoryBytes,
    ...(maxEntryBytes !== undefined ? { maxEntryBytes } : {}),
    maxPersistedLogs,
    maxHttpBodyBytes,
    sessionDurationSeconds,
    sessionIdleTimeoutSeconds,
    sse: {
      maxClients: sseMaxClients,
      maxBufferedBytes: sseMaxBufferedBytes,
      maxQueueSize: sseMaxQueueSize,
      heartbeatIntervalMs: sseHeartbeatIntervalMs
    }
  };
}
