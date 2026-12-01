import * as net from 'node:net';
import * as tls from 'node:tls';
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PostgresConfig } from '../types';

export interface PgQueryResult<T = any> {
  rows: T[];
  rowCount: number;
  fields?: Array<{ name: string; dataTypeID: number }>;
}

export interface PgQueryable {
  query(sql: string, params?: any[]): Promise<PgQueryResult>;
  end?: () => Promise<void> | void;
}

export interface ParsedPostgresConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl: boolean | Record<string, any>;
  sslMode: string;
  applicationName: string;
  max: number;
  min: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
}

/**
 * Parses a postgres:// or postgresql:// connection string and merges it with explicit PostgresConfig fields.
 */
export function resolvePostgresConfig(config: string | PostgresConfig): ParsedPostgresConfig {
  const cfg: PostgresConfig = typeof config === 'string' ? { connectionString: config } : (config || {});
  const connStr = cfg.connectionString || cfg.url;

  let host = cfg.host || 'localhost';
  let port = cfg.port || 5432;
  let user = cfg.user || 'postgres';
  let password = cfg.password || '';
  let database = cfg.database || '';
  let sslMode = '';
  let appName = cfg.applicationName || 'tracernest-logger';
  let connTimeout = cfg.connectionTimeoutMillis ?? 10000;

  if (connStr) {
    let parsed: URL;
    try {
      parsed = new URL(connStr);
    } catch {
      throw new Error(`[TracerNest-Logger] Invalid PostgreSQL connection string: '${connStr.replace(/:[^:@]+@/, ':***@')}'`);
    }

    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
      throw new Error(`[TracerNest-Logger] Unsupported PostgreSQL URL scheme '${parsed.protocol}'. Expected 'postgres://' or 'postgresql://'.`);
    }

    if (parsed.hostname) host = decodeURIComponent(parsed.hostname);
    if (parsed.port) port = parseInt(parsed.port, 10) || 5432;
    if (parsed.username) user = decodeURIComponent(parsed.username);
    if (parsed.password) password = decodeURIComponent(parsed.password);
    const dbPath = parsed.pathname.replace(/^\//, '');
    if (dbPath && !cfg.database) database = decodeURIComponent(dbPath);

    const qSslMode = parsed.searchParams.get('sslmode');
    const qSsl = parsed.searchParams.get('ssl');
    const qApp = parsed.searchParams.get('application_name');
    const qTimeout = parsed.searchParams.get('connect_timeout');

    if (qSslMode) sslMode = qSslMode.toLowerCase();
    else if (qSsl === 'true' || qSsl === '1') sslMode = 'require';
    else if (qSsl === 'false' || qSsl === '0') sslMode = 'disable';

    if (qApp && !cfg.applicationName) appName = qApp;
    if (qTimeout && cfg.connectionTimeoutMillis === undefined) {
      const secs = parseInt(qTimeout, 10);
      if (!isNaN(secs) && secs > 0) connTimeout = secs * 1000;
    }
  }

  if (!database) {
    database = user || 'postgres';
  }

  let ssl: boolean | Record<string, any> = cfg.ssl ?? false;
  if (cfg.ssl === undefined && sslMode && sslMode !== 'disable' && sslMode !== 'allow') {
    ssl = sslMode === 'verify-full' || sslMode === 'verify-ca'
      ? { rejectUnauthorized: true }
      : { rejectUnauthorized: false };
  }

  return {
    host,
    port,
    user,
    password,
    database,
    ssl,
    sslMode: sslMode || (ssl ? 'require' : 'disable'),
    applicationName: appName,
    max: Math.max(1, cfg.max ?? cfg.poolSize ?? 10),
    min: Math.max(0, cfg.min ?? 0),
    idleTimeoutMillis: cfg.idleTimeoutMillis ?? 30000,
    connectionTimeoutMillis: connTimeout
  };
}

// PostgreSQL Wire Protocol v3 message builders
function buildStartupMessage(params: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(params)) {
    parts.push(Buffer.from(k, 'utf8'), Buffer.from([0]), Buffer.from(v, 'utf8'), Buffer.from([0]));
  }
  parts.push(Buffer.from([0]));
  const body = Buffer.concat(parts);
  const msg = Buffer.allocUnsafe(8 + body.length);
  msg.writeInt32BE(8 + body.length, 0);
  msg.writeInt32BE(196608, 4); // Protocol 3.0
  body.copy(msg, 8);
  return msg;
}

function buildSslRequest(): Buffer {
  const buf = Buffer.allocUnsafe(8);
  buf.writeInt32BE(8, 0);
  buf.writeInt32BE(80877103, 4); // 1234 << 16 | 5679
  return buf;
}

function buildPacket(type: string, body: Buffer): Buffer {
  const buf = Buffer.allocUnsafe(5 + body.length);
  buf.writeUInt8(type.charCodeAt(0), 0);
  buf.writeInt32BE(4 + body.length, 1);
  body.copy(buf, 5);
  return buf;
}

function buildPasswordMessage(password: string): Buffer {
  const pwBuf = Buffer.from(password, 'utf8');
  const body = Buffer.concat([pwBuf, Buffer.from([0])]);
  return buildPacket('p', body);
}

function buildParseMessage(sql: string, stmtName = ''): Buffer {
  const nameBuf = Buffer.from(stmtName, 'utf8');
  const sqlBuf = Buffer.from(sql, 'utf8');
  const body = Buffer.allocUnsafe(nameBuf.length + 1 + sqlBuf.length + 1 + 2);
  let offset = 0;
  nameBuf.copy(body, offset); offset += nameBuf.length;
  body[offset++] = 0;
  sqlBuf.copy(body, offset); offset += sqlBuf.length;
  body[offset++] = 0;
  body.writeInt16BE(0, offset); // 0 parameter types specified (let PG infer)
  return buildPacket('P', body);
}

function serializeParam(val: any): Buffer | null {
  if (val === null || val === undefined) return null;
  if (Buffer.isBuffer(val)) return val;
  if (val instanceof Date) return Buffer.from(val.toISOString(), 'utf8');
  if (typeof val === 'boolean') return Buffer.from(val ? 'true' : 'false', 'utf8');
  if (typeof val === 'object') return Buffer.from(JSON.stringify(val), 'utf8');
  return Buffer.from(String(val), 'utf8');
}

function buildBindMessage(params: any[], portal = '', stmtName = ''): Buffer {
  const portalBuf = Buffer.from(portal, 'utf8');
  const stmtBuf = Buffer.from(stmtName, 'utf8');
  const encodedParams = params.map(serializeParam);

  const chunks: Buffer[] = [
    portalBuf, Buffer.from([0]),
    stmtBuf, Buffer.from([0])
  ];

  const paramFmtHeader = Buffer.allocUnsafe(2 + 2);
  paramFmtHeader.writeInt16BE(1, 0); // 1 format code applied to all params
  paramFmtHeader.writeInt16BE(0, 2); // text format (0)
  chunks.push(paramFmtHeader);

  const paramCountBuf = Buffer.allocUnsafe(2);
  paramCountBuf.writeInt16BE(encodedParams.length, 0);
  chunks.push(paramCountBuf);

  for (const p of encodedParams) {
    const lenBuf = Buffer.allocUnsafe(4);
    if (p === null) {
      lenBuf.writeInt32BE(-1, 0);
      chunks.push(lenBuf);
    } else {
      lenBuf.writeInt32BE(p.length, 0);
      chunks.push(lenBuf, p);
    }
  }

  const resFmtBuf = Buffer.allocUnsafe(4);
  resFmtBuf.writeInt16BE(1, 0); // 1 result format code applied to all columns
  resFmtBuf.writeInt16BE(0, 2); // text format (0)
  chunks.push(resFmtBuf);

  return buildPacket('B', Buffer.concat(chunks));
}

function buildDescribePortalMessage(portal = ''): Buffer {
  const portalBuf = Buffer.from(portal, 'utf8');
  const body = Buffer.concat([Buffer.from('P', 'ascii'), portalBuf, Buffer.from([0])]);
  return buildPacket('D', body);
}

function buildExecuteMessage(portal = '', maxRows = 0): Buffer {
  const portalBuf = Buffer.from(portal, 'utf8');
  const tail = Buffer.allocUnsafe(5);
  tail[0] = 0;
  tail.writeInt32BE(maxRows, 1);
  return buildPacket('E', Buffer.concat([portalBuf, tail]));
}

function buildSyncMessage(): Buffer {
  return buildPacket('S', Buffer.alloc(0));
}

function buildTerminateMessage(): Buffer {
  return buildPacket('X', Buffer.alloc(0));
}

function parsePgError(body: Buffer): Error {
  const fields: Record<string, string> = {};
  let offset = 0;
  while (offset < body.length) {
    const code = body[offset++];
    if (code === 0) break;
    const end = body.indexOf(0, offset);
    if (end === -1) break;
    fields[String.fromCharCode(code)] = body.toString('utf8', offset, end);
    offset = end + 1;
  }
  const err = new Error(fields.M || 'PostgreSQL error') as any;
  err.severity = fields.S;
  err.code = fields.C;
  err.detail = fields.D;
  err.hint = fields.H;
  return err;
}

function decodePgValue(text: string, oid: number): any {
  switch (oid) {
    case 16: // bool
      return text === 't' || text === 'true' || text === '1';
    case 21: // int2
    case 23: // int4
    case 700: // float4
    case 701: // float8
      return Number(text);
    case 20: { // int8 (bigint)
      const num = Number(text);
      return Number.isSafeInteger(num) ? num : text;
    }
    case 114: // json
    case 3802: // jsonb
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    default:
      return text;
  }
}

function parseScramPairs(str: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of str.split(',')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx)] = part.slice(idx + 1);
    }
  }
  return out;
}

function xorBuffers(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = a[i] ^ b[i];
  }
  return out;
}

/**
 * Zero-dependency native PostgreSQL wire protocol v3 connection.
 */
export class PgNativeConnection {
  private socket: net.Socket | tls.TLSSocket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private busy = false;
  private messageHandler: ((type: string, body: Buffer) => void) | null = null;
  private errorHandler: ((err: Error) => void) | null = null;

  constructor(private readonly config: ParsedPostgresConfig) {}

  public async connect(): Promise<void> {
    const rawSocket = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ host: this.config.host, port: this.config.port });
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`PostgreSQL connection timeout after ${this.config.connectionTimeoutMillis}ms`));
      }, this.config.connectionTimeoutMillis);

      sock.once('connect', () => {
        clearTimeout(timer);
        resolve(sock);
      });
      sock.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    let activeSocket: net.Socket | tls.TLSSocket = rawSocket;

    // Negotiate SSL if requested
    if (this.config.ssl || this.config.sslMode === 'prefer') {
      const sslAccepted = await new Promise<boolean>((resolve, reject) => {
        const onData = (chunk: Buffer) => {
          rawSocket.removeListener('error', onErr);
          resolve(chunk[0] === 0x53); // 'S'
        };
        const onErr = (err: Error) => {
          rawSocket.removeListener('data', onData);
          reject(err);
        };
        rawSocket.once('data', onData);
        rawSocket.once('error', onErr);
        rawSocket.write(buildSslRequest());
      });

      if (sslAccepted) {
        const tlsOpts: tls.ConnectionOptions = typeof this.config.ssl === 'object'
          ? { ...this.config.ssl, socket: rawSocket, servername: this.config.host }
          : { socket: rawSocket, servername: this.config.host, rejectUnauthorized: false };
        activeSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
          const tlsSock = tls.connect(tlsOpts, () => resolve(tlsSock));
          tlsSock.once('error', reject);
        });
      } else if (this.config.ssl) {
        rawSocket.destroy();
        throw new Error('PostgreSQL server does not support SSL');
      }
    }

    this.socket = activeSocket;
    this.socket.on('data', (chunk: Buffer) => this.onData(chunk));
    this.socket.on('error', (err: Error) => {
      this.closed = true;
      if (this.errorHandler) this.errorHandler(err);
    });
    this.socket.on('close', () => {
      this.closed = true;
      if (this.errorHandler) this.errorHandler(new Error('PostgreSQL connection closed unexpectedly'));
    });

    await this.authenticate();
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 5) {
      const type = String.fromCharCode(this.buffer[0]);
      const length = this.buffer.readInt32BE(1);
      if (length < 4 || this.buffer.length < 1 + length) {
        break;
      }
      const body = this.buffer.subarray(5, 1 + length);
      this.buffer = this.buffer.subarray(1 + length);
      if (this.messageHandler) {
        this.messageHandler(type, body);
      }
    }
  }

  private authenticate(): Promise<void> {
    return new Promise((resolve, reject) => {
      let scramClientNonce = '';
      let scramClientFirstBare = '';
      let scramServerSignature: Buffer | null = null;

      const cleanup = () => {
        this.messageHandler = null;
        this.errorHandler = null;
      };

      this.errorHandler = (err) => {
        cleanup();
        reject(err);
      };

      this.messageHandler = (type, body) => {
        if (type === 'E') {
          cleanup();
          reject(parsePgError(body));
          return;
        }

        if (type === 'R') {
          const authType = body.readInt32BE(0);
          if (authType === 0) {
            return; // AuthenticationOk
          }
          if (authType === 3) {
            // Cleartext password
            this.socket!.write(buildPasswordMessage(this.config.password));
            return;
          }
          if (authType === 5) {
            // MD5 password
            const salt = body.subarray(4, 8);
            const inner = createHash('md5').update(this.config.password + this.config.user).digest('hex');
            const outer = 'md5' + createHash('md5').update(Buffer.concat([Buffer.from(inner, 'ascii'), salt])).digest('hex');
            this.socket!.write(buildPasswordMessage(outer));
            return;
          }
          if (authType === 10) {
            // SASL
            const mechs = body.subarray(4).toString('utf8').split('\0').filter(Boolean);
            if (!mechs.includes('SCRAM-SHA-256')) {
              cleanup();
              reject(new Error(`Unsupported PostgreSQL SASL mechanisms: ${mechs.join(', ')}`));
              return;
            }
            scramClientNonce = randomBytes(18).toString('base64');
            scramClientFirstBare = `n=,r=${scramClientNonce}`;
            const clientFirst = `n,,${scramClientFirstBare}`;
            const mechBuf = Buffer.from('SCRAM-SHA-256\0', 'utf8');
            const cfBuf = Buffer.from(clientFirst, 'utf8');
            const lenBuf = Buffer.allocUnsafe(4);
            lenBuf.writeInt32BE(cfBuf.length, 0);
            this.socket!.write(buildPacket('p', Buffer.concat([mechBuf, lenBuf, cfBuf])));
            return;
          }
          if (authType === 11) {
            // SASLContinue
            const serverFirst = body.subarray(4).toString('utf8');
            const pairs = parseScramPairs(serverFirst);
            const combinedNonce = pairs.r;
            const salt = Buffer.from(pairs.s || '', 'base64');
            const iterations = parseInt(pairs.i || '4096', 10);

            if (!combinedNonce || !combinedNonce.startsWith(scramClientNonce)) {
              cleanup();
              reject(new Error('Invalid SCRAM-SHA-256 server nonce'));
              return;
            }

            const saltedPassword = pbkdf2Sync(this.config.password, salt, iterations, 32, 'sha256');
            const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest();
            const storedKey = createHash('sha256').update(clientKey).digest();
            const clientFinalWithoutProof = `c=biws,r=${combinedNonce}`;
            const authMessage = `${scramClientFirstBare},${serverFirst},${clientFinalWithoutProof}`;
            const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest();
            const clientProof = xorBuffers(clientKey, clientSignature);
            const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest();
            scramServerSignature = createHmac('sha256', serverKey).update(authMessage).digest();

            const clientFinal = `${clientFinalWithoutProof},p=${clientProof.toString('base64')}`;
            this.socket!.write(buildPacket('p', Buffer.from(clientFinal, 'utf8')));
            return;
          }
          if (authType === 12) {
            // SASLFinal
            const serverFinal = body.subarray(4).toString('utf8');
            const pairs = parseScramPairs(serverFinal);
            if (scramServerSignature && pairs.v) {
              const receivedSig = Buffer.from(pairs.v, 'base64');
              if (receivedSig.length !== scramServerSignature.length || !timingSafeEqual(receivedSig, scramServerSignature)) {
                cleanup();
                reject(new Error('SCRAM-SHA-256 server signature verification failed'));
                return;
              }
            }
            return;
          }

          cleanup();
          reject(new Error(`Unsupported PostgreSQL authentication type: ${authType}`));
          return;
        }

        if (type === 'Z') {
          cleanup();
          resolve();
        }
      };

      this.socket!.write(buildStartupMessage({
        user: this.config.user,
        database: this.config.database,
        application_name: this.config.applicationName
      }));
    });
  }

  public isClosed(): boolean {
    return this.closed || !this.socket || this.socket.destroyed;
  }

  public query(sql: string, params: any[] = []): Promise<PgQueryResult> {
    if (this.isClosed()) {
      return Promise.reject(new Error('PostgreSQL connection is closed'));
    }
    if (this.busy) {
      return Promise.reject(new Error('PostgreSQL connection is busy with another query'));
    }
    this.busy = true;

    return new Promise((resolve, reject) => {
      let fields: Array<{ name: string; dataTypeID: number }> = [];
      const rows: any[] = [];
      let rowCount = 0;
      let queryError: Error | null = null;

      const cleanup = () => {
        this.busy = false;
        this.messageHandler = null;
        this.errorHandler = null;
      };

      this.errorHandler = (err) => {
        cleanup();
        reject(err);
      };

      this.messageHandler = (type, body) => {
        switch (type) {
          case 'T': { // RowDescription
            const count = body.readInt16BE(0);
            fields = [];
            let offset = 2;
            for (let i = 0; i < count; i++) {
              const end = body.indexOf(0, offset);
              const name = body.toString('utf8', offset, end);
              offset = end + 1;
              // tableOID(4) + attrNum(2) + dataTypeOID(4) + dataTypeSize(2) + typeMod(4) + format(2) = 18 bytes
              const dataTypeID = body.readInt32BE(offset + 6);
              offset += 18;
              fields.push({ name, dataTypeID });
            }
            break;
          }
          case 'D': { // DataRow
            const colCount = body.readInt16BE(0);
            const row: Record<string, any> = {};
            let offset = 2;
            for (let i = 0; i < colCount; i++) {
              const len = body.readInt32BE(offset);
              offset += 4;
              const field = fields[i];
              if (len === -1) {
                if (field) row[field.name] = null;
              } else {
                const text = body.toString('utf8', offset, offset + len);
                offset += len;
                if (field) row[field.name] = decodePgValue(text, field.dataTypeID);
              }
            }
            rows.push(row);
            break;
          }
          case 'C': { // CommandComplete
            const tag = body.toString('utf8', 0, body.length - 1);
            const parts = tag.split(' ');
            const last = parseInt(parts[parts.length - 1], 10);
            if (!isNaN(last)) rowCount = last;
            break;
          }
          case 'E': { // ErrorResponse
            if (!queryError) queryError = parsePgError(body);
            break;
          }
          case 'Z': { // ReadyForQuery
            cleanup();
            if (queryError) {
              reject(queryError);
            } else {
              resolve({ rows, rowCount: rowCount || rows.length, fields });
            }
            break;
          }
          default:
            break;
        }
      };

      const packet = Buffer.concat([
        buildParseMessage(sql),
        buildBindMessage(params),
        buildDescribePortalMessage(),
        buildExecuteMessage(),
        buildSyncMessage()
      ]);
      this.socket!.write(packet);
    });
  }

  public async end(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.socket && !this.socket.destroyed) {
        this.socket.write(buildTerminateMessage());
        this.socket.end();
        this.socket.destroy();
      }
    } catch { }
  }
}

/**
 * Lightweight zero-dependency PostgreSQL connection pool implementing pg.Pool-compatible query/end interface.
 */
export class PgPool implements PgQueryable {
  private readonly config: ParsedPostgresConfig;
  private idle: Array<{ conn: PgNativeConnection; timer?: NodeJS.Timeout }> = [];
  private activeCount = 0;
  private waiters: Array<{ resolve: (conn: PgNativeConnection) => void; reject: (err: Error) => void }> = [];
  private ended = false;

  constructor(config: string | PostgresConfig) {
    this.config = resolvePostgresConfig(config);
  }

  private async acquire(): Promise<PgNativeConnection> {
    if (this.ended) {
      throw new Error('PostgreSQL pool has been closed');
    }

    while (this.idle.length > 0) {
      const entry = this.idle.pop()!;
      if (entry.timer) clearTimeout(entry.timer);
      if (!entry.conn.isClosed()) {
        this.activeCount++;
        return entry.conn;
      }
    }

    if (this.activeCount < this.config.max) {
      this.activeCount++;
      try {
        const conn = new PgNativeConnection(this.config);
        await conn.connect();
        return conn;
      } catch (err) {
        this.activeCount--;
        this.drainWaiters();
        throw err;
      }
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex(w => w.resolve === wrappedResolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`PostgreSQL pool acquire timeout after ${this.config.connectionTimeoutMillis}ms`));
      }, this.config.connectionTimeoutMillis);

      const wrappedResolve = (conn: PgNativeConnection) => {
        clearTimeout(timer);
        resolve(conn);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };

      this.waiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  private release(conn: PgNativeConnection, destroy = false): void {
    this.activeCount = Math.max(0, this.activeCount - 1);

    if (this.ended || destroy || conn.isClosed()) {
      conn.end().catch(() => {});
      this.drainWaiters();
      return;
    }

    if (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      this.activeCount++;
      waiter.resolve(conn);
      return;
    }

    const timer = this.config.idleTimeoutMillis > 0
      ? setTimeout(() => {
          const idx = this.idle.findIndex(i => i.conn === conn);
          if (idx !== -1) {
            this.idle.splice(idx, 1);
            conn.end().catch(() => {});
          }
        }, this.config.idleTimeoutMillis)
      : undefined;
    if (timer && typeof timer.unref === 'function') timer.unref();

    this.idle.push({ conn, timer });
  }

  private drainWaiters(): void {
    while (this.waiters.length > 0 && this.activeCount < this.config.max && !this.ended) {
      const waiter = this.waiters.shift()!;
      this.activeCount++;
      const conn = new PgNativeConnection(this.config);
      conn.connect().then(
        () => waiter.resolve(conn),
        (err) => {
          this.activeCount = Math.max(0, this.activeCount - 1);
          waiter.reject(err);
        }
      );
    }
  }

  public async query(sql: string, params: any[] = []): Promise<PgQueryResult> {
    const conn = await this.acquire();
    let broken = false;
    try {
      return await conn.query(sql, params);
    } catch (err) {
      if (conn.isClosed()) broken = true;
      throw err;
    } finally {
      this.release(conn, broken);
    }
  }

  public async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;

    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      w.reject(new Error('PostgreSQL pool closed'));
    }

    const toClose = this.idle.splice(0, this.idle.length);
    await Promise.all(toClose.map(entry => {
      if (entry.timer) clearTimeout(entry.timer);
      return entry.conn.end().catch(() => {});
    }));
  }
}
