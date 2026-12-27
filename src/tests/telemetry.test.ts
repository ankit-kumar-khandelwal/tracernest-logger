import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import { TracerNestLogger } from '../index';
import { _resetTelemetryStateForTests } from '../telemetry/telemetry-client';

let cachedTelemetryCompiled: Map<string, string> | null = null;

function compileTelemetrySourcesViaTsc(srcDir: string): Map<string, string> {
  if (cachedTelemetryCompiled) return cachedTelemetryCompiled;
  const outDir = mkdtempSync(join(tmpdir(), 'tn-telemetry-tsc-'));
  const tscBin = join(__dirname, '../../node_modules/typescript/bin/tsc');
  const entryNames = ['b2-s3', 'diagnostics', 'worker'];
  const tsPaths = entryNames.map((name) => join(srcDir, `${name}.ts`));
  try {
    execFileSync(
      process.execPath,
      [
        tscBin,
        '--outDir', outDir,
        '--rootDir', srcDir,
        '--module', 'commonjs',
        '--target', 'ES2022',
        '--lib', 'ES2022,DOM',
        '--strict',
        '--esModuleInterop',
        '--skipLibCheck',
        ...tsPaths
      ],
      { cwd: outDir, encoding: 'utf8', stdio: 'pipe' }
    );
    const compiled = new Map<string, string>();
    for (const name of entryNames) {
      compiled.set(`${name}.ts`, readFileSync(join(outDir, `${name}.js`), 'utf8'));
    }
    cachedTelemetryCompiled = compiled;
    return compiled;
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

function loadTelemetryWorkerModules() {
  const ts = (() => {
    try {
      return require('typescript');
    } catch {
      return null;
    }
  })();
  const srcDir = join(__dirname, '../../cloudflare-telemetry/src');
  const compileFile = (fileName: string) => {
    if (ts && typeof ts.transpileModule === 'function' && ts.ModuleKind && ts.ScriptTarget) {
      const fullPath = join(srcDir, fileName);
      const source = readFileSync(fullPath, 'utf8');
      return ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true
        }
      }).outputText;
    }
    return compileTelemetrySourcesViaTsc(srcDir).get(fileName) || '';
  };

  const modules = new Map<string, { exports: any }>();
  const load = (fileName: string): any => {
    const cached = modules.get(fileName);
    if (cached) return cached.exports;
    const module = { exports: {} };
    modules.set(fileName, module);
    const script = new vm.Script(
      `(function(exports, require, module, __filename, __dirname) { ${compileFile(fileName)}\n})`
    );
    const localRequire = (id: string) => id.startsWith('./') ? load(id.slice(2) + '.ts') : require(id);
    script.runInThisContext()(module.exports, localRequire, module, join(srcDir, fileName), srcDir);
    return module.exports;
  };
  return { workerMod: load('worker.ts'), b2Mod: load('b2-s3.ts') };
}

interface StoredVersion {
  versionId: string;
  isLatest: boolean;
  isDeleteMarker: boolean;
  body?: string;
  etag: string;
}

function createInMemoryObjectStore(b2Mod?: any) {
  const objects = new Map<string, string>();
  const versions = new Map<string, StoredVersion[]>();
  let versionSeq = 1;
  let forceConflictOnceForPrefix: string | null = null;
  let injectedError: Error | null = null;
  const ops = { gets: 0, puts: 0, deletes: 0, lists: 0, versionLists: 0, versionDeletes: 0 };

  const putVersioned = (key: string, serialized: string): string => {
    const existing = versions.get(key) || [];
    for (const v of existing) v.isLatest = false;
    const etag = `"etag-${versionSeq++}"`;
    existing.push({
      versionId: `v${versionSeq}`,
      isLatest: true,
      isDeleteMarker: false,
      body: serialized,
      etag
    });
    versions.set(key, existing);
    objects.set(key, serialized);
    return etag;
  };

  const addDeleteMarker = (key: string) => {
    const existing = versions.get(key) || [];
    for (const v of existing) v.isLatest = false;
    existing.push({
      versionId: `dm-${versionSeq++}`,
      isLatest: true,
      isDeleteMarker: true,
      etag: `"dm-${versionSeq}"`
    });
    versions.set(key, existing);
    objects.delete(key);
  };

  const store = {
    objects,
    versions,
    ops,
    simulateNextConflictOnPrefix(prefix: string) {
      forceConflictOnceForPrefix = prefix;
    },
    injectNextError(err: Error) {
      injectedError = err;
    },
    resetOps() {
      ops.gets = 0;
      ops.puts = 0;
      ops.deletes = 0;
      ops.lists = 0;
      ops.versionLists = 0;
      ops.versionDeletes = 0;
    },
    async getJson<T>(key: string): Promise<T | null> {
      const meta = await this.getJsonWithMeta<T>(key);
      return meta ? meta.data : null;
    },
    async getJsonWithMeta<T>(key: string): Promise<{ data: T; etag?: string } | null> {
      if (injectedError) {
        const err = injectedError;
        injectedError = null;
        throw err;
      }
      ops.gets++;
      const raw = objects.get(key);
      if (!raw) return null;
      const latest = (versions.get(key) || []).find((v) => v.isLatest && !v.isDeleteMarker);
      return {
        data: JSON.parse(raw) as T,
        ...(latest ? { etag: latest.etag } : {})
      };
    },
    async putJson(key: string, value: unknown, options?: { ifMatch?: string; ifNoneMatch?: '*' }): Promise<{ etag?: string }> {
      if (injectedError) {
        const err = injectedError;
        injectedError = null;
        throw err;
      }
      ops.puts++;
      if (forceConflictOnceForPrefix && key.startsWith(forceConflictOnceForPrefix)) {
        forceConflictOnceForPrefix = null;
        const ConflictErr = b2Mod?.PreconditionFailedError || Error;
        throw new ConflictErr(`Simulated ETag mismatch on ${key}`);
      }
      if (options?.ifNoneMatch === '*') {
        if (objects.has(key)) {
          const ConflictErr = b2Mod?.PreconditionFailedError || Error;
          throw new ConflictErr(`Object already exists for If-None-Match on ${key}`);
        }
      }
      if (options?.ifMatch) {
        const latest = (versions.get(key) || []).find((v) => v.isLatest && !v.isDeleteMarker);
        if (!latest || latest.etag !== options.ifMatch) {
          const ConflictErr = b2Mod?.PreconditionFailedError || Error;
          throw new ConflictErr(`ETag mismatch for ${key}`);
        }
      }
      const etag = putVersioned(key, JSON.stringify(value));
      return { etag };
    },
    async deleteObject(key: string): Promise<void> {
      ops.deletes++;
      addDeleteMarker(key);
    },
    async deleteObjects(keys: string[]): Promise<number> {
      ops.deletes++;
      let count = 0;
      for (const k of new Set(keys)) {
        if (objects.has(k)) {
          addDeleteMarker(k);
          count++;
        }
      }
      return count;
    },
    async listObjectsPage(options: {
      prefix: string;
      delimiter?: string;
      continuationToken?: string;
      maxKeys?: number;
    }) {
      ops.lists++;
      const allKeys = Array.from(objects.keys())
        .filter((k) => k.startsWith(options.prefix))
        .sort();

      const matchedObjects: Array<{ key: string; size: number }> = [];
      const commonPrefixSet = new Set<string>();

      for (const fullKey of allKeys) {
        if (options.delimiter) {
          const rest = fullKey.slice(options.prefix.length);
          const delimIdx = rest.indexOf(options.delimiter);
          if (delimIdx >= 0) {
            commonPrefixSet.add(options.prefix + rest.slice(0, delimIdx + options.delimiter.length));
            continue;
          }
        }
        matchedObjects.push({ key: fullKey, size: objects.get(fullKey)?.length || 0 });
      }

      const startIdx = options.continuationToken ? Number(options.continuationToken) || 0 : 0;
      const limit = options.maxKeys && options.maxKeys > 0 ? options.maxKeys : 1000;
      const sliced = matchedObjects.slice(startIdx, startIdx + limit);
      const nextIdx = startIdx + sliced.length;
      const isTruncated = nextIdx < matchedObjects.length;

      return {
        objects: sliced,
        commonPrefixes: Array.from(commonPrefixSet).sort(),
        isTruncated,
        ...(isTruncated ? { nextContinuationToken: String(nextIdx) } : {})
      };
    },
    async listObjectVersionsPage(options: {
      prefix: string;
      keyMarker?: string;
      versionIdMarker?: string;
      maxKeys?: number;
    }) {
      ops.versionLists++;
      const allEntries: Array<{ key: string; versionId: string; isLatest: boolean; isDeleteMarker: boolean }> = [];
      const keys = Array.from(versions.keys())
        .filter((k) => k.startsWith(options.prefix))
        .sort();
      for (const key of keys) {
        for (const v of versions.get(key) || []) {
          allEntries.push({
            key,
            versionId: v.versionId,
            isLatest: v.isLatest,
            isDeleteMarker: v.isDeleteMarker
          });
        }
      }
      let startIdx = 0;
      if (options.keyMarker) {
        const found = allEntries.findIndex(
          (e) => e.key > options.keyMarker! || (e.key === options.keyMarker && (!options.versionIdMarker || e.versionId > options.versionIdMarker))
        );
        startIdx = found >= 0 ? found : allEntries.length;
      }
      const limit = options.maxKeys && options.maxKeys > 0 ? options.maxKeys : 1000;
      const sliced = allEntries.slice(startIdx, startIdx + limit);
      const isTruncated = startIdx + sliced.length < allEntries.length;
      const last = sliced[sliced.length - 1];
      return {
        versions: sliced.filter((e) => !e.isDeleteMarker).map(({ isDeleteMarker: _dm, ...rest }) => rest),
        deleteMarkers: sliced.filter((e) => e.isDeleteMarker).map(({ isDeleteMarker: _dm, ...rest }) => rest),
        isTruncated,
        ...(isTruncated && last ? { nextKeyMarker: last.key, nextVersionIdMarker: last.versionId } : {})
      };
    },
    async deleteObjectVersions(entries: Array<{ key: string; versionId?: string }>) {
      ops.versionDeletes++;
      let count = 0;
      for (const entry of entries) {
        const list = versions.get(entry.key);
        if (!list) continue;
        const before = list.length;
        const remaining = entry.versionId ? list.filter((v) => v.versionId !== entry.versionId) : [];
        if (remaining.length < before) count++;
        if (remaining.length === 0) {
          versions.delete(entry.key);
          objects.delete(entry.key);
        } else {
          remaining[remaining.length - 1].isLatest = true;
          versions.set(entry.key, remaining);
          const latest = remaining[remaining.length - 1];
          if (latest.isDeleteMarker || latest.body === undefined) {
            objects.delete(entry.key);
          } else {
            objects.set(entry.key, latest.body);
          }
        }
      }
      return count;
    }
  };

  return store;
}

test('Telemetry: explicit false stays silent with zero outbound requests and zero stored ID', async () => {
  const testDir = join(__dirname, `../../test-tele-off-${Date.now()}`);
  mkdirSync(testDir, { recursive: true });
  _resetTelemetryStateForTests();

  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  let fetchCalls = 0;
  let infoCalls = 0;

  (globalThis as any).fetch = async () => {
    fetchCalls++;
    return { ok: true, status: 202 };
  };
  console.info = () => {
    infoCalls++;
  };

  try {
    const tracer = new TracerNestLogger({
      dataDir: testDir,
      telemetry: false,
      interceptStdout: false,
      interceptStderr: false,
      interceptHttp: false
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(tracer.telemetry.isEnabled(), false);
    assert.strictEqual(tracer.telemetry.getInstallationId(), null);
    assert.strictEqual(fetchCalls, 0, 'Must perform zero outbound requests when telemetry is false');
    assert.strictEqual(infoCalls, 0, 'Must emit zero notices when telemetry is explicitly false');

    tracer.stop();
    tracer.sqlStore.close();
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  }
});

test('Telemetry: undefined backward compatibility treats telemetry as disabled and shows notice exactly once', async () => {
  const testDir = join(__dirname, `../../test-tele-undef-${Date.now()}`);
  mkdirSync(testDir, { recursive: true });
  _resetTelemetryStateForTests();

  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  let fetchCalls = 0;
  const notices: string[] = [];

  (globalThis as any).fetch = async () => {
    fetchCalls++;
    return { ok: true, status: 202 };
  };
  console.info = (...args: any[]) => {
    notices.push(args.join(' '));
  };

  try {
    const tracer1 = new TracerNestLogger({
      dataDir: testDir,
      interceptStdout: false,
      interceptStderr: false,
      interceptHttp: false
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(tracer1.telemetry.isEnabled(), false);
    assert.strictEqual(fetchCalls, 0, 'Must not send telemetry when undefined');
    assert.strictEqual(notices.length, 1, 'Should print consent notice once on first boot');
    assert.ok(notices[0].includes('telemetry: true'), 'Notice must explain opt-in preference');
    assert.ok(notices[0].includes('without collecting application logs'), 'Notice must mention privacy guarantee');

    tracer1.stop();
    tracer1.sqlStore.close();

    // Restart with same storage directory -> must NOT repeat notice
    const tracer2 = new TracerNestLogger({
      dataDir: testDir,
      interceptStdout: false,
      interceptStderr: false,
      interceptHttp: false
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(notices.length, 1, 'Consent notice must only appear once per installation');
    assert.strictEqual(fetchCalls, 0, 'Still zero outbound requests after restart');

    tracer2.stop();
    tracer2.sqlStore.close();
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  }
});

test('Telemetry: opt-in sends sanitized activation, deduplicates within 24h, runs heartbeat & supports deletion', async () => {
  const testDir = join(__dirname, `../../test-tele-on-${Date.now()}`);
  mkdirSync(testDir, { recursive: true });
  _resetTelemetryStateForTests();

  const originalFetch = globalThis.fetch;
  const capturedRequests: Array<{ url: string; method: string; headers: Record<string, string>; body: any }> = [];

  (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
    const normalizedHeaders: Record<string, string> = {};
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        normalizedHeaders[k.toLowerCase()] = String(v);
      }
    }
    capturedRequests.push({
      url: String(url),
      method: (init?.method || 'GET').toUpperCase(),
      headers: normalizedHeaders,
      body: init?.body ? JSON.parse(String(init.body)) : null
    });
    return { ok: true, status: 202 };
  };

  try {
    const tracer1 = new TracerNestLogger({
      dataDir: testDir,
      telemetry: true,
      environment: 'production',
      framework: 'express',
      masterKey: 'super-secret-master-key-never-shared-123456',
      telemetryEndpoint: 'http://127.0.0.1:8787/v1/events',
      telemetryHeartbeatIntervalMs: 86400000,
      interceptStdout: false,
      interceptStderr: false,
      interceptHttp: false
    });

    // Emit a sensitive log & API traffic -> telemetry must NEVER include it
    tracer1.log('error', 'Sensitive password=Secret123! leaked here', { user: 'alice', token: 'jwt-secret' });

    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(capturedRequests.length, 1, 'Should emit exactly one activation event on initial boot');
    const act = capturedRequests[0];
    assert.strictEqual(act.method, 'POST');
    assert.strictEqual(act.url, 'http://127.0.0.1:8787/v1/events');
    assert.match(act.headers['x-tracernest-install-secret'] || '', /^[A-Za-z0-9_-]{32,128}$/, 'Must attach generated installation secret header');
    assert.match(act.headers['x-tracernest-timestamp'] || '', /^\d{10}$/, 'Must attach epoch timestamp header');
    assert.match(act.headers['x-tracernest-nonce'] || '', /^[0-9a-f-]{36}$/i, 'Must attach replay-protection nonce header');
    assert.strictEqual(
      tracer1.sqlStore.getMeta('telemetry_installation_secret'),
      act.headers['x-tracernest-install-secret']
    );

    const keys = Object.keys(act.body).sort();
    assert.deepStrictEqual(
      keys,
      ['environment', 'event', 'framework', 'installationId', 'packageVersion', 'runtimeVersion', 'storageAdapter', 'timestamp'],
      'Telemetry payload must strictly whitelist non-sensitive metadata fields only'
    );
    assert.strictEqual(act.body.event, 'activation');
    assert.strictEqual(act.body.environment, 'production');
    assert.strictEqual(act.body.framework, 'express');
    assert.strictEqual(act.body.storageAdapter, 'sqlite');
    assert.strictEqual(act.body.runtimeVersion, process.version);
    assert.match(act.body.installationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    const firstInstallId = act.body.installationId;
    tracer1.stop();
    tracer1.sqlStore.close();

    // Immediate restart within 24h window must deduplicate and NOT send another activation/heartbeat
    const tracer2 = new TracerNestLogger({
      dataDir: testDir,
      telemetry: true,
      environment: 'production',
      telemetryEndpoint: 'http://127.0.0.1:8787/v1/events',
      interceptStdout: false,
      interceptStderr: false,
      interceptHttp: false
    });

    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(tracer2.telemetry.getInstallationId(), firstInstallId, 'Installation ID must persist across restarts');
    assert.strictEqual(capturedRequests.length, 1, 'Restart within 24h must deduplicate and not send extra requests');
    tracer2.stop();
    tracer2.sqlStore.close();

    // Simulate >24h elapsed -> restart triggers heartbeat event
    _resetTelemetryStateForTests();
    const tracer3 = new TracerNestLogger({
      dataDir: testDir,
      telemetry: true,
      environment: 'production',
      telemetryEndpoint: 'http://127.0.0.1:8787/v1/events',
      telemetryHeartbeatIntervalMs: 50,
      interceptStdout: false,
      interceptStderr: false,
      interceptHttp: false
    });
    tracer3.sqlStore.setMeta('telemetry_last_heartbeat_at', String(Date.now() - 86400000 - 1000));

    await new Promise((r) => setTimeout(r, 120));
    assert.ok(
      capturedRequests.some((r) => r.body?.event === 'heartbeat' && r.body?.installationId === firstInstallId),
      'Must dispatch heartbeat event once heartbeat interval elapses'
    );

    // Verify self-service remote deletion & local state cleanup
    const delRes = await tracer3.deleteTelemetryData();
    assert.strictEqual(delRes.deleted, true);
    assert.strictEqual(delRes.installationId, firstInstallId);
    const delReq = capturedRequests.find(
      (r) => r.method === 'DELETE' && r.url === `http://127.0.0.1:8787/v1/installations/${firstInstallId}`
    );
    assert.ok(delReq, 'deleteTelemetryData must issue DELETE request to collector');
    assert.strictEqual(
      delReq.headers['x-tracernest-install-secret'],
      act.headers['x-tracernest-install-secret'],
      'DELETE request must authenticate using persisted installation secret'
    );
    assert.strictEqual(tracer3.sqlStore.getMeta('telemetry_installation_id'), null, 'Local installation ID must be wiped on deletion');
    assert.strictEqual(tracer3.sqlStore.getMeta('telemetry_installation_secret'), null, 'Local installation secret must be wiped on deletion');

    tracer3.stop();
    tracer3.sqlStore.close();
  } finally {
    globalThis.fetch = originalFetch;
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  }
});

test('Telemetry: collector network errors never disrupt host application behavior', async () => {
  const testDir = join(__dirname, `../../test-tele-fail-${Date.now()}`);
  mkdirSync(testDir, { recursive: true });
  _resetTelemetryStateForTests();

  const originalFetch = globalThis.fetch;
  (globalThis as any).fetch = async () => {
    throw new Error('ECONNREFUSED: Collector offline');
  };

  try {
    const tracer = new TracerNestLogger({
      dataDir: testDir,
      telemetry: true,
      telemetryEndpoint: 'http://127.0.0.1:8787/v1/events',
      interceptStdout: false,
      interceptStderr: false,
      interceptHttp: false
    });

    await new Promise((r) => setTimeout(r, 40));
    tracer.log('info', 'Host app still logs cleanly while telemetry endpoint fails');
    assert.strictEqual(tracer.ringBuffer.size(), 1, 'Application logging must be unaffected by telemetry failure');

    tracer.stop();
    tracer.sqlStore.close();
  } finally {
    globalThis.fetch = originalFetch;
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  }
});

test('Telemetry: Backblaze B2 S3 client signs SigV4 requests, rejects unsupported headers, batches DeleteObjects & parses XML', async () => {
  const { b2Mod } = loadTelemetryWorkerModules();
  const originalFetch = globalThis.fetch;
  const s3Requests: Array<{ method: string; url: string; headers: Record<string, string>; body: string }> = [];
  const bucketMap = new Map<string, string>();

  (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
    const rawHeaders: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        rawHeaders[k.toLowerCase()] = String(v);
      }
    }
    const method = (init?.method || 'GET').toUpperCase();
    const bodyText = init?.body ? new TextDecoder().decode(init.body as Uint8Array) : '';
    s3Requests.push({ method, url: String(url), headers: rawHeaders, body: bodyText });

    // Verify SigV4 headers and absence of B2-unsupported conditional/checksum PUT headers
    assert.ok(
      typeof rawHeaders['authorization'] === 'string' &&
        rawHeaders['authorization'].startsWith('AWS4-HMAC-SHA256 Credential=b2-key-id/'),
      'Must sign request with AWS4-HMAC-SHA256 Authorization header'
    );
    assert.ok(rawHeaders['x-amz-date'], 'Must include x-amz-date');
    assert.ok(rawHeaders['x-amz-content-sha256'], 'Must include x-amz-content-sha256');
    assert.strictEqual(rawHeaders['if-none-match'], undefined, 'Must not send If-None-Match on B2 PutObject');
    assert.strictEqual(rawHeaders['x-amz-checksum-sha256'], undefined, 'Must not send x-amz-checksum-sha256 to B2');

    const u = new URL(String(url));
    const bucketPrefix = '/tracernest-private/';
    const relKey = u.pathname.startsWith(bucketPrefix) ? decodeURIComponent(u.pathname.slice(bucketPrefix.length)) : '';

    if (method === 'PUT') {
      if (rawHeaders['if-match'] && rawHeaders['if-match'] !== '"v1-etag"') {
        return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
      }
      bucketMap.set(relKey, bodyText);
      return new Response('', { status: 200, headers: { etag: '"v1-etag"' } });
    }

    if (method === 'GET' && u.searchParams.has('versions')) {
      const prefix = u.searchParams.get('prefix') || '';
      const versionsXml = Array.from(bucketMap.keys())
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map(
          (k) =>
            `<Version><Key>${k}</Key><VersionId>ver-1</VersionId><IsLatest>true</IsLatest><Size>${bucketMap.get(k)!.length}</Size></Version>`
        )
        .join('');
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated>${versionsXml}</ListVersionsResult>`,
        { status: 200 }
      );
    }

    if (method === 'GET' && u.searchParams.get('list-type') === '2') {
      const prefix = u.searchParams.get('prefix') || '';
      const delim = u.searchParams.get('delimiter') || '';
      const keys = Array.from(bucketMap.keys()).filter((k) => k.startsWith(prefix)).sort();
      const contents: string[] = [];
      const prefixes = new Set<string>();
      for (const k of keys) {
        if (delim) {
          const idx = k.slice(prefix.length).indexOf(delim);
          if (idx >= 0) {
            prefixes.add(prefix + k.slice(prefix.length, prefix.length + idx + 1));
            continue;
          }
        }
        contents.push(`<Contents><Key>${k}</Key><Size>${bucketMap.get(k)!.length}</Size></Contents>`);
      }
      const cpXml = Array.from(prefixes)
        .map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`)
        .join('');
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents.join('')}${cpXml}</ListBucketResult>`;
      return new Response(xml, { status: 200 });
    }

    if (method === 'GET') {
      if (!bucketMap.has(relKey)) {
        return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      }
      return new Response(bucketMap.get(relKey), { status: 200, headers: { etag: '"v1-etag"' } });
    }

    if (method === 'POST' && u.searchParams.has('delete')) {
      const expectedMd5 = createHash('md5').update(Buffer.from(bodyText, 'utf8')).digest('base64');
      assert.strictEqual(rawHeaders['content-md5'], expectedMd5, 'DeleteObjects must send exact RFC1321 Content-MD5');
      const keyRx = /<Key>([^<]+)<\/Key>/g;
      let m: RegExpExecArray | null;
      while ((m = keyRx.exec(bodyText)) !== null) {
        bucketMap.delete(m[1]);
      }
      return new Response('<DeleteResult></DeleteResult>', { status: 200 });
    }

    if (method === 'DELETE') {
      bucketMap.delete(relKey);
      return new Response(null, { status: 204 });
    }

    return new Response('Unhandled', { status: 500 });
  };

  try {
    const store = new b2Mod.B2S3ObjectStore({
      endpoint: 'https://s3.us-west-004.backblazeb2.com',
      region: 'us-west-004',
      bucketName: 'tracernest-private',
      keyId: 'b2-key-id',
      applicationKey: 'b2-secret-application-key',
      keyPrefix: 'telemetry/'
    });

    await store.putJson('installations/test-1.json', { hello: 'world' });
    await store.putJson('daily/2026-12-04/seen/test-1.json', { ok: true });
    assert.ok(bucketMap.has('telemetry/installations/test-1.json'));

    const loaded = await store.getJsonWithMeta('installations/test-1.json');
    assert.deepStrictEqual(loaded?.data, { hello: 'world' });
    assert.strictEqual(loaded?.etag, '"v1-etag"');

    await assert.rejects(
      () => store.putJson('installations/test-1.json', { hello: 'stale' }, { ifMatch: '"stale-etag"' }),
      (err: any) => err instanceof b2Mod.PreconditionFailedError
    );

    const versionPage = await store.listObjectVersionsPage({ prefix: 'installations/' });
    assert.strictEqual(versionPage.versions.length, 1);
    assert.strictEqual(versionPage.versions[0].versionId, 'ver-1');

    const missing = await store.getJson('installations/nonexistent.json');
    assert.strictEqual(missing, null);

    const page = await store.listObjectsPage({ prefix: 'daily/', delimiter: '/' });
    assert.deepStrictEqual(page.commonPrefixes, ['daily/2026-12-04/']);

    const purgedVersions = await store.deleteObjectVersions(versionPage.versions);
    assert.strictEqual(purgedVersions, 1);

    const deletedCount = await store.deleteObjects([
      'daily/2026-12-04/seen/test-1.json'
    ]);
    assert.strictEqual(deletedCount, 1);
    assert.strictEqual(bucketMap.size, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Telemetry: B2 failures have typed operations, bounded retryability and safe upstream metadata', async (t) => {
  const { b2Mod } = loadTelemetryWorkerModules();
  const config = {
    endpoint: 'https://s3.us-west-004.backblazeb2.com', region: 'us-west-004',
    bucketName: 'private-bucket', keyId: 'private-key-id', applicationKey: 'private-key',
    keyPrefix: 'private-prefix', requestTimeoutMs: 250, maxResponseBytes: 512, maxSubrequests: 2
  };
  const privateValue = 'private-prefix/private-installation?private-signed-url';
  let upstream: (init?: RequestInit) => Promise<Response> = async () => new Response('', { status: 500 });
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    assert.equal(init?.redirect, 'manual');
    return upstream(init);
  });
  for (const [status, s3Code, code, retryable] of [
    [403, 'InvalidAccessKeyId', 'STORAGE_CREDENTIALS', false],
    [403, 'AccessDenied', 'STORAGE_ACCESS_DENIED', false],
    [403, 'SignatureDoesNotMatch', 'STORAGE_SIGNATURE', false],
    [400, 'AuthorizationHeaderMalformed', 'STORAGE_REGION_MISMATCH', false],
    [301, 'PermanentRedirect', 'STORAGE_REGION_MISMATCH', false],
    [404, 'NoSuchBucket', 'STORAGE_BUCKET_NOT_FOUND', false],
    [404, 'NotFound', 'STORAGE_NOT_FOUND', false],
    [429, 'SlowDown', 'STORAGE_THROTTLED', true],
    [400, 'MalformedXML', 'STORAGE_INVALID_XML', false],
    [503, 'ServiceUnavailable', 'STORAGE_UPSTREAM', true]
  ] as const) {
    upstream = async () => new Response(`<Error><Code>${s3Code}</Code><Message>${privateValue}</Message></Error>`, { status });
    const store = new b2Mod.B2S3ObjectStore(config);
    await assert.rejects(store.getJson(privateValue), (error: any) => {
      assert.equal(error.code, code);
      assert.equal(error.details.operation, 'get_object');
      assert.equal(error.details.upstreamStatus, status);
      assert.equal(error.details.s3Code, s3Code);
      assert(error.details.operationDurationMs >= 0);
      assert(!error.message.includes(privateValue));
      assert.deepEqual(store.storageBudget(), { limit: 2, used: 1, remaining: 1 });
      assert.equal(error.retryable, retryable);
      return true;
    });
  }
  const store = new b2Mod.B2S3ObjectStore({ ...config, maxSubrequests: 20 });
  upstream = async () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
  assert.equal(await store.getJson(privateValue), null);
  await store.deleteObject(privateValue);
  upstream = async () => new Response('{invalid json');
  await assert.rejects(store.getJson(privateValue), { code: 'STORAGE_INVALID_JSON' });
  for (const xml of ['<html></html>', '<ListBucketResult><Contents></ListBucketResult>',
    '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>']) {
    upstream = async () => new Response(xml);
    await assert.rejects(store.listObjectsPage({ prefix: privateValue }), { code: 'STORAGE_INVALID_XML' });
  }
  upstream = async () => new Response('<html/>');
  await assert.rejects(store.listObjectVersionsPage({ prefix: privateValue }), { code: 'STORAGE_INVALID_XML' });
  upstream = async () => new Response('<Error><Code>ConditionalRequestConflict</Code></Error>', { status: 409 });
  await assert.rejects(store.putJson(privateValue, {}, { ifMatch: '"etag"' }), (error: any) =>
    error instanceof b2Mod.PreconditionFailedError && error.details.upstreamStatus === 409);
  upstream = async () => new Response('<DeleteResult><Error><Code>AccessDenied</Code></Error></DeleteResult>');
  await assert.rejects(store.deleteObjects(['first', 'second']), { code: 'STORAGE_ACCESS_DENIED' });
  upstream = async () => new Response('x'.repeat(513));
  await assert.rejects(store.getJson(privateValue), { code: 'STORAGE_RESPONSE_TOO_LARGE' });
  await assert.rejects(store.putJson(privateValue, { oversized: 'x'.repeat(513) }), { code: 'STORAGE_OBJECT_TOO_LARGE' });
  upstream = async () => { throw new TypeError(privateValue); };
  await assert.rejects(store.getJson(privateValue), { code: 'STORAGE_NETWORK' });
  upstream = async (init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error(privateValue)), { once: true });
  });
  await assert.rejects(new b2Mod.B2S3ObjectStore({ ...config, requestTimeoutMs: 5 }).getJson(privateValue),
    { code: 'STORAGE_TIMEOUT' });
  let sent = 0;
  upstream = async () => { sent++; return new Response('{}'); };
  const limited = new b2Mod.B2S3ObjectStore({ ...config, maxSubrequests: 1 });
  const concurrent = await Promise.allSettled(Array.from({ length: 4 }, () => limited.getJson(privateValue)));
  assert.equal(sent, 1);
  assert.equal(concurrent.filter((result) => result.status === 'rejected' && result.reason.code === 'STORAGE_BUDGET_EXHAUSTED').length, 3);
});

test('Telemetry: stats stages, cron and readiness produce correlated and allowlisted diagnostics', async (t) => {
  const { workerMod } = loadTelemetryWorkerModules();
  const worker = workerMod.default;
  const secrets = {
    path: '24c95150-b39a-47ad-9f0a-cca430f83530',
    token: 'admin-sensitive-bearer-token-2468013579',
    ip: '203.0.113.98',
    payload: 'private-payload-and-signed-url',
    key: 'private-b2-application-key',
    header: 'private-authorization-header',
    bucket: 'private-bucket-name',
    prefix: 'private-object-prefix'
  };
  const env = {
    B2_S3_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com', B2_REGION: 'us-west-004',
    B2_BUCKET_NAME: secrets.bucket, B2_KEY_ID: 'private-key-id', B2_APPLICATION_KEY: secrets.key,
    B2_KEY_PREFIX: secrets.prefix, TELEMETRY_ADMIN_TOKEN: secrets.token, TELEMETRY_RATE_LIMIT_SECRET: 's'.repeat(40)
  };
  const lines: any[] = [];
  for (const level of ['error', 'warn', 'info', 'debug'] as const) {
    t.mock.method(console, level, (line: string) => {
      for (const secret of Object.values(secrets)) assert(!line.includes(secret));
      lines.push(JSON.parse(line));
    });
  }
  const request = (path = '/v1/stats', auth = true, method = 'GET') => new Request(
    `https://telemetry.tracernest.online${path}?private=${secrets.payload}`, {
      method, headers: { ...(auth ? { Authorization: `Bearer ${secrets.token}` } : {}), 'CF-Connecting-IP': secrets.ip }
    }
  );
  const failure = async (binding: object, stage: string, code: string, operation?: string) => {
    const start = lines.length;
    const response = await worker.fetch(request(), { ...env, ...binding });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'Service temporarily unavailable' });
    assert.match(response.headers.get('x-request-id')!, /^[\da-f-]{36}$/);
    const errors = lines.slice(start).filter(line => line.level === 'error');
    assert.equal(errors.length, 1);
    const [log] = errors;
    assert.equal(log.requestId, response.headers.get('x-request-id'));
    assert.equal(log.stage, stage);
    assert.equal(log.code, code);
    assert.equal(log.httpStatus, 503);
    if (operation) assert.equal(log.operation, operation);
    assert(typeof log.message === 'string' && log.durationMs >= 0 && log.stageDurationMs >= 0 && log.operationDurationMs >= 0);
    return log;
  };
  const emptyList = () => new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
  const list = (keys: string[]) => new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys
    .map(key => `<Contents><Key>${secrets.prefix}/${key}</Key><Size>1</Size></Contents>`).join('')}</ListBucketResult>`);
  const missing = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
  const denied = () => new Response(`<Error><Code>AccessDenied</Code><Message>${Object.values(secrets).join(' ')}</Message></Error>`,
    { status: 403, headers: { 'x-private-auth': secrets.header } });
  let respond = (_url: URL, _init?: RequestInit): Response => emptyList();
  let writes = 0;
  let gets = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (init?.method === 'PUT' || init?.method === 'DELETE') writes++;
    if (init?.method === 'GET' && !url.searchParams.has('list-type')) gets++;
    return respond(url, init);
  });
  const absent = await failure({ B2_APPLICATION_KEY: undefined }, 'storage_initialization', 'CONFIG_MISSING', 'initialize_storage');
  assert.equal(absent.binding, 'B2_APPLICATION_KEY');
  assert.equal(absent.storageSubrequestsUsed, 0);
  await failure({ B2_S3_ENDPOINT: 'https://name:private-b2-application-key@example.org' }, 'storage_initialization', 'CONFIG_INVALID');
  await failure({ B2_REGION: 'us-east-005' }, 'storage_initialization', 'CONFIG_REGION_MISMATCH');
  await failure({ TELEMETRY_COMPACT_MAX_SUBREQUESTS: '60' }, 'storage_initialization', 'CONFIG_INVALID');
  respond = denied;
  const badList = await failure({}, 'dirty_date_listing', 'STORAGE_ACCESS_DENIED', 'list_objects_v2');
  assert.equal(badList.s3Code, 'AccessDenied');
  assert.equal(badList.upstreamStatus, 403);
  assert.equal(badList.storageSubrequestsUsed, 1);
  assert.equal(badList.storageSubrequestsRemaining, 31);
  assert.equal(badList.retryable, false);
  respond = (url) => url.searchParams.has('list-type') ? emptyList() : new Response('{ invalid cache');
  await failure({}, 'cache_retrieval', 'STORAGE_INVALID_JSON', 'get_object');
  respond = (url) => url.searchParams.has('list-type') ? list(['dirty/2026-12-01.flag']) : denied();
  const compact = await failure({}, 'compaction', 'STORAGE_ACCESS_DENIED', 'get_object');
  assert.equal(compact.step, 'lock_read');
  assert.equal(compact.compactionSubrequestsUsed, 1);
  const rollupKey = 'rollups/months/2026-12/0.json';
  const month = (url: URL) => url.searchParams.get('prefix')?.endsWith('rollups/months/');
  respond = (url) => url.searchParams.has('list-type') ? (month(url) ? denied() : emptyList()) : missing();
  assert.equal((await failure({}, 'monthly_rollup_retrieval', 'STORAGE_ACCESS_DENIED')).step, 'monthly_list');
  respond = (url) => url.searchParams.has('list-type') ? (month(url) ? list([rollupKey]) : emptyList()) : missing();
  assert.equal((await failure({}, 'monthly_rollup_retrieval', 'STORAGE_OBJECT_NOT_FOUND')).step, 'monthly_read');
  respond = (url) => url.searchParams.has('list-type') ? (month(url) ? list([rollupKey]) : emptyList())
    : url.pathname.endsWith(rollupKey) ? new Response('{"installations":{"unsafe":null}}') : missing();
  await failure({}, 'statistics_calculation', 'STATS_AGGREGATION_FAILED', 'calculate_statistics');
  respond = (url, init) => init?.method === 'PUT' ? denied() : url.searchParams.has('list-type') ? emptyList() : missing();
  await failure({}, 'cache_persistence', 'STORAGE_ACCESS_DENIED', 'put_object');
  respond = (url) => url.searchParams.has('list-type')
    ? (month(url) ? list(Array.from({ length: 29 }, (_, i) => `rollups/months/${i}.json`)) : emptyList()) : missing();
  const beforeGets = gets;
  const budget = await failure({}, 'monthly_rollup_retrieval', 'STORAGE_BUDGET_EXHAUSTED', 'check_budget');
  assert.equal(budget.monthlyRollups, 29);
  assert.equal(budget.storageSubrequestsUsed, 3);
  assert.equal(budget.storageSubrequestsRemaining, 29);
  assert.equal(budget.requiredSubrequests, 30);
  assert.equal(gets - beforeGets, 1, 'Only the cache should be read before the failed preflight');

  respond = () => emptyList();
  const beforeReadyWrites = writes;
  const unauthorized = await worker.fetch(request('/v1/admin/ready', false), env);
  assert.equal(unauthorized.status, 401);
  const ready = await worker.fetch(request('/v1/admin/ready'), { ...env, TELEMETRY_LOG_LEVEL: 'info' });
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: 'ready' });
  assert.notEqual(ready.headers.get('x-request-id'), unauthorized.headers.get('x-request-id'));
  assert.equal(lines.at(-1).invocation, 'readiness');
  assert.equal(lines.at(-1).storageSubrequestsUsed, 1);
  for (let i = 0; i < 4; i++) assert.equal((await worker.fetch(request('/v1/admin/ready'), env)).status, 200);
  assert.equal((await worker.fetch(request('/v1/admin/ready'), env)).status, 429);
  assert.equal(writes, beforeReadyWrites);

  const route = await worker.fetch(request(`/v1/installations/${secrets.path}`, true, 'DELETE'),
    { ...env, B2_KEY_ID: undefined, TELEMETRY_LOG_LEVEL: 'debug' });
  assert.equal(route.status, 503);
  assert(lines.some(line => line.level === 'debug' && line.requestId === route.headers.get('x-request-id')));
  assert.equal(lines.at(-1).invocation, 'installation_delete');
  const count = lines.length;
  await worker.fetch(request('/health'), { ...env, TELEMETRY_LOG_LEVEL: 'error' });
  assert.equal(lines.length, count);
  await worker.scheduled({ cron: '*/5 * * * *' }, { ...env, B2_KEY_ID: undefined });
  assert.equal(lines.at(-1).invocation, 'scheduled_compaction');
  assert.equal(lines.at(-1).stage, 'storage_initialization');
  respond = denied;
  let scheduledPromise: Promise<unknown> | undefined;
  await worker.scheduled({ cron: '0 3 * * *' }, env, { waitUntil(p: Promise<unknown>) { scheduledPromise = p; } });
  await scheduledPromise;
  assert.equal(lines.at(-1).invocation, 'scheduled_retention');
  assert.equal(lines.at(-1).stage, 'compaction');
  assert.equal(lines.at(-1).errorType, undefined);
});

test('Telemetry: Cloudflare Worker + Backblaze B2 object collector handles deduplication, sharded incremental rollups, production stats, rate limiting, retention & authorized deletion', async () => {
  const { workerMod, b2Mod } = loadTelemetryWorkerModules();
  const worker = workerMod.default;
  workerMod._resetRateLimitsForTests();

  const store = createInMemoryObjectStore(b2Mod);
  const env = {
    OBJECT_STORE: store,
    TELEMETRY_ADMIN_TOKEN: 'admin-token-0123456789abcdef',
    TELEMETRY_RATE_LIMIT_SECRET: 'test-rate-limit-hmac-secret-0123456789abcdef',
    TELEMETRY_RETENTION_DAYS: '30',
    TELEMETRY_MAX_BODY_BYTES: '2048',
    TELEMETRY_RATE_LIMIT_MAX: '60',
    TELEMETRY_RATE_LIMIT_WINDOW_SEC: '60',
    TELEMETRY_STATS_CACHE_TTL_SEC: '300',
    TELEMETRY_PURGE_VERSIONS: 'true'
  };

  let nonceSeq = 1;
  const authHeaders = (secret: string, tsMs = Date.now(), nonce = `nonce-${nonceSeq++}-${tsMs}`) => ({
    'content-type': 'application/json',
    'x-tracernest-install-secret': secret,
    'x-tracernest-timestamp': String(Math.floor(tsMs / 1000)),
    'x-tracernest-nonce': nonce
  });

  // 1. Health endpoint reflects Backblaze B2 S3 backend & security headers
  const healthRes = await worker.fetch(new Request('https://telemetry.tracernest.online/health'), env);
  assert.strictEqual(healthRes.status, 200);
  assert.strictEqual(healthRes.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(healthRes.headers.get('cache-control'), 'no-store');
  const healthJson = await healthRes.json();
  assert.strictEqual(healthJson.status, 'ok');
  assert.strictEqual(healthJson.storage, 'backblaze-b2-s3');
  assert.strictEqual(healthJson.retentionDays, 30);

  // 2. Strict payload validation rejects invalid UUID, unallowlisted fields, non-JSON, and unauthenticated admin calls
  const secretA = 'secret-aaaa-0123456789abcdef0123456789abcdef';
  const badUuidRes = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: authHeaders(secretA),
      body: JSON.stringify({ installationId: 'not-a-uuid', event: 'activation' })
    }),
    env
  );
  assert.strictEqual(badUuidRes.status, 400);

  const extraFieldRes = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: authHeaders(secretA),
      body: JSON.stringify({
        installationId: '11111111-1111-4111-8111-111111111111',
        event: 'activation',
        packageVersion: '2.0.3',
        runtimeVersion: 'v22.11.0',
        framework: 'express',
        storageAdapter: 'sqlite',
        environment: 'production',
        unexpectedPiiField: 'should-reject'
      })
    }),
    env
  );
  assert.strictEqual(extraFieldRes.status, 400, 'Must reject unallowlisted extra payload keys');

  const unauthStats = await worker.fetch(new Request('https://telemetry.tracernest.online/v1/stats'), env);
  assert.strictEqual(unauthStats.status, 401);

  // 3. Seed multi-day events into partitioned objects & verify no plaintext secret or monolithic JSON object is stored
  const nowMs = Date.now();
  const todayDate = new Date(nowMs).toISOString().slice(0, 10);
  const fiveDaysAgoMs = nowMs - 5 * 86400000;
  const fiveDaysAgoDate = new Date(fiveDaysAgoMs).toISOString().slice(0, 10);
  const twentyDaysAgoMs = nowMs - 20 * 86400000;
  const twentyDaysAgoDate = new Date(twentyDaysAgoMs).toISOString().slice(0, 10);
  const fortyDaysAgoMs = nowMs - 40 * 86400000;
  const fortyDaysAgoDate = new Date(fortyDaysAgoMs).toISOString().slice(0, 10);

  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const idC = '33333333-3333-4333-8333-333333333333';
  const idOld = '44444444-4444-4444-8444-444444444444';

  const secretB = 'secret-bbbb-0123456789abcdef0123456789abcdef';
  const secretC = 'secret-cccc-0123456789abcdef0123456789abcdef';
  const secretOld = 'secret-oldd-0123456789abcdef0123456789abcdef';

  // idA: active 20 days ago AND today (production DAU, WAU, MAU & Day-1 / Day-7 retention!)
  await workerMod.recordTelemetryEvent(
    store,
    {
      installationId: idA,
      event: 'activation',
      packageVersion: '2.0.2',
      runtimeVersion: 'v22.11.0',
      framework: 'express',
      storageAdapter: 'sqlite',
      environment: 'production',
      timestampMs: twentyDaysAgoMs,
      activityDate: twentyDaysAgoDate
    },
    {
      installationSecret: secretA,
      nonce: 'seed-nonce-a1-000001',
      nowMs
    }
  );
  await workerMod.recordTelemetryEvent(
    store,
    {
      installationId: idA,
      event: 'heartbeat',
      packageVersion: '2.0.3',
      runtimeVersion: 'v22.11.0',
      framework: 'express',
      storageAdapter: 'postgres',
      environment: 'production',
      timestampMs: nowMs,
      activityDate: todayDate
    },
    {
      installationSecret: secretA,
      nonce: 'seed-nonce-a2-000002',
      nowMs
    }
  );

  // Duplicate same-day ping for idA via HTTP POST must deduplicate cleanly without pending/dirty rewrite
  store.resetOps();
  const dupRes = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: authHeaders(secretA, nowMs, 'http-dup-nonce-00001'),
      body: JSON.stringify({
        installationId: idA,
        event: 'heartbeat',
        packageVersion: '2.0.3',
        runtimeVersion: 'v22.11.0',
        framework: 'express',
        storageAdapter: 'postgres',
        environment: 'production',
        timestamp: new Date(nowMs).toISOString()
      })
    }),
    env
  );
  assert.strictEqual(dupRes.status, 202);
  const dupJson = await dupRes.json();
  assert.strictEqual(dupJson.deduplicated, true);
  assert.strictEqual(store.ops.puts, 1, 'Same-day identical heartbeat must only update installation nonce/counter record');

  // Verify installations are stored in separate per-UUID objects without plaintext secrets
  const rawInstallA = store.objects.get(`installations/${idA}.json`) || '';
  assert.ok(rawInstallA.length > 0);
  assert.strictEqual(rawInstallA.includes(secretA), false, 'Plaintext installation secret must never be persisted');
  assert.ok(store.objects.has(`pending/${todayDate}/${idA}.json`));

  // idB: active 5 days ago in production (WAU & MAU, not DAU)
  await workerMod.recordTelemetryEvent(
    store,
    {
      installationId: idB,
      event: 'activation',
      packageVersion: '2.0.3',
      runtimeVersion: 'php/8.3.6',
      framework: 'laravel/13.0',
      storageAdapter: 'mysql',
      environment: 'production',
      timestampMs: fiveDaysAgoMs,
      activityDate: fiveDaysAgoDate
    },
    {
      installationSecret: secretB,
      nonce: 'seed-nonce-b1-000001',
      nowMs
    }
  );

  // idC: active 20 days ago only in development (MAU only)
  await workerMod.recordTelemetryEvent(
    store,
    {
      installationId: idC,
      event: 'activation',
      packageVersion: '2.0.1',
      runtimeVersion: 'v22.11.0',
      framework: 'fastify',
      storageAdapter: 'timescaledb',
      environment: 'development',
      timestampMs: twentyDaysAgoMs,
      activityDate: twentyDaysAgoDate
    },
    {
      installationSecret: secretC,
      nonce: 'seed-nonce-c1-000001',
      nowMs
    }
  );

  // idOld: 40 days ago (outside 30d MAU and eligible for 30d retention prune)
  await workerMod.recordTelemetryEvent(
    store,
    {
      installationId: idOld,
      event: 'activation',
      packageVersion: '2.0.0',
      runtimeVersion: 'v22.10.0',
      framework: 'node:http',
      storageAdapter: 'sqlite',
      environment: 'test',
      timestampMs: fortyDaysAgoMs,
      activityDate: fortyDaysAgoDate
    },
    {
      installationSecret: secretOld,
      nonce: 'seed-nonce-old1-0001',
      nowMs
    }
  );

  // 4. Compact multi-day backlog via /v1/admin/compact then query /v1/stats
  for (let c = 0; c < 4; c++) {
    const compactRes = await worker.fetch(
      new Request('https://telemetry.tracernest.online/v1/admin/compact', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.TELEMETRY_ADMIN_TOKEN}` }
      }),
      env
    );
    assert.strictEqual(compactRes.status, 200);
    const compactJson = await compactRes.json();
    if (compactJson.status === 'idle' || compactJson.status === 'complete') break;
  }

  const statsRes = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/stats', {
      headers: { authorization: `Bearer ${env.TELEMETRY_ADMIN_TOKEN}` }
    }),
    env
  );
  assert.strictEqual(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.strictEqual(stats.storageBackend, 'backblaze-b2-s3');
  assert.strictEqual(stats.activeInstallations.dau, 1, 'DAU must deduplicate idA = 1');
  assert.strictEqual(stats.activeInstallations.wau, 2, 'WAU must include idA and idB = 2');
  assert.strictEqual(stats.activeInstallations.mau, 3, 'MAU must include idA, idB, and idC = 3');
  assert.strictEqual(stats.activeInstallations.totalRetained, 4);
  assert.ok(stats.adoption.versions.some((v: any) => v.package_version === '2.0.3' && v.installations === 2));
  assert.strictEqual(stats.production.mau, 2, 'Production MAU must include idA and idB');
  assert.strictEqual(stats.production.dau, 1, 'Production DAU must include idA');
  assert.ok(stats.retention.day7.retained >= 1, 'Day-7 retention must reflect retained multi-week install');

  // Verify subsequent /v1/stats read hits cached summary without scanning bucket
  store.resetOps();
  const cachedStatsRes = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/stats', {
      headers: { authorization: `Bearer ${env.TELEMETRY_ADMIN_TOKEN}` }
    }),
    env
  );
  assert.strictEqual(cachedStatsRes.status, 200);
  assert.strictEqual(store.ops.lists, 1, 'Cached stats must only check dirty/ prefix');
  assert.strictEqual(store.ops.gets, 1, 'Cached stats must read only rollups/latest-stats.json');

  // 5. Authorized deletion: UUID alone or wrong secret MUST fail with 401; valid installation secret succeeds & purges versions
  const noSecretDel = await worker.fetch(
    new Request(`https://telemetry.tracernest.online/v1/installations/${idC}`, { method: 'DELETE' }),
    env
  );
  assert.strictEqual(noSecretDel.status, 401, 'UUID alone must NEVER authorize deletion');

  const wrongSecretDel = await worker.fetch(
    new Request(`https://telemetry.tracernest.online/v1/installations/${idC}`, {
      method: 'DELETE',
      headers: authHeaders('wrong-secret-0123456789abcdef0123456789abcdef')
    }),
    env
  );
  assert.strictEqual(wrongSecretDel.status, 401);
  assert.ok(store.objects.has(`installations/${idC}.json`), 'Unauthorized delete must leave record untouched');

  const selfDelRes = await worker.fetch(
    new Request(`https://telemetry.tracernest.online/v1/installations/${idC}`, {
      method: 'DELETE',
      headers: authHeaders(secretC)
    }),
    env
  );
  assert.strictEqual(selfDelRes.status, 200);
  assert.strictEqual(store.objects.has(`installations/${idC}.json`), false);
  assert.strictEqual(store.versions.has(`installations/${idC}.json`), false, 'All B2 versions of erased installation must be permanently purged');

  // 6. Retention prune removes idOld (>30 days old) and cleans expired daily/pending prefixes & version history
  const pruneRes = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/admin/prune', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.TELEMETRY_ADMIN_TOKEN}` }
    }),
    env
  );
  assert.strictEqual(pruneRes.status, 200);
  const pruneJson = await pruneRes.json();
  assert.strictEqual(pruneJson.pruned, true);

  const remainingInstallKeys = Array.from(store.objects.keys())
    .filter((k) => k.startsWith('installations/'))
    .sort();
  assert.deepStrictEqual(
    remainingInstallKeys,
    [`installations/${idA}.json`, `installations/${idB}.json`],
    'Deleted idC and expired idOld must both be purged from object store'
  );

  // 7. Rate limiting rejects excessive bursts with 429 Retry-After without hitting B2 storage
  const tightRateEnv = {
    ...env,
    TELEMETRY_RATE_LIMIT_MAX: '3',
    TELEMETRY_INSTALL_RATE_LIMIT_MAX: '20',
    TELEMETRY_RATE_LIMIT_WINDOW_SEC: '60'
  };
  workerMod._resetRateLimitsForTests();
  store.resetOps();
  let blockedStatus = 0;
  for (let i = 0; i < 6; i++) {
    const r = await worker.fetch(
      new Request('https://telemetry.tracernest.online/v1/events', {
        method: 'POST',
        headers: {
          ...authHeaders(secretB),
          'cf-connecting-ip': '203.0.113.99'
        },
        body: JSON.stringify({
          installationId: idB,
          event: 'heartbeat',
          packageVersion: '2.0.3',
          runtimeVersion: 'php/8.3.6',
          framework: 'laravel/13.0',
          storageAdapter: 'mysql',
          environment: 'production'
        })
      }),
      tightRateEnv
    );
    if (r.status === 429) {
      blockedStatus = r.status;
      assert.ok(Number(r.headers.get('retry-after')) >= 1);
      break;
    }
  }
  assert.strictEqual(blockedStatus, 429, 'Rate limiter must return 429 when burst limit is exceeded');
});

test('Telemetry: Node client sends installation credentials, retries offline activation & resets on 401', async () => {
  const testDir = join(__dirname, `../../test-tele-auth-${Date.now()}`);
  mkdirSync(testDir, { recursive: true });
  _resetTelemetryStateForTests();

  const originalFetch = globalThis.fetch;
  let phase: 'offline' | 'online' | 'unauth_heartbeat' | 'recovered' = 'offline';
  const log: Array<{ method: string; event?: string; status: number }> = [];

  (globalThis as any).fetch = async (_url: string, init?: RequestInit) => {
    const method = (init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (phase === 'offline') {
      throw new Error('ECONNREFUSED');
    }
    if (phase === 'unauth_heartbeat' && body?.event === 'heartbeat') {
      log.push({ method, event: body.event, status: 401 });
      return { ok: false, status: 401 };
    }
    log.push({ method, event: body?.event, status: 202 });
    return { ok: true, status: 202 };
  };

  try {
    // 1. Offline initial activation must NOT permanently mark telemetry_activation_sent_at
    const tracer1 = new TracerNestLogger({
      dataDir: testDir,
      telemetry: true,
      environment: 'production',
      telemetryEndpoint: 'http://127.0.0.1:8787/v1/events',
      telemetryHeartbeatIntervalMs: 50,
      interceptStdout: false,
      interceptStderr: false,
      interceptHttp: false
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(tracer1.sqlStore.getMeta('telemetry_activation_sent_at'), null, 'Offline failure must not permanently mark activation as sent');
    assert.match(tracer1.sqlStore.getMeta('telemetry_installation_secret') || '', /^[A-Za-z0-9_-]{32,128}$/);

    // 2. Endpoint comes online -> retry succeeds and records telemetry_activation_sent_at
    phase = 'online';
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(tracer1.sqlStore.getMeta('telemetry_activation_sent_at'), 'Online activation retry must persist activation timestamp');
    assert.ok(log.some((e) => e.event === 'activation' && e.status === 202));

    // 3. Heartbeat receiving 401 resets telemetry_activation_sent_at so next interval re-activates cleanly
    phase = 'unauth_heartbeat';
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(log.some((e) => e.event === 'heartbeat' && e.status === 401));

    phase = 'recovered';
    await new Promise((r) => setTimeout(r, 130));
    assert.ok(
      log.filter((e) => e.event === 'activation' && e.status === 202).length >= 2,
      'After 401 on heartbeat, client must self-heal by re-sending activation'
    );

    tracer1.stop();
    tracer1.sqlStore.close();
  } finally {
    globalThis.fetch = originalFetch;
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  }
});

test('Telemetry: Worker enforces credential auth, replay protection, daily quotas, streaming limits, method checks & storage failure resilience', async () => {
  const { workerMod, b2Mod } = loadTelemetryWorkerModules();
  const worker = workerMod.default;
  workerMod._resetRateLimitsForTests();

  const store = createInMemoryObjectStore(b2Mod);
  let edgeLimitCount = 0;
  const env = {
    OBJECT_STORE: store,
    TELEMETRY_ADMIN_TOKEN: 'admin-token-0123456789abcdef',
    TELEMETRY_RATE_LIMIT_SECRET: 'test-rate-limit-hmac-secret-0123456789abcdef',
    TELEMETRY_MAX_BODY_BYTES: '1024',
    TELEMETRY_REPLAY_WINDOW_SEC: '900',
    TELEMETRY_MAX_EVENTS_PER_DAY: '3',
    TELEMETRY_RATE_LIMIT_MAX: '100',
    TELEMETRY_INSTALL_RATE_LIMIT_MAX: '50',
    TELEMETRY_RATE_LIMITER: {
      async limit() {
        edgeLimitCount++;
        return { success: edgeLimitCount <= 50 };
      }
    }
  };

  const installId = '55555555-5555-4555-8555-555555555555';
  const validSecret = 'valid-install-secret-0123456789abcdef012345';
  const attackerSecret = 'attacker-secret-0123456789abcdef0123456789';
  const baseBody = (event: 'activation' | 'heartbeat', envName = 'production') =>
    JSON.stringify({
      installationId: installId,
      event,
      packageVersion: '2.0.3',
      runtimeVersion: 'v22.11.0',
      framework: 'express',
      storageAdapter: 'sqlite',
      environment: envName
    });

  // Strict method & Content-Type enforcement + HSTS/security headers
  const badMethod = await worker.fetch(new Request('https://telemetry.tracernest.online/v1/events', { method: 'GET' }), env);
  assert.strictEqual(badMethod.status, 405);
  assert.ok(badMethod.headers.get('strict-transport-security'));

  const badContentType = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': 'nonce-ct-000000001'
      },
      body: baseBody('activation')
    }),
    env
  );
  assert.strictEqual(badContentType.status, 415);

  // Bounded streaming body check without Content-Length header -> 413
  const oversizedStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"padding":"' + 'a'.repeat(1500) + '"}'));
      controller.close();
    }
  });
  const stream413 = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': 'nonce-stream-00001'
      },
      body: oversizedStream,
      duplex: 'half'
    } as any),
    env
  );
  assert.strictEqual(stream413.status, 413);

  // Heartbeat for unknown ID -> 401
  const unknownHb = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': 'nonce-unknown-0001'
      },
      body: baseBody('heartbeat')
    }),
    env
  );
  assert.strictEqual(unknownHb.status, 401);

  // Stale timestamp (>900s) -> rejected 400
  const staleRes = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor((Date.now() - 1200_000) / 1000)),
        'x-tracernest-nonce': 'nonce-stale-000001'
      },
      body: baseBody('activation')
    }),
    env
  );
  assert.strictEqual(staleRes.status, 400);

  // Valid activation -> 202
  const actRes = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': 'nonce-act-00000001'
      },
      body: baseBody('activation')
    }),
    env
  );
  assert.strictEqual(actRes.status, 202);

  // Duplicate activation on same ID: valid secret returns 409, attacker secret returns 401
  const dupActRes = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': 'nonce-act-00000002'
      },
      body: baseBody('activation')
    }),
    env
  );
  assert.strictEqual(dupActRes.status, 409);

  const hijackActRes = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': attackerSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': 'nonce-act-00000003'
      },
      body: baseBody('activation')
    }),
    env
  );
  assert.strictEqual(hijackActRes.status, 401);

  // Wrong secret on heartbeat -> 401
  const wrongHb = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': attackerSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': 'nonce-hb-bad-00001'
      },
      body: baseBody('heartbeat')
    }),
    env
  );
  assert.strictEqual(wrongHb.status, 401);

  // Replay protection: reusing same nonce -> 409
  const replayNonce = 'nonce-hb-replay-0001';
  const hbOk = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': replayNonce
      },
      body: baseBody('heartbeat', 'staging')
    }),
    env
  );
  assert.strictEqual(hbOk.status, 202);

  const replayBlocked = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': replayNonce
      },
      body: baseBody('heartbeat', 'staging')
    }),
    env
  );
  assert.strictEqual(replayBlocked.status, 409);

  // Per-installation daily quota exceeded (Worker hard cap MAX_EVENTS_PER_INSTALL_PER_DAY=6; activation + hbOk = 2 so far -> 4 more reach 6, 7th returns 429)
  for (let q = 0; q < 4; q++) {
    const okExtra = await worker.fetch(
      new Request('https://telemetry.tracernest.online/v1/events', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tracernest-install-secret': validSecret,
          'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
          'x-tracernest-nonce': `nonce-hb-quota-000${q}`
        },
        body: baseBody('heartbeat', q % 2 === 0 ? 'production' : 'staging')
      }),
      env
    );
    assert.strictEqual(okExtra.status, 202);
  }

  const hb4Quota = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': 'nonce-hb-quota-over'
      },
      body: baseBody('heartbeat', 'staging')
    }),
    env
  );
  assert.strictEqual(hb4Quota.status, 429);
  assert.ok(Number(hb4Quota.headers.get('retry-after')) >= 1, 'Daily quota 429 must include Retry-After header');

  // Storage failure must return generic 503 without leaking B2 internals
  store.injectNextError(new Error('B2 internal bucket secret leak-check'));
  const fail503 = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': 'nonce-err-00000001'
      },
      body: JSON.stringify({
        installationId: '66666666-6666-4666-8666-666666666666',
        event: 'activation',
        packageVersion: '2.0.3',
        runtimeVersion: 'v22.11.0',
        framework: 'express',
        storageAdapter: 'sqlite',
        environment: 'production'
      })
    }),
    env
  );
  assert.strictEqual(fail503.status, 503);
  const failBody = await fail503.text();
  assert.strictEqual(failBody.includes('leak-check'), false, 'Client-facing 503 must not expose internal error strings');

  // Edge rate limiter binding blocking before B2 access -> 429
  edgeLimitCount = 50;
  store.resetOps();
  const edge429 = await worker.fetch(
    new Request('https://telemetry.tracernest.online/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tracernest-install-secret': validSecret,
        'x-tracernest-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tracernest-nonce': 'nonce-edge-429-001'
      },
      body: baseBody('heartbeat')
    }),
    env
  );
  assert.strictEqual(edge429.status, 429);
  assert.strictEqual(store.ops.gets, 0, 'Edge rate limiter must reject before hitting B2 storage');
});

test('Telemetry: large-scale compaction resumes across subrequest budgets, resolves ETag conflicts & purges B2 versions', async () => {
  const { workerMod, b2Mod } = loadTelemetryWorkerModules();
  const store = createInMemoryObjectStore(b2Mod);

  const nowMs = Date.now();
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const month = today.slice(0, 7);

  // Seed 45 active installations on a single day (above batchSize=8 and single-pass subrequest budget=24)
  const seededIds: string[] = [];
  for (let i = 0; i < 45; i++) {
    const hex = i.toString(16).padStart(4, '0');
    const id = `77777777-7777-4777-8777-77777777${hex}`;
    seededIds.push(id);
    await workerMod.recordTelemetryEvent(
      store,
      {
        installationId: id,
        event: 'activation',
        packageVersion: i % 2 === 0 ? '2.0.3' : '2.0.2',
        runtimeVersion: 'v22.11.0',
        framework: 'express',
        storageAdapter: 'sqlite',
        environment: 'production',
        timestampMs: nowMs,
        activityDate: today
      },
      {
        installationSecret: `secret-${hex}-0123456789abcdef0123456789`,
        nonce: `scale-nonce-${hex}`,
        nowMs
      }
    );
  }

  // Force an ETag 412 conflict during rollup shard write to verify atomic retry without lost updates
  store.simulateNextConflictOnPrefix(`rollups/months/${month}/`);

  // Pass 1 must process only a bounded slice and persist checkpoint instead of stalling permanently
  const pass1 = await workerMod.compactDirtyDates(store, 32, 8);
  assert.strictEqual(pass1.status, 'partial', 'Large day must yield checkpoint before exceeding subrequest budget');
  assert.ok(pass1.processedObjects > 0 && pass1.processedObjects <= 8);
  assert.ok(store.objects.has('checkpoints/compaction.json'), 'Checkpoint must be persisted for resumption');

  // Drain remaining batches until status reaches 'complete'
  let safetyLoops = 0;
  let status = pass1.status;
  let totalCompacted = pass1.processedObjects;
  while (status !== 'complete' && status !== 'idle' && safetyLoops < 30) {
    safetyLoops++;
    const passN = await workerMod.compactDirtyDates(store, 32, 8);
    totalCompacted += passN.processedObjects;
    status = passN.status;
  }
  assert.strictEqual(status, 'complete', 'All 45 pending installations must finish compacting across incremental runs');
  assert.strictEqual(totalCompacted, 45);
  assert.strictEqual(store.objects.has(`dirty/${today}.flag`), false, 'Dirty marker must be removed once completed');
  assert.strictEqual(store.objects.has('checkpoints/compaction.json'), false, 'Checkpoint must clear upon completion');

  const stats = await workerMod.queryTelemetryStats(store, nowMs, 0, 8, 24);
  assert.strictEqual(stats.activeInstallations.dau, 45, 'Sharded monthly rollups must account for all 45 installations despite ETag conflict retry');
  assert.strictEqual(stats.production.dau, 45);

  // Verify versioned permanent erasure when multiple versions exist on an installation object
  const targetId = seededIds[0];
  await workerMod.recordTelemetryEvent(
    store,
    {
      installationId: targetId,
      event: 'heartbeat',
      packageVersion: '2.0.3',
      runtimeVersion: 'v22.12.0',
      framework: 'express',
      storageAdapter: 'postgres',
      environment: 'production',
      timestampMs: nowMs + 1000,
      activityDate: today
    },
    {
      installationSecret: 'secret-0000-0123456789abcdef0123456789',
      nonce: 'scale-version-0002',
      nowMs: nowMs + 1000
    }
  );
  assert.ok((store.versions.get(`installations/${targetId}.json`)?.length || 0) >= 2);

  await workerMod.deleteInstallationData(store, targetId, { isAdmin: true, purgeVersions: true });
  assert.strictEqual(store.versions.has(`installations/${targetId}.json`), false, 'deleteInstallationData must purge all B2 historical versions');

  // Re-run stats after deletion -> DAU drops to 44
  const postDeleteStats = await workerMod.queryTelemetryStats(store, nowMs + 2000, 0, 8, 24);
  assert.strictEqual(postDeleteStats.activeInstallations.dau, 44);
});

test('Telemetry: Laravel PHP integration files expose explicit consent config, non-blocking dispatcher & optional php -l check', () => {
  const laravelDir = join(__dirname, '../../integrations/laravel');
  const telePhp = readFileSync(join(laravelDir, 'TracerNestTelemetry.php'), 'utf8');
  const configPhp = readFileSync(join(laravelDir, 'tracernest.php'), 'utf8');
  const providerPhp = readFileSync(join(laravelDir, 'TracerNestServiceProvider.php'), 'utf8');

  assert.ok(configPhp.includes("'telemetry' => env('TRACERNEST_TELEMETRY', null)"), 'Laravel config must define explicit telemetry preference');
  assert.ok(telePhp.includes('CONSENT_NOTICE'), 'Laravel telemetry must include minimalistic consent notice');
  assert.ok(telePhp.includes('deleteRemoteData'), 'Laravel telemetry must support remote & local data deletion');
  assert.ok(telePhp.includes("->terminating("), 'Laravel telemetry must dispatch asynchronously on request termination');
  assert.ok(providerPhp.includes('TracerNestTelemetry::register'), 'ServiceProvider must wire TracerNestTelemetry');

  // Run native `php -l` syntax lint if PHP CLI happens to be installed on host
  try {
    execFileSync('php', ['-l', join(laravelDir, 'TracerNestTelemetry.php')], { stdio: 'pipe' });
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
});

test('Telemetry: slash normalization resists polynomial ReDoS on pathological inputs', async () => {
  const { b2Mod } = loadTelemetryWorkerModules();
  const manySlashes = '/'.repeat(80000);

  const startedAt = Date.now();
  assert.strictEqual(b2Mod.normalizeKeyPrefix(`${manySlashes}telemetry${manySlashes}`), 'telemetry/');
  assert.strictEqual(b2Mod.normalizeKeyPrefix(manySlashes), '');

  const signed = await b2Mod.signS3Request({
    method: 'GET',
    endpoint: `https://127.0.0.1:9000${manySlashes}`,
    region: 'us-east-1',
    bucketName: 'telemetry-test',
    key: 'daily/2026-01-01.json',
    keyId: '001122334455',
    applicationKey: 'secret-app-key'
  });
  assert.strictEqual(signed.url, 'https://127.0.0.1:9000/telemetry-test/daily/2026-01-01.json');

  const client = new b2Mod.B2S3ObjectStore({
    endpoint: `https://127.0.0.1:9000${manySlashes}`,
    region: 'us-east-1',
    bucketName: 'telemetry-test',
    keyId: '001122334455',
    applicationKey: 'secret-app-key',
    keyPrefix: `${manySlashes}prod${manySlashes}`
  });
  assert.strictEqual((client as any).fullKey(`${manySlashes}daily/2026-01-01.json`), 'prod/daily/2026-01-01.json');
  assert.ok(client.storageBudget().limit > 0);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 1000, `Expected linear-time slash normalization (<1000ms), took ${elapsedMs}ms`);
});
