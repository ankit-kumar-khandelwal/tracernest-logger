import test from 'node:test';
import assert from 'node:assert';
import * as tls from 'node:tls';
import { createHmac, createSign, generateKeyPairSync, pbkdf2Sync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { TracerNestLogger, PgPool, resolvePostgresConfig } from '../index';

function derLen(len: number): Buffer {
  if (len < 128) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

function derInt(val: Buffer): Buffer {
  let buf = val;
  while (buf.length > 1 && buf[0] === 0 && (buf[1] & 0x80) === 0) buf = buf.subarray(1);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return derTag(0x02, buf);
}

function derUtc(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, 'ascii'));
}

/**
 * Generates an ephemeral self-signed RSA-2048 X.509 v3 cert for 127.0.0.1 using only node:crypto
 * so TLS tests do not depend on an external `openssl` binary.
 */
function createEphemeralLocalhostTlsCert(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'der' }
  });
  const sha256RsaAlg = derTag(0x30, Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b, 0x05, 0x00]));
  const name = derTag(0x30, derTag(0x31, derTag(0x30, Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from('127.0.0.1', 'utf8')))));
  const serial = derInt(Buffer.concat([Buffer.from([0x01]), randomBytes(7)]));
  const now = Date.now();
  const validity = derTag(0x30, derUtc(new Date(now - 3600_000)), derUtc(new Date(now + 86400_000)));
  const bcExt = derTag(0x30, Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13]), Buffer.from([0x01, 0x01, 0xff]), derTag(0x04, derTag(0x30, Buffer.from([0x01, 0x01, 0xff]))));
  const sanExt = derTag(0x30, Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]), derTag(0x04, derTag(0x30, derTag(0x87, Buffer.from([127, 0, 0, 1])))));
  const tbs = derTag(0x30,
    derTag(0xa0, Buffer.from([0x02, 0x01, 0x02])),
    serial, sha256RsaAlg, name, validity, name, publicKey,
    derTag(0xa3, derTag(0x30, bcExt, sanExt))
  );
  const sig = createSign('SHA256').update(tbs).sign(privateKey);
  const derCert = derTag(0x30, tbs, sha256RsaAlg, derTag(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const pem = `-----BEGIN CERTIFICATE-----\n${(derCert.toString('base64').match(/.{1,64}/g) || []).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { key: privateKey, cert: pem };
}

function buildBackendPacket(type: string, body: Buffer): Buffer {
  const buf = Buffer.allocUnsafe(5 + body.length);
  buf.writeUInt8(type.charCodeAt(0), 0);
  buf.writeInt32BE(4 + body.length, 1);
  body.copy(buf, 5);
  return buf;
}

function buildAuthOk(): Buffer {
  const b = Buffer.allocUnsafe(4);
  b.writeInt32BE(0, 0);
  return buildBackendPacket('R', b);
}

function buildReadyForQuery(): Buffer {
  return buildBackendPacket('Z', Buffer.from('I', 'ascii'));
}

function buildRowDescription(cols: Array<{ name: string; oid: number }>): Buffer {
  const parts: Buffer[] = [];
  const countBuf = Buffer.allocUnsafe(2);
  countBuf.writeInt16BE(cols.length, 0);
  parts.push(countBuf);
  for (const col of cols) {
    parts.push(Buffer.from(col.name, 'utf8'), Buffer.from([0]));
    const meta = Buffer.allocUnsafe(18);
    meta.fill(0);
    meta.writeInt32BE(col.oid, 6);
    meta.writeInt16BE(-1, 10);
    parts.push(meta);
  }
  return buildBackendPacket('T', Buffer.concat(parts));
}

function buildDataRow(values: Array<string | null>): Buffer {
  const parts: Buffer[] = [];
  const countBuf = Buffer.allocUnsafe(2);
  countBuf.writeInt16BE(values.length, 0);
  parts.push(countBuf);
  for (const v of values) {
    const lenBuf = Buffer.allocUnsafe(4);
    if (v === null) {
      lenBuf.writeInt32BE(-1, 0);
      parts.push(lenBuf);
    } else {
      const vb = Buffer.from(v, 'utf8');
      lenBuf.writeInt32BE(vb.length, 0);
      parts.push(lenBuf, vb);
    }
  }
  return buildBackendPacket('D', Buffer.concat(parts));
}

function buildCommandComplete(tag: string): Buffer {
  return buildBackendPacket('C', Buffer.concat([Buffer.from(tag, 'utf8'), Buffer.from([0])]));
}

function buildErrorResponse(message: string, code = '42000'): Buffer {
  const body = Buffer.concat([
    Buffer.from('S', 'ascii'), Buffer.from('ERROR\0', 'utf8'),
    Buffer.from('C', 'ascii'), Buffer.from(code + '\0', 'utf8'),
    Buffer.from('M', 'ascii'), Buffer.from(message + '\0', 'utf8'),
    Buffer.from([0])
  ]);
  return buildBackendPacket('E', body);
}

test('PostgreSQL: resolvePostgresConfig parses postgres:// and postgresql:// URLs', () => {
  const cfg1 = resolvePostgresConfig('postgres://alice:p%40ss@pg.internal:5433/observability?sslmode=require&application_name=tn-app&connect_timeout=5');
  assert.strictEqual(cfg1.host, 'pg.internal');
  assert.strictEqual(cfg1.port, 5433);
  assert.strictEqual(cfg1.user, 'alice');
  assert.strictEqual(cfg1.password, 'p@ss');
  assert.strictEqual(cfg1.database, 'observability');
  assert.strictEqual(cfg1.sslMode, 'require');
  assert.deepStrictEqual(cfg1.ssl, { rejectUnauthorized: true });
  assert.strictEqual(cfg1.applicationName, 'tn-app');
  assert.strictEqual(cfg1.connectionTimeoutMillis, 5000);

  const cfg2 = resolvePostgresConfig({
    connectionString: 'postgresql://bob:secret@localhost/logs?sslmode=verify-full',
    max: 25
  });
  assert.strictEqual(cfg2.host, 'localhost');
  assert.strictEqual(cfg2.port, 5432);
  assert.strictEqual(cfg2.user, 'bob');
  assert.strictEqual(cfg2.database, 'logs');
  assert.deepStrictEqual(cfg2.ssl, { rejectUnauthorized: true });
  assert.strictEqual(cfg2.max, 25);

  assert.throws(() => resolvePostgresConfig('mysql://user:pass@localhost/db'), /Unsupported PostgreSQL URL scheme/);
});

test('PostgreSQL: PgPool & PgNativeConnection wire protocol (SCRAM-SHA-256, Extended Query, Error recovery)', async () => {
  const password = 'super-secret-pg-password';
  const salt = Buffer.from('randomsalt123456', 'utf8');
  const iterations = 4096;
  const { key: serverKeyPem, cert: serverCertPem } = createEphemeralLocalhostTlsCert();

  const server = tls.createServer({
    key: serverKeyPem,
    cert: serverCertPem
  }, (socket) => {
    let buf: Buffer = Buffer.alloc(0);
    let authenticated = false;
    let scramStep = 0;
    let clientFirstBare = '';
    let serverFirst = '';
    let lastSql = '';

    socket.on('data', (chunk: Buffer | string) => {
      const chunkBuf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      buf = Buffer.concat([buf, chunkBuf]);

      if (!authenticated) {
        if (scramStep === 0 && buf.length >= 4) {
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          buf = buf.subarray(len);
          // Send AuthenticationSASL (10) with SCRAM-SHA-256
          const mech = Buffer.from('SCRAM-SHA-256\0\0', 'utf8');
          const rBody = Buffer.allocUnsafe(4 + mech.length);
          rBody.writeInt32BE(10, 0);
          mech.copy(rBody, 4);
          socket.write(buildBackendPacket('R', rBody));
          scramStep = 1;
          return;
        }

        if (scramStep === 1 && buf.length >= 5) {
          const len = buf.readInt32BE(1);
          if (buf.length < 1 + len) return;
          const body = buf.subarray(5, 1 + len);
          buf = buf.subarray(1 + len);
          const nul = body.indexOf(0);
          const cfLen = body.readInt32BE(nul + 1);
          const clientFirst = body.subarray(nul + 5, nul + 5 + cfLen).toString('utf8');
          clientFirstBare = clientFirst.replace(/^n,,/, '');
          const cNonce = clientFirstBare.split('r=')[1];
          const combinedNonce = cNonce + 'servernonce99';
          serverFirst = `r=${combinedNonce},s=${salt.toString('base64')},i=${iterations}`;
          const contBody = Buffer.concat([Buffer.alloc(4), Buffer.from(serverFirst, 'utf8')]);
          contBody.writeInt32BE(11, 0);
          socket.write(buildBackendPacket('R', contBody));
          scramStep = 2;
          return;
        }

        if (scramStep === 2 && buf.length >= 5) {
          const len = buf.readInt32BE(1);
          if (buf.length < 1 + len) return;
          const body = buf.subarray(5, 1 + len);
          buf = buf.subarray(1 + len);
          const clientFinal = body.toString('utf8');
          const withoutProof = clientFinal.split(',p=')[0];
          const authMessage = `${clientFirstBare},${serverFirst},${withoutProof}`;
          const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
          const serverKey = createHmac('sha256', salted).update('Server Key').digest();
          const serverSig = createHmac('sha256', serverKey).update(authMessage).digest('base64');
          const finalBody = Buffer.concat([Buffer.alloc(4), Buffer.from(`v=${serverSig}`, 'utf8')]);
          finalBody.writeInt32BE(12, 0);
          socket.write(buildBackendPacket('R', finalBody));
          socket.write(buildAuthOk());
          socket.write(buildReadyForQuery());
          authenticated = true;
          return;
        }
      }

      // Extended Query loop
      while (buf.length >= 5) {
        const type = String.fromCharCode(buf[0]);
        const len = buf.readInt32BE(1);
        if (buf.length < 1 + len) break;
        const body = buf.subarray(5, 1 + len);
        buf = buf.subarray(1 + len);

        if (type === 'P') {
          const stmtEnd = body.indexOf(0);
          const sqlEnd = body.indexOf(0, stmtEnd + 1);
          lastSql = body.subarray(stmtEnd + 1, sqlEnd).toString('utf8');
        } else if (type === 'S') {
          if (lastSql.includes('BAD_QUERY')) {
            socket.write(buildErrorResponse('syntax error at or near "BAD_QUERY"', '42601'));
            socket.write(buildReadyForQuery());
          } else {
            socket.write(buildRowDescription([
              { name: 'id', oid: 23 },
              { name: 'ts', oid: 20 },
              { name: 'ok', oid: 16 },
              { name: 'meta', oid: 3802 }
            ]));
            socket.write(buildDataRow(['42', '1733049600000', 't', '{"env":"prod"}']));
            socket.write(buildCommandComplete('SELECT 1'));
            socket.write(buildReadyForQuery());
          }
        } else if (type === 'X') {
          socket.end();
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };

  const pool = new PgPool({
    connectionString: `postgresql://pguser:${encodeURIComponent(password)}@127.0.0.1:${addr.port}/testdb?sslmode=verify-full`,
    ssl: { ca: serverCertPem, rejectUnauthorized: true }
  });
  try {
    const res = await pool.query('SELECT id, ts, ok, meta FROM logs WHERE id = $1', [42]);
    assert.strictEqual(res.rows.length, 1);
    assert.strictEqual(res.rows[0].id, 42);
    assert.strictEqual(res.rows[0].ts, 1733049600000);
    assert.strictEqual(res.rows[0].ok, true);
    assert.deepStrictEqual(res.rows[0].meta, { env: 'prod' });

    await assert.rejects(
      () => pool.query('BAD_QUERY'),
      (err: any) => err.code === '42601' && err.message.includes('BAD_QUERY')
    );

    // Connection should recover cleanly after an error
    const res2 = await pool.query('SELECT 1');
    assert.strictEqual(res2.rows.length, 1);
  } finally {
    await pool.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Integration: PostgreSQL & TimescaleDB Hypertables, Chunk Interval, Retention, and SQLite Migration', async () => {
  const testDir = `./test_pg_timescale_${Date.now()}`;
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });

  try {
    // 1. Seed SQLite instance first to verify automatic SQLite -> PostgreSQL migration
    const sqliteLogger = new TracerNestLogger({
      folder: testDir,
      telemetry: false,
      interceptStdout: false,
      interceptStderr: false,
      interceptHttp: false
    });
    const sqlitePath = sqliteLogger.sqlStore.getSqliteFilePath();
    const sqlPath = sqliteLogger.sqlStore.getSqlFilePath();
    const keyPath = `${testDir}/.master.key`;

    sqliteLogger.userStore.createUser('pg_migrated_admin', 'StrongPass#2026!', 'admin');
    sqliteLogger.sqlStore.saveAlertConfig('teams', true, 'error', { webhookUrl: 'https://hooks.example.com/123456' });
    sqliteLogger.sqlStore.saveLog({
      id: 'log_pg_migrated_1',
      timestamp: Date.now() - 5000,
      level: 'info',
      source: 'http',
      message: 'Migrated HTTP log to PostgreSQL',
      raw: 'Migrated HTTP log to PostgreSQL',
      metadata: { http: { method: 'GET', url: '/health', path: '/health', statusCode: 200, durationMs: 12, clientIp: '127.0.0.1' } }
    });
    sqliteLogger.stop();
    sqliteLogger.sqlStore.close();

    assert.ok(existsSync(sqlitePath));
    const originalKey = readFileSync(keyPath, 'utf8').trim();

    // 2. Mock PostgreSQL + TimescaleDB pool
    const pgStorage: Record<string, any[]> = {
      users: [],
      alert_configs: [],
      audit_logs: [],
      logs: [],
      system_meta: []
    };
    const executedQueries: Array<{ sql: string; params?: any[] }> = [];

    const mockPgPool = {
      query: async (sql: string, params: any[] = []) => {
        executedQueries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
        const clean = sql.replace(/\s+/g, ' ').trim();

        if (clean.includes("FROM pg_extension WHERE extname = 'timescaledb'")) {
          return { rows: [{ extname: 'timescaledb' }], rowCount: 1 };
        }
        if (clean.includes('create_hypertable') || clean.includes('add_retention_policy') || clean.includes('set_integer_now_func')) {
          return { rows: [{ created: true }], rowCount: 1 };
        }
        if (clean.includes('INSERT INTO') && clean.includes('users')) {
          const [id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version] = params;
          pgStorage.users = pgStorage.users.filter(u => u.id !== id);
          pgStorage.users.push({ id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version });
          return { rows: [], rowCount: 1 };
        }
        if (clean.includes('INSERT INTO') && clean.includes('alert_configs')) {
          const [id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at] = params;
          pgStorage.alert_configs = pgStorage.alert_configs.filter(a => a.channel !== channel);
          pgStorage.alert_configs.push({ id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at });
          return { rows: [], rowCount: 1 };
        }
        if (clean.includes('INSERT INTO') && clean.includes('logs') && !clean.includes('audit_logs')) {
          const [id, timestamp, recorded_at, expires_at, level, source, message, raw, metadata, tags] = params;
          pgStorage.logs = pgStorage.logs.filter(l => l.id !== id);
          pgStorage.logs.push({ id, timestamp, recorded_at, expires_at, level, source, message, raw, metadata, tags });
          return { rows: [], rowCount: 1 };
        }
        if (clean.includes('SELECT * FROM') && clean.includes('users')) {
          return { rows: pgStorage.users, rowCount: pgStorage.users.length };
        }
        if (clean.includes('SELECT * FROM') && clean.includes('alert_configs')) {
          return { rows: pgStorage.alert_configs, rowCount: pgStorage.alert_configs.length };
        }
        if (clean.includes('SELECT * FROM') && clean.includes('system_meta')) {
          return { rows: pgStorage.system_meta, rowCount: pgStorage.system_meta.length };
        }
        if (clean.includes('FROM') && clean.includes('logs') && !clean.includes('audit_logs')) {
          return { rows: pgStorage.logs, rowCount: pgStorage.logs.length };
        }
        return { rows: [], rowCount: 0 };
      }
    };

    const pgLogger = new TracerNestLogger({
      folder: testDir,
      telemetry: false,
      dialect: 'postgresql',
      postgres: {
        pool: mockPgPool,
        timescaledb: {
          enabled: true,
          timeColumn: 'recorded_at',
          chunkTimeInterval: '1 day',
          retentionInterval: '30 days',
          hypertables: ['logs', 'audit'],
          createExtension: true
        }
      },
      interceptStdout: false,
      interceptStderr: false,
      interceptHttp: false
    });

    await pgLogger.sqlStore.initPostgres();

    // Verify TimescaleDB activation & queries
    assert.strictEqual(pgLogger.sqlStore.dialect, 'postgres');
    assert.strictEqual(pgLogger.sqlStore.isTimescaleDbActive(), true);
    assert.strictEqual(pgLogger.sqlStore.checkHealth().connected, true);
    assert.strictEqual(pgLogger.sqlStore.checkHealth().timescaledb, true);

    assert.ok(executedQueries.some(q => q.sql.includes('CREATE EXTENSION IF NOT EXISTS timescaledb CASCADE')));
    assert.ok(executedQueries.some(q => q.sql.includes('recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()')));
    assert.ok(executedQueries.some(q => q.sql.includes('PRIMARY KEY (id, recorded_at)')));
    assert.ok(executedQueries.some(q => q.sql.includes("create_hypertable") && q.sql.includes("INTERVAL '1 day'")));
    assert.ok(executedQueries.some(q => q.sql.includes("add_retention_policy") && q.sql.includes("INTERVAL '30 days'")));

    // Verify SQLite -> PostgreSQL migration & cleanup
    assert.strictEqual(pgStorage.users.length, 1);
    assert.strictEqual(pgStorage.users[0].username, 'pg_migrated_admin');
    assert.strictEqual(pgStorage.alert_configs.length, 1);
    assert.strictEqual(pgStorage.logs.length, 1);
    assert.strictEqual(existsSync(sqlitePath), false);
    assert.strictEqual(existsSync(sqlPath), false);
    assert.strictEqual(readFileSync(keyPath, 'utf8').trim(), originalKey);

    // Verify logging & time-range querying
    const now = Date.now();
    pgLogger.sqlStore.saveLog({
      id: 'log_pg_live_1',
      timestamp: now,
      level: 'error',
      source: 'stdout',
      message: 'Live Postgres telemetry event',
      raw: 'Live Postgres telemetry event'
    });
    const queried = pgLogger.sqlStore.queryLogs({ from: now - 1000, to: now + 1000, level: 'error' });
    assert.strictEqual(queried.total, 1);
    assert.strictEqual(queried.logs[0].id, 'log_pg_live_1');

    pgLogger.stop();
    pgLogger.sqlStore.close();
  } finally {
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  }
});

test('Integration: TimescaleDB BIGINT timestamp fallback when extension is absent', async () => {
  const queries: string[] = [];
  const mockPool = {
    query: async (sql: string) => {
      queries.push(sql.replace(/\s+/g, ' ').trim());
      if (sql.includes("FROM pg_extension WHERE extname = 'timescaledb'")) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    }
  };

  const logger = new TracerNestLogger({
    dialect: 'postgres',
    telemetry: false,
    postgres: {
      pool: mockPool,
      timescaledb: {
        enabled: true,
        chunkTimeInterval: '7 days',
        retentionInterval: '30 days'
      }
    },
    interceptStdout: false,
    interceptStderr: false,
    interceptHttp: false
  });

  await logger.sqlStore.initPostgres();
  assert.strictEqual(logger.sqlStore.isTimescaleDbActive(), false);
  assert.strictEqual(logger.sqlStore.checkHealth().connected, true);
  assert.ok(!queries.some(q => q.includes('create_hypertable')), 'Should not call create_hypertable when extension is missing');

  logger.stop();
  logger.sqlStore.close();
});
