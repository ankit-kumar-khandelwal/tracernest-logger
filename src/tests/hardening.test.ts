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
  validateAndNormalizeConfig,
  getDashboardHtml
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

test('Session Security: explicit logout revokes server-side session and dashboard migrates from sessionStorage to HttpOnly cookies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-session-logout-'));
  const logger = new TracerNestLogger({
    dataDir: dir,
    path: '/tracernest',
    telemetry: false,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false,
    initialAdmin: { username: 'admin', password: 'StrongPassword123!' }
  });

  try {
    // 1. Verify dashboard HTML stores zero auth tokens in sessionStorage and relies on HttpOnly cookies
    const dashboardHtml = getDashboardHtml('/tracernest');
    assert.strictEqual(dashboardHtml.includes("sessionStorage.setItem('logvault_token'"), false, 'Dashboard must not write tokens into sessionStorage');
    assert.strictEqual(dashboardHtml.includes("sessionStorage.getItem('logvault_token'"), false, 'Dashboard must not read tokens from sessionStorage');
    assert.strictEqual(dashboardHtml.includes("'Authorization': 'Bearer ' + token"), false, 'Dashboard must not send Bearer header from JS storage');
    assert.ok(dashboardHtml.includes("credentials: 'same-origin'"), 'Dashboard fetch calls must send same-origin HttpOnly cookies');
    assert.ok(dashboardHtml.includes("new EventSource(streamUrl, { withCredentials: true })"), 'Dashboard EventSource must pass credentials');

    // 2. Authenticate and capture HttpOnly Set-Cookie header
    const loginReq = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/login',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
      body: { username: 'admin', password: 'StrongPassword123!' }
    });
    await logger.handleRequest(loginReq.req, loginReq.res);
    const loginRes = loginReq.getResponse();
    assert.strictEqual(loginRes.statusCode, 200);
    const setCookieHeader = loginRes.headers['set-cookie'] || '';
    assert.ok(setCookieHeader.includes('HttpOnly'), 'Session cookie must set HttpOnly flag');
    assert.ok(setCookieHeader.includes('SameSite=Lax'), 'Session cookie must set SameSite=Lax');
    assert.ok(setCookieHeader.includes('Secure'), 'HTTPS login must set Secure cookie attribute');

    const cookieMatch = setCookieHeader.match(/tracernest_token=([^;]+)/);
    assert.ok(cookieMatch, 'tracernest_token cookie must be issued');
    const cookiePair = `tracernest_token=${cookieMatch[1]}`;
    const rawToken = loginRes.json().token;

    // 3. Authenticated request via HttpOnly cookie succeeds without Authorization header
    const okCookieReq = createMockReqRes({
      method: 'GET',
      url: '/tracernest/api/auth/me',
      headers: { cookie: cookiePair }
    });
    await logger.handleRequest(okCookieReq.req, okCookieReq.res);
    assert.strictEqual(okCookieReq.getResponse().statusCode, 200);

    // 4. Explicit logout revokes server-side session immediately and clears cookie
    const logoutReq = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/logout',
      headers: { cookie: cookiePair }
    });
    await logger.handleRequest(logoutReq.req, logoutReq.res);
    const logoutRes = logoutReq.getResponse();
    assert.strictEqual(logoutRes.statusCode, 200);
    assert.ok((logoutRes.headers['set-cookie'] || '').includes('Max-Age=0'), 'Logout must expire tracernest_token cookie');
    assert.ok((logoutRes.headers['set-cookie'] || '').includes('HttpOnly'), 'Logout cleared cookie must preserve HttpOnly flag');

    // 5. Replaying revoked cookie OR Bearer token returns 401 Unauthorized
    const replayCookieReq = createMockReqRes({
      method: 'GET',
      url: '/tracernest/api/logs',
      headers: { cookie: cookiePair }
    });
    await logger.handleRequest(replayCookieReq.req, replayCookieReq.res);
    assert.strictEqual(replayCookieReq.getResponse().statusCode, 401, 'Logged-out session cookie must be rejected with 401');

    const replayBearerReq = createMockReqRes({
      method: 'GET',
      url: '/tracernest/api/logs',
      headers: { authorization: `Bearer ${rawToken}` }
    });
    await logger.handleRequest(replayBearerReq.req, replayBearerReq.res);
    assert.strictEqual(replayBearerReq.getResponse().statusCode, 401, 'Logged-out bearer token must be rejected with 401');
  } finally {
    logger.stop();
    logger.sqlStore.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { }
  }
});

test('UI Responsive Layout: Full Inspect Log modal tabs never collapse or overlap on limited-height viewports', () => {
  const html = getDashboardHtml('/tracernest');
  assert.ok(html.includes('.log-modal-body > *'), 'Modal body children must explicitly prevent flex shrinking');
  assert.ok(html.includes('min-height: 0;'), 'Modal body flex container must enforce min-height: 0 for clean vertical scrolling');
  assert.ok(html.includes('@media (max-height: 760px)'), 'Dashboard CSS must include responsive short-viewport height rules (760px)');
  assert.ok(html.includes('@media (max-height: 580px)'), 'Dashboard CSS must include compact short-viewport height rules (580px)');
  const tabNavMatch = html.match(/\.modal-tab-nav\s*\{[\s\S]*?\}/);
  assert.ok(tabNavMatch && tabNavMatch[0].includes('flex-shrink: 0') && tabNavMatch[0].includes('flex-wrap: wrap'), 'Tab nav must enforce flex-shrink: 0 and flex-wrap: wrap');
});

test('Session Security: idle timeout and absolute timeout return 401 Unauthorized', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-session-timeouts-'));
  const origNow = Date.now;
  let fakeNow = 1_800_000_000_000;
  Date.now = () => fakeNow;

  const logger = new TracerNestLogger({
    dataDir: dir,
    path: '/tracernest',
    telemetry: false,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false,
    sessionIdleTimeoutSeconds: 5,
    sessionDurationSeconds: 12,
    initialAdmin: { username: 'admin', password: 'StrongPassword123!' }
  });

  try {
    // 1. Login at t=0s (idle=5s, absolute=12s)
    const login1 = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: { username: 'admin', password: 'StrongPassword123!' }
    });
    await logger.handleRequest(login1.req, login1.res);
    const token1 = login1.getResponse().json().token;

    // Active requests at +3s and +6s extend idle window (would exceed 5s from t=0 without sliding refresh)
    fakeNow += 3000;
    const active1 = createMockReqRes({
      url: '/tracernest/api/logs',
      headers: { authorization: `Bearer ${token1}` }
    });
    await logger.handleRequest(active1.req, active1.res);
    assert.strictEqual(active1.getResponse().statusCode, 200, 'Request within idle window must succeed and slide activity');

    fakeNow += 3000;
    const active2 = createMockReqRes({
      url: '/tracernest/api/logs',
      headers: { authorization: `Bearer ${token1}` }
    });
    await logger.handleRequest(active2.req, active2.res);
    assert.strictEqual(active2.getResponse().statusCode, 200, 'Second active request within idle window must succeed');

    // Now stay idle for 5.1s (exceeding 5s idle timeout even though absolute 12s hasn't elapsed)
    fakeNow += 5100;
    const idleExpired = createMockReqRes({
      url: '/tracernest/api/logs',
      headers: { authorization: `Bearer ${token1}` }
    });
    await logger.handleRequest(idleExpired.req, idleExpired.res);
    assert.strictEqual(idleExpired.getResponse().statusCode, 401, 'Session exceeding idle timeout must return 401 Unauthorized');

    // 2. Verify absolute timeout cannot be bypassed even with continuous activity every 3s
    const login2 = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: { username: 'admin', password: 'StrongPassword123!' }
    });
    await logger.handleRequest(login2.req, login2.res);
    const token2 = login2.getResponse().json().token;

    for (let step = 0; step < 3; step++) {
      fakeNow += 3000;
      const keepAlive = createMockReqRes({
        url: '/tracernest/api/logs',
        headers: { authorization: `Bearer ${token2}` }
      });
      await logger.handleRequest(keepAlive.req, keepAlive.res);
      assert.strictEqual(keepAlive.getResponse().statusCode, 200);
    }

    // Advance past 12s total lifetime (3 * 3s + 3.1s = 12.1s) while still within 5s idle window
    fakeNow += 3100;
    const absExpired = createMockReqRes({
      url: '/tracernest/api/logs',
      headers: { authorization: `Bearer ${token2}` }
    });
    await logger.handleRequest(absExpired.req, absExpired.res);
    assert.strictEqual(absExpired.getResponse().statusCode, 401, 'Session exceeding absolute lifetime must return 401 Unauthorized');
  } finally {
    Date.now = origNow;
    logger.stop();
    logger.sqlStore.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { }
  }
});

test('UI Responsive Layout: Full Inspect Log modal tabs never collapse or overlap on limited-height viewports', () => {
  const html = getDashboardHtml('/tracernest');
  assert.ok(html.includes('.log-modal-body > *'), 'Modal body children must explicitly prevent flex shrinking');
  assert.ok(html.includes('min-height: 0;'), 'Modal body flex container must enforce min-height: 0 for clean vertical scrolling');
  assert.ok(html.includes('@media (max-height: 760px)'), 'Dashboard CSS must include responsive short-viewport height rules (760px)');
  assert.ok(html.includes('@media (max-height: 580px)'), 'Dashboard CSS must include compact short-viewport height rules (580px)');
  const tabNavMatch = html.match(/\.modal-tab-nav\s*\{[\s\S]*?\}/);
  assert.ok(tabNavMatch && tabNavMatch[0].includes('flex-shrink: 0') && tabNavMatch[0].includes('flex-wrap: wrap'), 'Tab nav must enforce flex-shrink: 0 and flex-wrap: wrap');
});

test('Session Security: password change and account deactivation immediately invalidate active sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-session-revoke-'));
  const logger = new TracerNestLogger({
    dataDir: dir,
    path: '/tracernest',
    telemetry: false,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false,
    initialAdmin: { username: 'admin', password: 'StrongPassword123!' }
  });

  try {
    const adminLogin = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: { username: 'admin', password: 'StrongPassword123!' }
    });
    await logger.handleRequest(adminLogin.req, adminLogin.res);
    const adminToken = adminLogin.getResponse().json().token;

    // Create secondary operator account
    const createUserReq = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/users',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: { username: 'alice_ops', password: 'AlicePassword123!', role: 'operator' }
    });
    await logger.handleRequest(createUserReq.req, createUserReq.res);
    assert.strictEqual(createUserReq.getResponse().statusCode, 201);
    const aliceId = createUserReq.getResponse().json().user.id;

    // Alice logs in from two separate sessions
    const aliceLogin1 = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: { username: 'alice_ops', password: 'AlicePassword123!' }
    });
    await logger.handleRequest(aliceLogin1.req, aliceLogin1.res);
    const aliceToken1 = aliceLogin1.getResponse().json().token;

    const aliceLogin2 = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: { username: 'alice_ops', password: 'AlicePassword123!' }
    });
    await logger.handleRequest(aliceLogin2.req, aliceLogin2.res);
    const aliceToken2 = aliceLogin2.getResponse().json().token;

    // Alice changes password via session 1 -> session 1 & session 2 become invalid (401), fresh session works
    const changePassReq = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/change-password',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken1}` },
      body: { newPassword: 'AliceNewPassword999!' }
    });
    await logger.handleRequest(changePassReq.req, changePassReq.res);
    assert.strictEqual(changePassReq.getResponse().statusCode, 200);
    const aliceFreshToken = changePassReq.getResponse().json().token;

    for (const staleToken of [aliceToken1, aliceToken2]) {
      const staleRes = createMockReqRes({
        url: '/tracernest/api/logs',
        headers: { authorization: `Bearer ${staleToken}` }
      });
      await logger.handleRequest(staleRes.req, staleRes.res);
      assert.strictEqual(staleRes.getResponse().statusCode, 401, 'All pre-password-change tokens must return 401');
    }

    // Fresh token works before deactivation
    const activeCheck = createMockReqRes({
      url: '/tracernest/api/logs',
      headers: { authorization: `Bearer ${aliceFreshToken}` }
    });
    await logger.handleRequest(activeCheck.req, activeCheck.res);
    assert.strictEqual(activeCheck.getResponse().statusCode, 200);

    // Issue SSE stream ticket before deactivation
    const ticketReq = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/logs/stream/ticket',
      headers: { authorization: `Bearer ${aliceFreshToken}` }
    });
    await logger.handleRequest(ticketReq.req, ticketReq.res);
    const preDeactivateTicket = ticketReq.getResponse().json().ticket;
    assert.ok(preDeactivateTicket);

    // Admin deactivates Alice's account
    const deactivateReq = createMockReqRes({
      method: 'POST',
      url: `/tracernest/api/users/${aliceId}/deactivate`,
      headers: { authorization: `Bearer ${adminToken}` }
    });
    await logger.handleRequest(deactivateReq.req, deactivateReq.res);
    assert.strictEqual(deactivateReq.getResponse().statusCode, 200);
    assert.strictEqual(deactivateReq.getResponse().json().isActive, false);

    // Deactivated account's fresh token and stream ticket are immediately rejected (401)
    const postDeactivateTokenCheck = createMockReqRes({
      url: '/tracernest/api/logs',
      headers: { authorization: `Bearer ${aliceFreshToken}` }
    });
    await logger.handleRequest(postDeactivateTokenCheck.req, postDeactivateTokenCheck.res);
    assert.strictEqual(postDeactivateTokenCheck.getResponse().statusCode, 401, 'Deactivated user token must return 401');

    const postDeactivateStreamCheck = createMockReqRes({
      url: `/tracernest/api/logs/stream?ticket=${encodeURIComponent(preDeactivateTicket)}`
    });
    await logger.handleRequest(postDeactivateStreamCheck.req, postDeactivateStreamCheck.res);
    assert.strictEqual(postDeactivateStreamCheck.getResponse().statusCode, 401, 'Deactivated user stream ticket must be revoked');

    // Deactivated account cannot log in again
    const blockedLogin = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: { username: 'alice_ops', password: 'AliceNewPassword999!' }
    });
    await logger.handleRequest(blockedLogin.req, blockedLogin.res);
    assert.strictEqual(blockedLogin.getResponse().statusCode, 401, 'Deactivated user must not be allowed to log in');

    // Reactivate Alice: pre-deactivation tokens remain 401, fresh login succeeds
    const activateReq = createMockReqRes({
      method: 'POST',
      url: `/tracernest/api/users/${aliceId}/activate`,
      headers: { authorization: `Bearer ${adminToken}` }
    });
    await logger.handleRequest(activateReq.req, activateReq.res);
    assert.strictEqual(activateReq.getResponse().statusCode, 200);

    const oldTokenStillRevoked = createMockReqRes({
      url: '/tracernest/api/logs',
      headers: { authorization: `Bearer ${aliceFreshToken}` }
    });
    await logger.handleRequest(oldTokenStillRevoked.req, oldTokenStillRevoked.res);
    assert.strictEqual(oldTokenStillRevoked.getResponse().statusCode, 401, 'Pre-deactivation token must remain 401 after reactivation');

    const newLoginAfterReactivate = createMockReqRes({
      method: 'POST',
      url: '/tracernest/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: { username: 'alice_ops', password: 'AliceNewPassword999!' }
    });
    await logger.handleRequest(newLoginAfterReactivate.req, newLoginAfterReactivate.res);
    assert.strictEqual(newLoginAfterReactivate.getResponse().statusCode, 200);
  } finally {
    logger.stop();
    logger.sqlStore.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { }
  }
});

test('UI Responsive Layout: Full Inspect Log modal tabs never collapse or overlap on limited-height viewports', () => {
  const html = getDashboardHtml('/tracernest');
  assert.ok(html.includes('.log-modal-body > *'), 'Modal body children must explicitly prevent flex shrinking');
  assert.ok(html.includes('min-height: 0;'), 'Modal body flex container must enforce min-height: 0 for clean vertical scrolling');
  assert.ok(html.includes('@media (max-height: 760px)'), 'Dashboard CSS must include responsive short-viewport height rules (760px)');
  assert.ok(html.includes('@media (max-height: 580px)'), 'Dashboard CSS must include compact short-viewport height rules (580px)');
  const tabNavMatch = html.match(/\.modal-tab-nav\s*\{[\s\S]*?\}/);
  assert.ok(tabNavMatch && tabNavMatch[0].includes('flex-shrink: 0') && tabNavMatch[0].includes('flex-wrap: wrap'), 'Tab nav must enforce flex-shrink: 0 and flex-wrap: wrap');
});
