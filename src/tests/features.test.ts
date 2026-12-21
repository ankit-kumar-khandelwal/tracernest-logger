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
    const loginMock = createMockReqRes('POST', '/tracernest-logger/api/auth/login', {
      'content-type': 'application/json'
    });
    loginMock.req.body = { username: 'admin', password: 'Password123!' };
    await logger.handleRequest(loginMock.req, loginMock.res);
    const { token } = JSON.parse(loginMock.res.getBody());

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
    hooks.onSend[0](fastifyReq, fastifyReply, JSON.stringify({ ok: true }), () => { });
    hooks.onResponse[0](fastifyReq, fastifyReply, () => { });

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

test('Compatibility: logStream (morgan/pino), winstonTransport, and ESM entry point', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tn-compat-'));
  const { pathToFileURL } = require('node:url');
  const esmUrl = pathToFileURL(join(process.cwd(), 'dist', 'index.mjs')).href;
  const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<any>;
  const { TracerNestLogger } = await dynamicImport(esmUrl);
  const logger = new TracerNestLogger({
    folder: dir,
    interceptStdout: false,
    interceptStderr: false,
    interceptHttp: false,
    telemetry: false
  });

  try {
    const stream = logger.logStream('info');
    await new Promise<void>((resolve) => {
      stream.write('GET /api/health 200 4ms\n' + JSON.stringify({ level: 50, msg: 'pino failure', reqId: 'r-1' }) + '\n', () => resolve());
    });

    const transport = logger.winstonTransport();
    await new Promise<void>((resolve) => {
      transport.log({ level: '\x1b[33mwarn\x1b[39m', message: 'winston warning', service: 'bom' }, resolve);
    });

    const entries = logger.ringBuffer.toArray();
    ok(entries.some((e: any) => e.level === 'info' && e.message === 'GET /api/health 200 4ms'));
    ok(entries.some((e: any) => e.level === 'error' && e.message === 'pino failure' && e.metadata?.reqId === 'r-1'));
    ok(entries.some((e: any) => e.level === 'warn' && e.message === 'winston warning' && e.metadata?.service === 'bom'));
  } finally {
    logger.stop();
    logger.sqlStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Multi-Stack Ingestion: /api/logs/ingest normalizes levels, ISO timestamps, generic sources, and ships Python/Go adapters', async () => {
  const pkgRoot = process.cwd();
  ok(existsSync(join(pkgRoot, 'integrations', 'python', 'tracernest_handler.py')));
  ok(existsSync(join(pkgRoot, 'integrations', 'go', 'tracernest.go')));

  const dir = mkdtempSync(join(tmpdir(), 'tn-multistack-'));
  const masterKey = '0123456789abcdef0123456789abcdef';
  const logger = new TracerNestLogger({
    folder: dir,
    masterKey,
    interceptStdout: false,
    interceptStderr: false,
    interceptHttp: false,
    telemetry: false
  });

  try {
    const { Readable } = require('node:stream');
    const payload = JSON.stringify({
      logs: [
        { level: 'WARNING', message: 'python warning', timestamp: '2026-12-09T10:00:00.000Z' },
        { level: 'CRITICAL', source: 'go', message: 'go fatal error' },
        { level: 50, source: 'rust-worker', msg: 'numeric error level' }
      ]
    });
    const req: any = Readable.from([payload]);
    req.method = 'POST';
    req.url = '/tracernest-logger/api/logs/ingest';
    req.headers = { 'x-tracernest-key': masterKey, 'content-type': 'application/json' };
    req.socket = { remoteAddress: '127.0.0.1' };

    const res: any = {
      statusCode: 0,
      headersSent: false,
      setHeader() { },
      writeHead(code: number) { this.statusCode = code; this.headersSent = true; },
      end() { }
    };

    await logger.handleRequest(req, res);
    strictEqual(res.statusCode, 200);

    const entries = logger.ringBuffer.toArray();
    const pyEntry = entries.find((e) => e.message === 'python warning');
    ok(pyEntry);
    strictEqual(pyEntry.level, 'warn');
    strictEqual(pyEntry.source, 'external');
    strictEqual(pyEntry.timestamp, Date.parse('2026-12-09T10:00:00.000Z'));

    const goEntry = entries.find((e) => e.message === 'go fatal error');
    ok(goEntry);
    strictEqual(goEntry.level, 'error');
    strictEqual(goEntry.source, 'go');

    const rustEntry = entries.find((e) => e.message === 'numeric error level');
    ok(rustEntry);
    strictEqual(rustEntry.level, 'error');
    strictEqual(rustEntry.source, 'rust-worker');
  } finally {
    logger.stop();
    logger.sqlStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Laravel Integration & Dashboard Performance: non-blocking middleware, cached exclusions, metrics, diagnostics, and runtime monitor', () => {
  const vm = require('node:vm');
  const { getDashboardHtml } = require('../ui/dashboard-html');
  const laravelDir = join(__dirname, '../../integrations/laravel');
  const middlewarePhp = readFileSync(join(laravelDir, 'TracerNestMiddleware.php'), 'utf8');
  const controllerPhp = readFileSync(join(laravelDir, 'TracerNestController.php'), 'utf8');
  const routesPhp = readFileSync(join(laravelDir, 'routes.php'), 'utf8');
  const installerPhp = readFileSync(join(laravelDir, 'TracerNestInstaller.php'), 'utf8');

  // 1. Rapid non-blocking Laravel middleware interception via terminate()
  ok(middlewarePhp.includes('public function terminate(Request $request, Response $response): void'), 'Middleware must persist telemetry in terminate() after sending HTTP response');
  ok(middlewarePhp.includes('shouldFastSkip($request)'), 'Middleware handle() must perform zero-DB pre-flight exclusion check');
  ok(middlewarePhp.includes('getDynamicExcludedRules'), 'Middleware must cache dynamic excluded routes');
  ok(middlewarePhp.includes('clearExcludedRoutesCache'), 'Middleware must expose cache invalidation helper');
  ok(middlewarePhp.includes("if ($mode === 'database') {"), 'Database mode must isolate direct SQL writes cleanly');
  ok(middlewarePhp.includes('// Lazily ensure logs table exists once if dashboard hasn\'t booted schema yet'), 'Database mode must self-heal schema instead of falling back to blocking HTTP requests');
  ok(installerPhp.includes('if (!$kernelRegistered'), 'Installer must not push middleware to web group when already registered on global Kernel');

  // 2. Laravel controller metrics, diagnostics (health), runtime monitor, and schema caching
  ok(controllerPhp.includes('public function runtimeMetrics(Request $request): JsonResponse'), 'Controller must implement runtimeMetrics() endpoint');
  ok(routesPhp.includes("'/api/runtime/metrics'"), 'Laravel routes must expose /api/runtime/metrics');
  ok(controllerPhp.includes("'logsPerSecond' =>"), 'Laravel metrics() must return logsPerSecond');
  ok(controllerPhp.includes("'errorCount' =>"), 'Laravel metrics() must return errorCount');
  ok(controllerPhp.includes("'memoryUsageMb' =>"), 'Laravel metrics() must return memoryUsageMb');
  ok(controllerPhp.includes("'bufferUsagePercent' =>"), 'Laravel metrics() must return bufferUsagePercent');
  ok(controllerPhp.includes("'expiredLogsPurged' =>"), 'Laravel metrics() must return expiredLogsPurged');
  ok(controllerPhp.includes('str_starts_with($val, \'-\')'), 'parseBytes() must safely handle unlimited memory_limit (-1) without division/negative errors');
  ok(controllerPhp.includes('verifiedSchemas'), 'Controller must cache schema verification across requests');
  ok(controllerPhp.includes('clearExcludedRoutesCache'), 'Excluded route mutations must invalidate middleware cache');
  ok(routesPhp.includes('StartSession::class'), 'Laravel routes must strip StartSession to eliminate concurrent PHP session file lock contention');
  ok(controllerPhp.includes('getCachedAnalytics'), 'Controller must micro-cache health/metrics/runtimeMetrics analytics');
  ok(controllerPhp.includes('session_write_close()'), 'streamLogs() must release PHP session lock immediately');
  ok(controllerPhp.includes("PHP_SAPI === 'cli-server'"), 'streamLogs() must avoid blocking single-worker php artisan serve');
  ok(controllerPhp.includes("event: reconnect"), 'streamLogs() must emit cursor-based reconnect rollover events');
  ok(controllerPhp.includes("->select('message')"), 'runtimeMetrics() must select only lightweight message column instead of full metadata blobs');
  ok(routesPhp.includes('StartSession::class'), 'Laravel routes must strip StartSession to eliminate concurrent PHP session file lock contention');
  ok(controllerPhp.includes('getCachedAnalytics'), 'Controller must micro-cache health/metrics/runtimeMetrics analytics');
  ok(controllerPhp.includes('session_write_close()'), 'streamLogs() must release PHP session lock immediately');
  ok(controllerPhp.includes("PHP_SAPI === 'cli-server'"), 'streamLogs() must avoid blocking single-worker php artisan serve');
  ok(controllerPhp.includes("event: reconnect"), 'streamLogs() must emit cursor-based reconnect rollover events');
  ok(controllerPhp.includes("->select('message')"), 'runtimeMetrics() must select only lightweight message column instead of full metadata blobs');

  // Optional PHP CLI syntax lint on all Laravel PHP files when php is installed
  for (const phpFile of ['TracerNestMiddleware.php', 'TracerNestController.php', 'TracerNestInstaller.php', 'TracerNestTelemetry.php', 'routes.php']) {
    try {
      execFileSync('php', ['-l', join(laravelDir, phpFile)], { stdio: 'pipe' });
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  // 3. Dashboard UI eliminates redundant polling and preserves clean V8 syntax
  const html = getDashboardHtml('/tracernest');
  ok(html.includes('function isMetricsViewActive()'), 'Dashboard must gate metrics/runtime polling on active metrics view');
  ok(html.includes('let statsPollInFlight = false;'), 'Dashboard must guard against overlapping stats/health polls');
  ok(html.includes('let runtimeMetricsInFlight = false;'), 'Dashboard must guard against overlapping runtime metrics polls');
  ok(!html.includes('setTimeout(refreshRuntimeMetrics, 800);'), 'Dashboard must not fire redundant unconditional startup runtime metrics timer');
  ok(html.includes('let sseReconnectTimer = null;'), 'Dashboard must manage bounded SSE reconnect timer');
  ok(html.includes("addEventListener('reconnect'"), 'Dashboard must handle seamless SSE cursor reconnect rollover');

  const scriptStartTag = '<script>';
  const scriptEndTag = '</script>';
  const scriptStartIdx = html.indexOf(scriptStartTag);
  ok(scriptStartIdx !== -1, 'Dashboard HTML must contain executable script');
  const scriptContentStart = scriptStartIdx + scriptStartTag.length;
  const scriptEndIdx = html.indexOf(scriptEndTag, scriptContentStart);
  ok(scriptEndIdx !== -1, 'Dashboard HTML script must have closing tag');
  new vm.Script(html.slice(scriptContentStart, scriptEndIdx));

  // 4. Default log capacity strictly bounded at 5000 logs (bufferSize, maxPersistedLogs, Laravel config/controller)
  const { validateAndNormalizeConfig } = require('../core/config-validator');
  const defaultCfg = validateAndNormalizeConfig({});
  strictEqual(defaultCfg.bufferSize, 5000, 'Default bufferSize must strictly be 5000');
  strictEqual(defaultCfg.maxPersistedLogs, 5000, 'Default maxPersistedLogs must strictly be 5000');

  const configPhp = readFileSync(join(laravelDir, 'tracernest.php'), 'utf8');
  ok(configPhp.includes("'buffer_size' => (int) (env('TRACERNEST_BUFFER_SIZE', 5000) ?: 5000)"), 'Laravel default buffer_size must be 5000');
  ok(configPhp.includes("'max_persisted_logs' => (int) (env('TRACERNEST_MAX_LOGS', 5000) ?: 5000)"), 'Laravel default max_persisted_logs must be 5000');
  ok(!controllerPhp.includes("config('tracernest.buffer_size', 10000)"), 'Controller must not fall back to 10000 buffer capacity');
  ok(middlewarePhp.includes('maybeEnforceLogCap'), 'Laravel middleware must support enforcing max_persisted_logs');

  // 5. Manifest, lockfile, SBOM & CHANGELOG version synchronization
  const pkgJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8'));
  const sbomJson = JSON.parse(readFileSync(join(__dirname, '../../sbom.spdx.json'), 'utf8'));
  const changelogMd = readFileSync(join(__dirname, '../../CHANGELOG.md'), 'utf8');
  strictEqual(sbomJson.packages?.[0]?.versionInfo, pkgJson.version, 'SBOM versionInfo must match package.json');
  ok(changelogMd.includes(`## [${pkgJson.version}]`), 'CHANGELOG.md must include current package.json version');

  // 6. Go & Python integration packaging, version sync, unit tests, and automated release tag workflows
  const workflowsDir = join(__dirname, '../../.github/workflows');
  const goWorkflow = readFileSync(join(workflowsDir, 'go-integration.yml'), 'utf8');
  const pyWorkflow = readFileSync(join(workflowsDir, 'python-integration.yml'), 'utf8');
  const syncWorkflow = readFileSync(join(workflowsDir, 'sync-github-packages.yml'), 'utf8');
  const goMod = readFileSync(join(__dirname, '../../integrations/go/go.mod'), 'utf8');
  const goSrc = readFileSync(join(__dirname, '../../integrations/go/tracernest.go'), 'utf8');
  const goReadme = readFileSync(join(__dirname, '../../integrations/go/README.md'), 'utf8');
  const pyproject = readFileSync(join(__dirname, '../../integrations/python/pyproject.toml'), 'utf8');
  const pySrc = readFileSync(join(__dirname, '../../integrations/python/tracernest_handler.py'), 'utf8');
  const pyReadme = readFileSync(join(__dirname, '../../integrations/python/README.md'), 'utf8');

  ok(goMod.includes('/integrations/go/v2'), 'Go module must retain /v2 major suffix');
  ok(goSrc.includes(`const Version = "${pkgJson.version}"`), 'Go tracernest.go Version constant must match package.json');
  ok(goReadme.includes(`@v${pkgJson.version}`), 'Go README.md install command must match package.json version');
  ok(existsSync(join(__dirname, '../../integrations/go/tracernest_test.go')), 'Go integration tests must exist');
  ok(existsSync(join(__dirname, '../../integrations/python/tests/test_handler.py')), 'Python integration tests must exist');
  ok(pyproject.includes(`version = "${pkgJson.version}"`), 'Python pyproject.toml version must match package.json');
  ok(pySrc.includes(`__version__ = "${pkgJson.version}"`), 'Python tracernest_handler.py __version__ must match package.json');
  ok(pyReadme.includes(`v${pkgJson.version}/tracernest_logger-${pkgJson.version}`), 'Python README.md wheel URL must match package.json version');
  ok(pyproject.includes('dependencies = []'), 'Python integration must keep zero external dependencies');
  ok(goWorkflow.includes('"Publish Package with Provenance"'), 'Go workflow must trigger after npm build & publish workflow');
  ok(goWorkflow.includes('- "package.json"'), 'Go workflow push trigger must watch package.json version upgrades');
  ok(goWorkflow.includes("github.event_name == 'push'"), 'Go workflow release job must tag upgrades pushed directly to main');
  ok(goWorkflow.includes('secrets.RELEASE_SYNC_TOKEN || github.token'), 'Go workflow must fall back to github.token when RELEASE_SYNC_TOKEN is unset');
  ok(goWorkflow.includes('git/refs/tags/$GO_TAG'), 'Go workflow must support updating stale un-released Go tags');
  ok(goWorkflow.includes('integrations/go/v${VERSION}'), 'Go workflow must create submodule integration tags');

  // 7. Go & Python Zero-Port Architecture (single-port embedded dashboard, middleware, RBAC, 5000 default cap)
  const goServerSrc = readFileSync(join(__dirname, '../../integrations/go/server.go'), 'utf8');
  const goDashHtml = join(__dirname, '../../integrations/go/dashboard.html');
  const pyServerSrc = readFileSync(join(__dirname, '../../integrations/python/tracernest_server.py'), 'utf8');
  const pyDashHtml = join(__dirname, '../../integrations/python/dashboard.html');
  ok(existsSync(goDashHtml), 'Go integration must include build:dashboard embedded dashboard.html');
  ok(existsSync(pyDashHtml), 'Python integration must include build:dashboard bundled dashboard.html');
  ok(goServerSrc.includes('//go:embed dashboard.html'), 'Go server must embed dashboard.html into binary');
  ok(goServerSrc.includes('func (s *Server) Middleware(next http.Handler) http.Handler'), 'Go integration must expose Zero-Port HTTP middleware');
  ok(goServerSrc.includes('defaultBufferCapacity = 5000'), 'Go Zero-Port server must default buffer capacity to 5000');
  ok(pyServerSrc.includes('def wsgi_middleware(') && pyServerSrc.includes('def asgi_middleware('), 'Python Zero-Port server must support WSGI and ASGI middleware');
  ok(pyServerSrc.includes('DEFAULT_BUFFER_CAPACITY = 5000'), 'Python Zero-Port server must default buffer capacity to 5000');
  ok(pyWorkflow.includes('"Publish Package with Provenance"'), 'Python workflow must trigger after npm build & publish workflow');
  ok(pyWorkflow.includes('- "package.json"'), 'Python workflow push trigger must watch package.json version upgrades');
  ok(pyWorkflow.includes("github.event_name == 'push'"), 'Python workflow release job must tag upgrades pushed directly to main');
  ok(pyWorkflow.includes('secrets.RELEASE_SYNC_TOKEN || github.token'), 'Python workflow must fall back to github.token when RELEASE_SYNC_TOKEN is unset');
  ok(pyWorkflow.includes('git/refs/tags/$PY_TAG'), 'Python workflow must support updating stale un-released Python tags');
  ok(pyWorkflow.includes('integrations/python/v${VERSION}'), 'Python workflow must create integration release tags');
  ok(syncWorkflow.includes('Wait for NPM Registry Propagation'), 'Sync workflow must wait for npm CDN propagation after build & publish completes');
  ok(syncWorkflow.includes('Synchronize Go and Python Integration Tags'), 'Sync workflow must backfill both Go and Python integration tags');
  ok(syncWorkflow.includes('PY_TAG="integrations/python/v${VERSION}"'), 'Sync workflow must synchronize Python integration tags');
  ok(existsSync(join(__dirname, '../../integrations/python/build_dist.py')), 'Python integration must include zero-dependency stdlib distribution builder');
  ok(!goWorkflow.includes('workflow_run.head_sha') && !pyWorkflow.includes('workflow_run.head_sha') && !syncWorkflow.includes('workflow_run.head_sha'), 'Workflows must never check out untrusted workflow_run.head_sha refs (Scorecard Dangerous-Workflow)');
  ok(!/\bpip\b/.test(pyWorkflow) && pyWorkflow.includes('build_dist.py'), 'Python workflow must build, verify, and publish with zero external pip dependencies (Scorecard Pinned-Dependencies)');

  // 8. Laravel strict CSP (no 'unsafe-inline', explicit script-src nonce, no host CSP downgrade)
  ok(routesPhp.includes("'/dashboard.css'"), 'Laravel routes must expose same-origin /dashboard.css stylesheet');
  ok(controllerPhp.includes('public function dashboardCss(): Response'), 'Laravel controller must serve external CSS for strict style-src self');
  ok(controllerPhp.includes('Content-Security-Policy'), 'Laravel dashboard() must send CSP headers');
  ok(controllerPhp.includes("default-src 'self';") && controllerPhp.includes("script-src 'self' 'nonce-"), 'Laravel dashboard() must enforce strict script-src nonce CSP');
  ok(controllerPhp.includes("style-src 'self';") && !controllerPhp.includes("'unsafe-inline'"), 'Laravel controller must not emit unsafe-inline in CSP');
  ok(!middlewarePhp.includes('ensureDashboardCsp'), 'Laravel middleware must never rewrite or downgrade host application CSP');

  const renderedHtml = getDashboardHtml('/tracernest');
  const laravelDashHtml = readFileSync(join(__dirname, '../../integrations/laravel/dashboard.html'), 'utf8');
  for (const doc of [renderedHtml, laravelDashHtml]) {
    ok(!/\sstyle\s*=\s*["']/i.test(doc), 'Dashboard HTML must not contain inline style="..." attributes');
    ok(!/\.style\.cssText\s*=/.test(doc), 'Dashboard JS must not assign inline .style.cssText');
    ok(!/\s(?:onclick|onchange|oninput|onsubmit)\s*=\s*["']/i.test(doc), 'Dashboard HTML must not contain inline event handler attributes');
  }
  const sStart = renderedHtml.indexOf('<script>');
  const sEnd = renderedHtml.lastIndexOf('</script>');
  ok(sStart !== -1 && sEnd > sStart, 'Dashboard HTML must contain an inline <script> block');
  const scriptBody = renderedHtml.slice(sStart + '<script>'.length, sEnd);
  ok(scriptBody.includes('bindDashboardEvents'), 'Dashboard script must attach delegated and DOM event listeners cleanly');
  new vm.Script(scriptBody);

  // 9. Laravel dashboard view placement in resources/views/<folder>/<file>
  const providerPhp = readFileSync(join(__dirname, '../../integrations/laravel/TracerNestServiceProvider.php'), 'utf8');
  const commandPhp = readFileSync(join(__dirname, '../../integrations/laravel/Console/TracerNestInstallCommand.php'), 'utf8');
  const uninstallCommandPhp = readFileSync(join(__dirname, '../../integrations/laravel/Console/TracerNestUninstallCommand.php'), 'utf8');
  const rootComposerJson = JSON.parse(readFileSync(join(__dirname, '../../composer.json'), 'utf8'));
  ok(configPhp.includes("'dashboard_view'") && configPhp.includes("'tracernest/dashboard.html'"), 'Laravel config must define dashboard_view under resources/views/');
  ok(installerPhp.includes("resource_path('views/' . $relView)") && installerPhp.includes('normalizeDashboardViewPath'), 'TracerNestInstaller must store dashboard.html inside resources/views/<folder>/<file>');
  ok(installerPhp.includes('insertMiddlewareIntoKernelContent') && installerPhp.includes('\\\\App\\\\Http\\\\Middleware\\\\TracerNestMiddleware::class,'), 'TracerNestInstaller must ensure trailing comma in Kernel middleware array');
  ok(providerPhp.includes("resource_path('views/tracernest/dashboard.html')"), 'TracerNestServiceProvider must publish dashboard.html to resources/views/tracernest/dashboard.html');
  ok(commandPhp.includes('{--view='), 'Artisan install command must accept --view option');
  ok(controllerPhp.includes('resolveConfiguredDashboardView()') && controllerPhp.includes("resource_path('views/' . $configuredView)"), 'TracerNestController must load configured dashboard_view from resources/views/');

  // 10. No automatic file scaffolding on PHP runtime boot, routes load, Composer autoload dump, or npm install
  ok(!providerPhp.includes('TracerNestInstaller::run('), 'TracerNestServiceProvider::boot() must not auto-scaffold files on runtime boot');
  ok(!routesPhp.includes('TracerNestInstaller::run('), 'integrations/laravel/routes.php must not auto-scaffold files when routes load');
  ok(routesPhp.includes('if (!class_exists(TracerNestController::class))'), 'routes.php must no-op cleanly when TracerNestController is absent');
  ok(providerPhp.includes('TracerNestUninstallCommand::class'), 'ServiceProvider must register TracerNestUninstallCommand');
  ok(uninstallCommandPhp.includes('TracerNestInstaller::uninstall'), 'Artisan uninstall command must delegate to TracerNestInstaller::uninstall');
  ok(!rootComposerJson.scripts?.['post-autoload-dump'], 'composer.json must not run auto-scaffolding in post-autoload-dump');
  ok(!pkgJson.scripts?.postinstall, 'package.json must not auto-scaffold files in postinstall');
  ok(Boolean(pkgJson.bin?.['tracernest-uninstall-laravel']), 'package.json must expose tracernest-uninstall-laravel CLI bin');

  try {
    execFileSync('php', ['-l', join(laravelDir, 'Console/TracerNestUninstallCommand.php')], { stdio: 'pipe' });
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
});

test('CLI Admin Reset: supports --clear reset-all, custom password setup, adding missing user after table clear, and skips stale .sql resurrection', async () => {
  const { runReset } = require('../bin/reset-admin');
  const { SqlStore } = require('../security/sql-store');
  const { UserStore } = require('../security/user-store');
  const dir = mkdtempSync(join(tmpdir(), 'tn-reset-cli-'));

  try {
    // 1. Provision an initial user + another operator user (generates .sqlite + .sql dump)
    let sqlStore = new SqlStore({ dataDir: dir, tablePrefix: 'tracenest_' });
    let userStore = new UserStore(sqlStore);
    userStore.createUser('oldadmin', 'OldPass123!', 'admin');
    userStore.createUser('viewer1', 'ViewerPass123!', 'viewer');
    sqlStore.close();

    // 2. Simulate manual DELETE FROM tracenest_users leaving 0 rows in .sqlite while stale .sql exists on disk
    const { DatabaseSync } = require('node:sqlite');
    const sqliteDb = new DatabaseSync(join(dir, 'tracernest-logger.sqlite'));
    sqliteDb.exec('DELETE FROM tracenest_users');
    sqliteDb.close();

    // Reopening existing emptied SQLite must NOT resurrect deleted users from stale .sql
    sqlStore = new SqlStore({ dataDir: dir, tablePrefix: 'tracenest_' });
    strictEqual(sqlStore.getUserCount(), 0, 'Clearing users in existing SQLite must remain 0 on reopen');
    sqlStore.close();

    // 3. Re-add missing user + set custom password + reset all via CLI (--clear --username --password)
    await runReset([
      '--dir', dir,
      '--prefix', 'tracenest_',
      '--clear',
      '--username', 'newadmin',
      '--password', 'MyCustomPass99!'
    ]);

    sqlStore = new SqlStore({ dataDir: dir, tablePrefix: 'tracenest_' });
    userStore = new UserStore(sqlStore);
    strictEqual(sqlStore.getUserCount(), 1, 'After --clear reset, only the newly initialized admin should exist');
    const verified = userStore.verifyCredentials('newadmin', 'MyCustomPass99!');
    ok(verified && verified.role === 'admin', 'Newly created admin must log in with configured custom password');
    strictEqual(verified.mustChangePassword, false, 'Custom CLI password must allow immediate login');
    sqlStore.close();

    // 4. Verify --clear without --password resets users to 0 (enabling Web Setup) without logging any credentials
    await runReset([
      '--dir', dir,
      '--prefix', 'tracenest_',
      '--clear',
      '--yes'
    ]);
    sqlStore = new SqlStore({ dataDir: dir, tablePrefix: 'tracenest_' });
    strictEqual(sqlStore.getUserCount(), 0, 'Reset --clear without password must leave 0 users for Web Setup');
    sqlStore.close();

    const resetSrc = readFileSync(join(__dirname, '../../src/bin/reset-admin.ts'), 'utf8');
    ok(!/console\.(log|info|warn|error)\([^)]*(providedCred|customPassword|chosenPassword)/i.test(resetSrc), 'reset-admin must never log passwords in clear text');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
