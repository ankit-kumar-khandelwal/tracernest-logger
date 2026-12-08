import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TracerNestLogger,
  RingBuffer,
  StreamManager,
  RateLimiter,
  LogSanitizer,
  TTLManager,
  validateAndNormalizeConfig
} from '../index';

function createMockReqRes(options: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: any;
  pauseWriteAfter?: number;
}): {
  req: IncomingMessage;
  res: ServerResponse & EventEmitter;
  getResponse: () => { statusCode: number; headers: Record<string, string>; body: string; chunks: string[]; json: () => any };
} {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = options.method || 'GET';
  req.url = options.url;
  req.headers = { host: 'localhost', ...(options.headers || {}) };

  let statusCode = 200;
  const headers: Record<string, string> = {};
  let body = '';
  const chunks: string[] = [];
  let writeCount = 0;

  const emitter = new EventEmitter();
  const res = Object.assign(emitter, {
    statusCode: 200,
    writableEnded: false,
    destroyed: false,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      this.statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v;
        }
      }
      return this;
    },
    write(chunk: any) {
      const str = chunk ? chunk.toString() : '';
      body += str;
      chunks.push(str);
      writeCount++;
      if (options.pauseWriteAfter !== undefined && writeCount >= options.pauseWriteAfter) {
        return false;
      }
      return true;
    },
    end(chunk?: any) {
      if (chunk) {
        const str = chunk.toString();
        body += str;
        chunks.push(str);
      }
      this.writableEnded = true;
      emitter.emit('finish');
      return this;
    }
  }) as unknown as ServerResponse & EventEmitter;

  if (options.body) {
    const raw = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    req.push(raw);
    (req as any).body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
  }
  req.push(null);

  return {
    req,
    res,
    getResponse: () => ({
      statusCode,
      headers,
      body,
      chunks,
      json: () => JSON.parse(body)
    })
  };
}

test('P0: Centralized log redaction and safe serialization across logger.log(), circular graphs, BigInt, and errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-p0-redact-'));
  const logger = new TracerNestLogger({
    dataDir: dir,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false,
    sensitiveFieldKeys: ['customSecretToken'],
    customRedactionPatterns: [/CUSTOMKEY-[0-9]{4}/g]
  });

  try {
    const circular: any = {
      user: 'alice',
      password: 'SuperSecretPassword!',
      customSecretToken: 'tok_xyz',
      big: 9007199254740993n,
      err: new Error('Failure with Bearer secret_jwt_token_123 and CUSTOMKEY-9876')
    };
    circular.self = circular;
    Object.defineProperty(circular, 'badGetter', {
      enumerable: true,
      get() {
        throw new Error('getter blew up');
      }
    });

    assert.doesNotThrow(() => {
      logger.info('Bearer my-secret-token and CUSTOMKEY-1234', circular);
    });

    const queried = logger.ringBuffer.query({ limit: 10 });
    assert.strictEqual(queried.logs.length, 1);
    const entry = queried.logs[0];

    assert.ok(!entry.message.includes('my-secret-token'), 'Bearer token must be redacted in message');
    assert.ok(!entry.message.includes('CUSTOMKEY-1234'), 'Custom pattern must be redacted in message');
    assert.ok(!entry.raw.includes('my-secret-token'), 'Bearer token must be redacted in raw field');

    const meta = entry.metadata as any;
    assert.strictEqual(meta.password, '[REDACTED]');
    assert.strictEqual(meta.customSecretToken, '[REDACTED]');
    assert.strictEqual(meta.big, '9007199254740993');
    assert.strictEqual(meta.self, '[Circular]');
    assert.strictEqual(meta.badGetter, '[Unreadable Property]');
    assert.ok(!meta.err.message.includes('CUSTOMKEY-9876'));
    assert.ok(!meta.err.message.includes('secret_jwt_token_123'));

    // Also test LogSanitizer.safeJsonStringify against hostile .toJSON()
    const hostile = {
      ok: 'yes',
      toJSON() {
        throw new Error('hostile toJSON');
      }
    };
    const res = LogSanitizer.safeJsonStringify(hostile);
    assert.strictEqual(res.ok, true);
    assert.ok(res.json.includes('"ok":"yes"'));
  } finally {
    logger.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0: SSE backpressure protection queues bounded payloads on false write() and flushes on drain', () => {
  const streamMgr = new StreamManager({
    maxClients: 5,
    maxBufferedBytes: 512,
    maxQueueSize: 4,
    heartbeatIntervalMs: 60000
  });

  try {
    // Pause after welcome write (1st write returns false)
    let allowWrite = false;
    const emitter = new EventEmitter();
    const chunks: string[] = [];
    const mockRes = Object.assign(emitter, {
      writableEnded: false,
      destroyed: false,
      writeHead() {
        return this;
      },
      write(chunk: any) {
        chunks.push(chunk.toString());
        return allowWrite;
      },
      end() {
        this.writableEnded = true;
      }
    }) as unknown as ServerResponse & EventEmitter;

    const accepted = streamMgr.addClient('slow_client', mockRes);
    assert.strictEqual(accepted, true);
    assert.strictEqual(chunks.length, 1, 'Welcome event written once');
    assert.strictEqual(streamMgr.getStats().backpressuredClients, 1, 'Client must enter backpressured state');

    // Flood 10 log entries (> maxQueueSize 4 and > maxBufferedBytes 512) while paused
    for (let i = 0; i < 10; i++) {
      streamMgr.broadcast({
        id: `log_${i}`,
        timestamp: Date.now(),
        level: 'info',
        source: 'api',
        message: `Payload ${i} - ` + 'x'.repeat(80),
        raw: `Payload ${i}`
      });
    }

    // Socket was paused so no additional writes hit mockRes yet!
    assert.strictEqual(chunks.length, 1, 'Queued logs must wait for drain without flooding socket');
    const preDrainStats = streamMgr.getStats();
    assert.ok(preDrainStats.droppedEvents >= 6, `Excess events must be dropped (${preDrainStats.droppedEvents})`);

    // Resume writes & emit drain
    allowWrite = true;
    emitter.emit('drain');

    assert.ok(chunks.length > 1, 'Queued events must flush upon drain');
    assert.ok(chunks.some(c => c.includes('event: backpressure')), 'Must notify client of dropped backpressure events');
    assert.strictEqual(streamMgr.getStats().backpressuredClients, 0, 'Client exits backpressure after draining');
  } finally {
    streamMgr.destroy();
  }
});

test('P0: SSE streaming serialization failures never crash callers or affect app execution', () => {
  const streamMgr = new StreamManager({ heartbeatIntervalMs: 60000 });
  const mock = createMockReqRes({ url: '/stream' });

  try {
    streamMgr.addClient('client_1', mock.res);

    const circularMeta: any = { label: 'safe-label' };
    circularMeta.loop = circularMeta;

    const evilToJson: any = {
      id: 'evil_1',
      timestamp: Date.now(),
      level: 'error',
      source: 'api',
      message: 'Triggered hostile payload',
      raw: 'raw',
      metadata: circularMeta,
      toJSON() {
        throw new Error('Boom during SSE JSON.stringify');
      }
    };

    assert.doesNotThrow(() => {
      streamMgr.broadcast(evilToJson);
    });

    // Even a Proxy that throws on every trap must not crash broadcast()
    const hostileProxy = new Proxy(
      {},
      {
        get() {
          throw new Error('Proxy trap failure');
        },
        ownKeys() {
          throw new Error('Proxy ownKeys failure');
        }
      }
    ) as any;

    assert.doesNotThrow(() => {
      streamMgr.broadcast(hostileProxy);
    });

    const stats = streamMgr.getStats();
    assert.ok(stats.serializationFailures >= 1, 'Serialization fallbacks/failures must be counted');
    const body = mock.getResponse().body;
    assert.ok(body.includes('Triggered hostile payload'), 'Fallback serialized entry should still stream cleanly');
  } finally {
    streamMgr.destroy();
  }
});

test('P1: RingBuffer enforces byte-based memory limits (maxMemoryBytes & maxEntryBytes)', () => {
  const rb = new RingBuffer(1000, undefined, false, {
    maxMemoryBytes: 1600,
    maxEntryBytes: 700
  });

  for (let i = 0; i < 15; i++) {
    rb.push({
      id: `byte_${i}`,
      timestamp: 1000 + i,
      level: 'info',
      source: 'api',
      message: `Entry_${i}_` + 'A'.repeat(220),
      raw: `Entry_${i}`
    }, false);
  }

  assert.ok(
    rb.getMemoryUsageBytes() <= 1600,
    `Buffer bytes (${rb.getMemoryUsageBytes()}) must stay <= maxMemoryBytes (1600)`
  );
  const stats = rb.getStats();
  assert.strictEqual(stats.maxMemoryBytes, 1600);
  assert.strictEqual(stats.bufferBytes, rb.getMemoryUsageBytes());
  assert.ok((stats.droppedByMemoryLimit ?? 0) > 0, 'Old entries must be evicted to satisfy byte limit');

  // Verify newest entries are preserved while oldest were evicted
  const currentIds = rb.toArray().map(e => e.id);
  assert.ok(currentIds.includes('byte_14'), 'Newest entry must remain in buffer');
  assert.ok(!currentIds.includes('byte_0'), 'Oldest entry must be evicted under memory pressure');

  // Verify oversized single entry gets compacted to fit maxEntryBytes
  rb.push({
    id: 'huge_entry',
    timestamp: 2000,
    level: 'warn',
    source: 'api',
    message: 'HUGE_' + 'B'.repeat(2000),
    raw: 'HUGE',
    metadata: { giant: 'Z'.repeat(2000) }
  }, false);

  assert.ok(rb.getMemoryUsageBytes() <= 1600, 'Byte budget must still hold after oversized entry');
  const huge = rb.toArray().find(e => e.id === 'huge_entry');
  assert.ok(huge, 'Oversized entry should be compacted to fit rather than silently exceeding memory limit');
  assert.ok(huge.message.length < 1000, 'Compacted message should fit within maxEntryBytes');
});

test('P1: Verified maxPersistedLogs enforcement on writes and TTL sweep', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-p1-persisted-'));
  const logger = new TracerNestLogger({
    dataDir: dir,
    persistLogs: true,
    bufferSize: 100,
    maxPersistedLogs: 5,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false
  });

  try {
    const baseTime = 1700000000000;
    for (let i = 0; i < 12; i++) {
      logger.ringBuffer.push({
        id: `persist_${i}`,
        timestamp: baseTime + i * 1000,
        level: 'error',
        source: 'api',
        message: `Persisted message ${i}`,
        raw: `Persisted message ${i}`
      });
    }

    assert.ok(
      logger.sqlStore.getLogsCount() <= 5,
      `Persisted SQL rows (${logger.sqlStore.getLogsCount()}) must be capped at maxPersistedLogs (5)`
    );

    const remaining = logger.sqlStore.queryLogs({ limit: 20, order: 'asc' });
    assert.strictEqual(remaining.logs.length, 5);
    assert.strictEqual(remaining.logs[0].id, 'persist_7', 'Oldest rows must be evicted first');
    assert.strictEqual(remaining.logs[4].id, 'persist_11', 'Newest rows must be preserved');

    // Also test direct TTLManager.sweep() cleanup of excess DB rows inserted directly into SqlStore
    for (let i = 12; i < 18; i++) {
      logger.sqlStore.setMaxPersistedLogs(undefined);
      logger.sqlStore.saveLog({
        id: `direct_${i}`,
        timestamp: baseTime + i * 1000,
        level: 'error',
        source: 'api',
        message: `Direct row ${i}`,
        raw: `Direct row ${i}`
      });
    }
    assert.strictEqual(logger.sqlStore.getLogsCount(), 11);

    const ttl = new TTLManager({
      sqlStore: logger.sqlStore,
      ringBuffer: logger.ringBuffer,
      maxPersistedLogs: 5
    });
    const purged = ttl.sweep();
    ttl.destroy();
    assert.ok(purged >= 6, 'TTLManager sweep must prune excess persisted rows');
    assert.strictEqual(logger.sqlStore.getLogsCount(), 5);
  } finally {
    logger.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1: Explicit degraded-storage reporting in SqlStore, RingBuffer stats, and /api/health', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-p1-degraded-'));
  const logger = new TracerNestLogger({
    dataDir: dir,
    path: '/tracernest',
    persistLogs: true,
    healthCheck: 'detailed',
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false
  });

  try {
    // Initially healthy
    assert.strictEqual(logger.sqlStore.getStorageHealth(true).degraded, false);
    assert.strictEqual(logger.httpHandler.getHealthInfo(true).status, 'healthy');

    // Inject storage failure on the SQLite table by closing or dropping logs table
    const origPrepare = (logger.sqlStore as any).db.prepare.bind((logger.sqlStore as any).db);
    (logger.sqlStore as any).db.prepare = (sql: string) => {
      if (sql.includes('INSERT') || sql.includes('_logs')) {
        throw new Error('SQLITE_FULL: database or disk is full');
      }
      return origPrepare(sql);
    };
    (logger.sqlStore as any).stmtInsertLog = undefined;

    // Application logging must NOT throw even when storage fails
    assert.doesNotThrow(() => {
      logger.error('Critical event while storage is failing');
    });

    const stats = logger.ringBuffer.getStats();
    assert.strictEqual(stats.storage?.degraded, true, 'RingBuffer stats must report degraded storage');
    assert.strictEqual(stats.storage?.status, 'degraded');
    assert.ok((stats.storage?.errorCount ?? 0) >= 1);
    assert.ok(stats.storage?.lastError?.includes('SQLITE_FULL'));

    const healthReq = createMockReqRes({ url: '/tracernest/api/health' });
    await logger.handleRequest(healthReq.req, healthReq.res);
    const healthJson = healthReq.getResponse().json();
    assert.strictEqual(healthJson.status, 'degraded', '/api/health must surface degraded status');
    assert.strictEqual(healthJson.database.degraded, true);
    assert.strictEqual(healthJson.storage.degraded, true);
    assert.ok(healthJson.database.errorCount >= 1);
  } finally {
    logger.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1: Enforce SSE connection limits (HTTP 503 when maxClients exceeded)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-p1-sse-limit-'));
  const logger = new TracerNestLogger({
    dataDir: dir,
    path: '/tracernest',
    sse: { maxClients: 2, heartbeatIntervalMs: 60000 },
    initialAdmin: { username: 'admin', password: 'StrongPassword123!' },
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false
  });

  try {
    const login = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: { username: 'admin', password: 'StrongPassword123!' }
    });
    await logger.handleRequest(login.req, login.res);
    const token = login.getResponse().json().token;

    const s1 = createMockReqRes({
      url: '/tracernest/api/logs/stream',
      headers: { authorization: `Bearer ${token}` }
    });
    const s2 = createMockReqRes({
      url: '/tracernest/api/logs/stream',
      headers: { authorization: `Bearer ${token}` }
    });
    const s3 = createMockReqRes({
      url: '/tracernest/api/logs/stream',
      headers: { authorization: `Bearer ${token}` }
    });

    await logger.handleRequest(s1.req, s1.res);
    await logger.handleRequest(s2.req, s2.res);
    await logger.handleRequest(s3.req, s3.res);

    assert.strictEqual(s1.getResponse().statusCode, 200);
    assert.strictEqual(s2.getResponse().statusCode, 200);
    assert.strictEqual(s3.getResponse().statusCode, 503, '3rd SSE connection exceeding maxClients (2) must be rejected with 503');
    assert.strictEqual(s3.getResponse().json().maxClients, 2);
    assert.strictEqual(logger.streamManager.getActiveCount(), 2);
    assert.strictEqual(logger.streamManager.getStats().rejectedConnections, 1);

    // Disconnecting client 1 frees slot for a new connection
    s1.res.emit('close');
    assert.strictEqual(logger.streamManager.getActiveCount(), 1);

    const s4 = createMockReqRes({
      url: '/tracernest/api/logs/stream',
      headers: { authorization: `Bearer ${token}` }
    });
    await logger.handleRequest(s4.req, s4.res);
    assert.strictEqual(s4.getResponse().statusCode, 200);
    assert.strictEqual(logger.streamManager.getActiveCount(), 2);
  } finally {
    logger.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: Strict resource-related configuration validation rejects invalid inputs', () => {
  const invalidConfigs: Array<{ label: string; cfg: any }> = [
    { label: 'bufferSize = 0', cfg: { bufferSize: 0 } },
    { label: 'bufferSize = NaN', cfg: { bufferSize: Number.NaN } },
    { label: 'bufferSize = 10.5', cfg: { bufferSize: 10.5 } },
    { label: 'maxMemoryBytes = -100', cfg: { maxMemoryBytes: -100 } },
    { label: 'maxEntryBytes > maxMemoryBytes', cfg: { maxMemoryBytes: 1000, maxEntryBytes: 2000 } },
    { label: 'maxPersistedLogs = 0', cfg: { maxPersistedLogs: 0 } },
    { label: 'maxHttpBodyBytes = -1', cfg: { maxHttpBodyBytes: -1 } },
    { label: 'sse.maxClients = 0', cfg: { sse: { maxClients: 0 } } },
    { label: 'sse.maxBufferedBytes = -10', cfg: { sse: { maxBufferedBytes: -10 } } },
    { label: 'rateLimit.windowMs = 0', cfg: { rateLimit: { windowMs: 0 } } },
    { label: 'rateLimit.overflowPolicy invalid', cfg: { rateLimit: { overflowPolicy: 'drop-all' } } },
    { label: 'ttl.defaultTtlSeconds = -5', cfg: { ttl: { defaultTtlSeconds: -5 } } },
    { label: 'ttl.sweepIntervalMs = 10', cfg: { ttl: { sweepIntervalMs: 10 } } },
    { label: 'archive.batchSize = 0', cfg: { archive: { batchSize: 0 } } },
    { label: 'runtimeMonitor.heapWarningPercent = 120', cfg: { runtimeMonitor: { heapWarningPercent: 120 } } },
    { label: 'postgres.min > postgres.max', cfg: { postgres: { max: 2, min: 5 } } },
    { label: 'mysql.port = 70000', cfg: { mysql: { port: 70000 } } }
  ];

  for (const item of invalidConfigs) {
    assert.throws(
      () => validateAndNormalizeConfig(item.cfg),
      /Invalid configuration/,
      `Expected config validator to reject ${item.label}`
    );
  }

  // Valid edge cases: ttl.defaultTtlSeconds = 0 is explicitly valid (disables fallback expiration)
  const normalized = validateAndNormalizeConfig({
    bufferSize: 250,
    maxMemoryBytes: 512000,
    sse: { maxClients: 10 },
    ttl: { defaultTtlSeconds: 0 }
  });
  assert.strictEqual(normalized.bufferSize, 250);
  assert.strictEqual(normalized.maxMemoryBytes, 512000);
  assert.strictEqual(normalized.sse.maxClients, 10);
});

test('P2: RateLimiter overflow protects blocked keys and supports fail-closed reject-new policy', () => {
  // 1. Default evict-lru must prioritize non-blocked keys so synthetic floods cannot unlock blocked keys
  const evictLimiter = new RateLimiter({
    windowMs: 60000,
    maxAttempts: 2,
    maxEntries: 5,
    overflowPolicy: 'evict-lru'
  });

  try {
    assert.strictEqual(evictLimiter.consume('attacker-ip').allowed, true);
    assert.strictEqual(evictLimiter.consume('attacker-ip').allowed, true);
    assert.strictEqual(evictLimiter.consume('attacker-ip').allowed, false, 'Attacker IP must now be blocked');

    for (let i = 0; i < 20; i++) {
      evictLimiter.consume(`synthetic-flood-${i}`);
    }

    assert.ok(evictLimiter.size <= 5, 'Map size must stay bounded');
    const recheck = evictLimiter.consume('attacker-ip');
    assert.strictEqual(recheck.allowed, false, 'Blocked key must survive non-blocked synthetic key flood');
    assert.ok(evictLimiter.getStats().overflowEvictions > 0);
  } finally {
    evictLimiter.destroy();
  }

  // 2. Strict fail-closed reject-new policy rejects unknown keys once full
  const strictLimiter = new RateLimiter({
    windowMs: 60000,
    maxAttempts: 3,
    maxEntries: 2,
    overflowPolicy: 'reject-new'
  });

  try {
    assert.strictEqual(strictLimiter.consume('user-1').allowed, true);
    assert.strictEqual(strictLimiter.consume('user-2').allowed, true);
    const overflowRes = strictLimiter.consume('new-attacker');
    assert.strictEqual(overflowRes.allowed, false);
    assert.strictEqual(overflowRes.overflowed, true);
    assert.strictEqual(strictLimiter.getStats().overflowRejections, 1);
    // Existing entries remain intact
    assert.strictEqual(strictLimiter.consume('user-1').allowed, true);
  } finally {
    strictLimiter.destroy();
  }
});

test('P2 & P3: Idempotent lifecycle shutdown and fresh TypeScript compilation on npm test', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-p2-lifecycle-'));
  const logger = new TracerNestLogger({
    dataDir: dir,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false
  });

  logger.info('before stop');
  assert.doesNotThrow(() => {
    logger.stop();
    logger.stop();
  });
  rmSync(dir, { recursive: true, force: true });

  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  assert.ok(
    pkg.scripts.test.includes('npm run build'),
    `Expected npm test script to compile fresh source before running tests (got: ${pkg.scripts.test})`
  );

  // Verify retention documentation no longer references invalid array-style ttl or statusCode field
  const cfgDocPath = join(process.cwd(), 'docs', 'configuration.md');
  assert.ok(existsSync(cfgDocPath));
  const cfgDoc = readFileSync(cfgDocPath, 'utf8');
  assert.ok(!cfgDoc.includes('statusCode: 200'), 'Outdated TTL statusCode example must be removed from docs/configuration.md');
});
