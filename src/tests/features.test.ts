import { test } from 'node:test';
import { strictEqual, ok, deepStrictEqual } from 'node:assert';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import {
  TracerNestLogger,
  TraceContextManager,
  getActiveTraceContext,
  runWithTraceContext,
  injectTraceContextHeaders,
  tracernestFastify,
  TracerNestInterceptor,
  TracerNestMiddleware,
  TracerNestModule
} from '../index';

function createMockReqRes(method: string, url: string, headers: Record<string, string> = {}) {
  const req: any = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  req.readable = false;

  const resHeaders: Record<string, string> = {};
  let statusCode = 200;
  let body = '';
  const res: any = new EventEmitter();
  Object.defineProperty(res, 'statusCode', {
    get: () => statusCode,
    set: (v: number) => { statusCode = v; }
  });
  res.setHeader = (k: string, v: string) => { resHeaders[k.toLowerCase()] = v; };
  res.getHeader = (k: string) => resHeaders[k.toLowerCase()];
  res.writeHead = (code: number, hdrs?: Record<string, string>) => {
    statusCode = code;
    if (hdrs) Object.entries(hdrs).forEach(([k, v]) => { resHeaders[k.toLowerCase()] = v; });
  };
  res.write = (chunk: any) => {
    if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    return true;
  };
  res.end = (chunk?: any) => {
    if (chunk && typeof chunk !== 'function') {
      body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    }
    res.writableEnded = true;
    res.emit('finish');
  };
  res.getBody = () => body;
  res.getHeadersMap = () => resHeaders;
  return { req, res };
}

test('W3C Trace Context (#46): traceparent, tracestate, baggage & AsyncLocalStorage isolation', async () => {
  const validTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const validParentSpan = '00f067aa0ba902b7';
  const parsed = TraceContextManager.parseTraceparent(`00-${validTraceId}-${validParentSpan}-01`);
  ok(parsed);
  strictEqual(parsed.traceId, validTraceId);
  strictEqual(parsed.parentSpanId, validParentSpan);
  strictEqual(parsed.sampled, true);

  // Reject all-zero, ff version, and CRLF injection
  strictEqual(TraceContextManager.parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null);
  strictEqual(TraceContextManager.parseTraceparent(`ff-${validTraceId}-${validParentSpan}-01`), null);
  strictEqual(TraceContextManager.parseTraceparent(`00-${validTraceId}-${validParentSpan}-01\r\nX-Evil: 1`), null);

  // Baggage parsing with default sensitive redaction + custom exclusion + size limits
  const baggage = TraceContextManager.parseBaggage(
    'userId=42,token=secret123,skipMe=abc,region=us-east;ttl=60',
    { excludedKeys: ['skipMe'] }
  );
  ok(baggage);
  strictEqual(baggage.userId, '42');
  strictEqual(baggage.token, '[REDACTED]');
  strictEqual(baggage.skipMe, undefined);
  strictEqual(baggage.region, 'us-east');

  // Outgoing header serialization
  const ctx = TraceContextManager.extractFromHeaders({
    traceparent: `00-${validTraceId}-${validParentSpan}-01`,
    tracestate: 'rojo=00f067aa0ba902b7',
    baggage: 'tenant=acme'
  });
  const injected = injectTraceContextHeaders({}, ctx);
  ok(injected.traceparent.startsWith(`00-${validTraceId}-`));
  strictEqual(injected.tracestate, 'rojo=00f067aa0ba902b7');
  strictEqual(injected.baggage, 'tenant=acme');

  // Logger correlation + concurrent AsyncLocalStorage isolation
  const dir = mkdtempSync(join(tmpdir(), 'tn-trace-'));
  const logger = new TracerNestLogger({
    dataDir: dir,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false,
    runtimeMonitor: false
  });

  try {
    const mw = logger.middleware();
    const traceA = '11111111111111111111111111111111';
    const traceB = '22222222222222222222222222222222';

    await Promise.all([
      new Promise<void>(resolve => {
        const { req, res } = createMockReqRes('GET', '/orders/a', {
          traceparent: `00-${traceA}-aaaaaaaaaaaaaaaa-01`
        });
        mw(req, res, () => {
          strictEqual(getActiveTraceContext()?.traceId, traceA);
          logger.info('Order A processed');
          setTimeout(() => {
            res.end('ok');
            resolve();
          }, 15);
        });
      }),
      new Promise<void>(resolve => {
        const { req, res } = createMockReqRes('GET', '/orders/b', {
          traceparent: `00-${traceB}-bbbbbbbbbbbbbbbb-01`
        });
        mw(req, res, () => {
          strictEqual(getActiveTraceContext()?.traceId, traceB);
          logger.info('Order B processed');
          setTimeout(() => {
            res.end('ok');
            resolve();
          }, 5);
        });
      })
    ]);

    const resA = logger.ringBuffer.query({ traceId: traceA });
    strictEqual(resA.logs.length, 2);
    ok(resA.logs.every(l => l.metadata?.trace?.traceId === traceA));

    const resB = logger.ringBuffer.query({ traceId: traceB });
    strictEqual(resB.logs.length, 2);
    ok(resB.logs.every(l => l.metadata?.trace?.traceId === traceB));

    // Manual runWithTraceContext helper
    runWithTraceContext(ctx, () => {
      strictEqual(getActiveTraceContext()?.traceId, validTraceId);
    });
  } finally {
    logger.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Streaming NDJSON Archival & Compaction (#45): archives expired logs and preserves active logs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-arch-'));
  const archiveDir = join(dir, 'archive');
  const logger = new TracerNestLogger({
    dataDir: dir,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false,
    runtimeMonitor: false,
    archive: {
      enabled: true,
      directory: archiveDir,
      compression: 'gzip',
      batchSize: 2
    },
    ttl: {
      rules: [{ level: 'debug', source: 'all', ttlSeconds: 1 }]
    }
  });

  try {
    logger.debug('expired-1');
    logger.debug('expired-2');
    logger.debug('expired-3');
    logger.error('active-error-stays');

    const futureNow = Date.now() + 5000;
    const [result1, result2] = await Promise.all([
      logger.archiveNow(futureNow),
      logger.archiveNow(futureNow)
    ]);

    // Concurrency guard prevents duplicate processing
    ok(result1.archivedCount === 3 || result2.archivedCount === 3);
    ok(result1.skipped === true || result2.skipped === true);
    const winner = result1.archivedCount === 3 ? result1 : result2;
    strictEqual(winner.deletedCount, 3);
    ok(winner.filePath && existsSync(winner.filePath));

    const rawNdjson = gunzipSync(readFileSync(winner.filePath!)).toString('utf8').trim();
    const lines = rawNdjson.split('\n').map(l => JSON.parse(l));
    strictEqual(lines.length, 3);
    deepStrictEqual(lines.map(l => l.message).sort(), ['expired-1', 'expired-2', 'expired-3']);

    // Active non-expired error log must remain in SQLite
    const remaining = logger.sqlStore.queryLogs({}, futureNow);
    strictEqual(remaining.logs.length, 1);
    strictEqual(remaining.logs[0].message, 'active-error-stays');
  } finally {
    logger.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Real-Time V8 Memory & Event-Loop Widget (#24): metrics snapshot and API endpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-rt-'));
  const logger = new TracerNestLogger({
    dataDir: dir,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false,
    runtimeMonitor: { enabled: true, samplingIntervalMs: 500, historySize: 10 },
    initialAdmin: { username: 'admin', password: 'Password123!' }
  });

  try {
    const snap = logger.runtimeMonitor.getSnapshot();
    strictEqual(snap.enabled, true);
    ok(snap.current.heapUsedBytes > 0);
    ok(snap.current.heapLimitBytes > 0);
    ok(snap.current.rssBytes > 0);
    ok(snap.current.heapUsagePercent > 0);
    ok(typeof snap.current.eventLoopLagMs.p50 === 'number');
    ok(typeof snap.current.eventLoopLagMs.p95 === 'number');
    ok(typeof snap.current.eventLoopLagMs.p99 === 'number');

    // Login & query /api/runtime/metrics
    const adminUser = logger.userStore.listUsers().find(u => u.username === 'admin')!;
    const { CryptoSecurity } = require('../security/crypto');
    const token = CryptoSecurity.createToken({
      userId: adminUser.id,
      username: adminUser.username,
      role: adminUser.role,
      tokenVersion: adminUser.tokenVersion || 1
    }, logger.secret, 3600);

    const metricsMock = createMockReqRes('GET', '/tracernest-logger/api/runtime/metrics', {
      authorization: `Bearer ${token}`
    });
    const handled = await logger.handleRequest(metricsMock.req, metricsMock.res);
    strictEqual(handled, true);
    const body = JSON.parse(metricsMock.res.getBody());
    strictEqual(body.enabled, true);
    ok(Array.isArray(body.history));
    ok(body.current.heapUsedBytes > 0);
  } finally {
    logger.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fastify & NestJS Middleware Wrappers (#23): zero-port hooks, dashboard mount, and trace propagation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-fw-'));
  const logger = new TracerNestLogger({
    dataDir: dir,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false,
    runtimeMonitor: false
  });

  try {
    // 1. Fastify plugin test using mock Fastify instance
    const hooks: Record<string, Function[]> = {};
    const routes: Array<{ path: string; handler: Function }> = [];
    const mockFastify: any = {
      addHook(name: string, fn: Function) {
        hooks[name] = hooks[name] || [];
        hooks[name].push(fn);
      },
      all(path: string, handler: Function) {
        routes.push({ path, handler });
      }
    };

    let doneCalled = false;
    tracernestFastify(logger)(mockFastify, {}, () => { doneCalled = true; });
    strictEqual(doneCalled, true);
    ok(routes.some(r => r.path === logger.basePath));
    ok(hooks.onRequest?.length === 1);
    ok(hooks.onSend?.length === 1);
    ok(hooks.onResponse?.length === 1);

    const fastifyReq: any = {
      raw: createMockReqRes('POST', '/v1/items', {
        traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01'
      }).req,
      method: 'POST',
      url: '/v1/items',
      headers: { traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01' },
      body: { item: 'widget' }
    };
    const fastifyReply: any = { raw: { statusCode: 201 }, statusCode: 201 };

    hooks.onRequest[0](fastifyReq, fastifyReply, () => {
      strictEqual(getActiveTraceContext()?.traceId, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    });
    hooks.onSend[0](fastifyReq, fastifyReply, JSON.stringify({ ok: true }), () => {});
    hooks.onResponse[0](fastifyReq, fastifyReply, () => {});

    const fastifyLogs = logger.ringBuffer.query({ traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
    strictEqual(fastifyLogs.logs.length, 1);
    strictEqual(fastifyLogs.logs[0].metadata?.http?.statusCode, 201);

    // 2. NestJS Interceptor & Module test
    const nestModule = TracerNestModule.forRoot(logger);
    strictEqual(nestModule.exports.includes(TracerNestLogger), true);

    const interceptor = new TracerNestInterceptor(logger);
    const { req: nestReq, res: nestRes } = createMockReqRes('GET', '/nest/health', {
      traceparent: '00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-2222222222222222-01'
    });
    const execCtx = {
      switchToHttp: () => ({
        getRequest: () => nestReq,
        getResponse: () => nestRes
      })
    };

    interceptor.intercept(execCtx, {
      handle: () => {
        strictEqual(getActiveTraceContext()?.traceId, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
        nestRes.statusCode = 200;
        nestRes.end('nest-ok');
        return 'nest-ok';
      }
    });

    const nestLogs = logger.ringBuffer.query({ traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    strictEqual(nestLogs.logs.length, 1);
    strictEqual(nestLogs.logs[0].metadata?.http?.path, '/nest/health');

    const nestMw = new TracerNestMiddleware(logger);
    strictEqual(typeof nestMw.use, 'function');
  } finally {
    logger.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TypeScript Definitions (#47): strict-mode compilation succeeds for valid configs and rejects invalid configs', () => {
  const pkgRoot = process.cwd();
  const distIndex = join(pkgRoot, 'dist', 'index.d.ts');
  ok(existsSync(distIndex), 'dist/index.d.ts must exist');

  const validSource = `
    import {
      TracerNestLogger,
      TracerNestLoggerConfig,
      StorageAdapter,
      tracernestFastify,
      TracerNestInterceptor
    } from '${join(pkgRoot, 'dist', 'index').replace(/\\/g, '/')}';

    const cfg: TracerNestLoggerConfig = {
      bufferSize: 1000,
      dialect: 'sqlite',
      traceContext: { enabled: true, baggage: { maxBytes: 4096 } },
      archive: { enabled: false, compression: 'gzip' },
      runtimeMonitor: { enabled: true, samplingIntervalMs: 2000 }
    };
    const logger = new TracerNestLogger(cfg);
    logger.info('typed log', { ok: true });
    const plugin = tracernestFastify(logger);
    const interceptor = new TracerNestInterceptor(logger);
    const adapterCheck: StorageAdapter = {
      appendLog: () => {},
      queryLogs: () => ({ logs: [], total: 0, offset: 0, limit: 10 }),
      clearLogs: () => {}
    };
    void plugin;
    void interceptor;
    void adapterCheck;
  `;

  const invalidSource = `
    import { TracerNestLoggerConfig } from '${join(pkgRoot, 'dist', 'index').replace(/\\/g, '/')}';
    const badCfg: TracerNestLoggerConfig = {
      bufferSize: 'not-a-number',
      dialect: 'oracle'
    };
    void badCfg;
  `;

  const tsDir = mkdtempSync(join(tmpdir(), 'tn-tsc-'));
  const tscJs = join(pkgRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  try {
    const validFile = join(tsDir, 'valid.ts');
    const invalidFile = join(tsDir, 'invalid.ts');
    writeFileSync(validFile, validSource);
    writeFileSync(invalidFile, invalidSource);

    execFileSync(process.execPath, [tscJs, '--noEmit', '--strict', '--skipLibCheck', '--target', 'ES2022', '--module', 'commonjs', validFile], {
      cwd: tsDir,
      encoding: 'utf8'
    });

    let invalidFailed = false;
    try {
      execFileSync(process.execPath, [tscJs, '--noEmit', '--strict', '--skipLibCheck', '--target', 'ES2022', '--module', 'commonjs', invalidFile], {
        cwd: tsDir,
        encoding: 'utf8',
        stdio: 'pipe'
      });
    } catch {
      invalidFailed = true;
    }
    ok(invalidFailed, 'Expected tsc --strict to reject invalid configuration');
  } finally {
    rmSync(tsDir, { recursive: true, force: true });
  }
});

test('Docker, Helm & Throughput Benchmark (#25): deployment artifacts exist and benchmark executes', () => {
  const pkgRoot = process.cwd();
  ok(existsSync(join(pkgRoot, 'deploy', 'docker', 'Dockerfile')));
  ok(existsSync(join(pkgRoot, 'deploy', 'docker', 'docker-compose.yml')));
  ok(existsSync(join(pkgRoot, 'deploy', 'docker', 'docker-compose.sidecar.yml')));
  ok(existsSync(join(pkgRoot, 'deploy', 'helm', 'tracernest-logger', 'Chart.yaml')));
  ok(existsSync(join(pkgRoot, 'deploy', 'helm', 'tracernest-logger', 'values.yaml')));
  ok(existsSync(join(pkgRoot, 'scripts', 'benchmark.js')));

  const out = execFileSync(process.execPath, [
    join(pkgRoot, 'scripts', 'benchmark.js'),
    '--count=5000',
    '--json'
  ], { encoding: 'utf8' });
  const report = JSON.parse(out);
  strictEqual(report.count, 5000);
  ok(report.logsPerSec > 0);
  ok(typeof report.latencyUs.p99 === 'number');
});

test('Supply Chain Security: Zero Debug Access (node:v8, node:perf_hooks, node:async_hooks) and Zero process.env in runtime dist', () => {
  const { readdirSync, statSync } = require('node:fs');
  const distDir = join(process.cwd(), 'dist');
  const checkFiles = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (full.includes(`${join('dist', 'tests')}`)) continue;
      if (statSync(full).isDirectory()) {
        checkFiles(full);
      } else if (name.endsWith('.js')) {
        const code = readFileSync(full, 'utf8');
        ok(!/require\(['"](?:node:)?v8['"]\)/.test(code), `${full} must not import v8`);
        ok(!/require\(['"](?:node:)?perf_hooks['"]\)/.test(code), `${full} must not import perf_hooks`);
        ok(!/require\(['"](?:node:)?async_hooks['"]\)/.test(code), `${full} must not import async_hooks`);
        ok(!code.includes('process.env'), `${full} must not access process.env`);
      }
    }
  };
  checkFiles(distDir);
});
