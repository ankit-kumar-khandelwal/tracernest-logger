import { writeFileSync, readFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

// Suppress Node.js ExperimentalWarning for built-in SQLite engine
if (typeof process !== 'undefined' && typeof process.emitWarning === 'function') {
  const origEmitWarning = process.emitWarning;
  if (!(origEmitWarning as any).__tracernest_sqlite_suppressed) {
    const patchedEmitWarning = function (warning: string | Error, ...args: any[]) {
      const msg = typeof warning === 'string' ? warning : warning?.message;
      if (typeof msg === 'string' && msg.includes('SQLite is an experimental feature')) {
        return;
      }
      return (origEmitWarning as any).call(process, warning, ...args);
    };
    (patchedEmitWarning as any).__tracernest_sqlite_suppressed = true;
    process.emitWarning = patchedEmitWarning as any;
  }
}

// Safely load native DatabaseSync constructor with warning suppressed
let NativeDatabaseSync: typeof DatabaseSync | undefined;
try {
  NativeDatabaseSync = require('node:sqlite').DatabaseSync as typeof DatabaseSync;
} catch {
  // node:sqlite was introduced in Node.js v22.5.0
}
import { AuditLogEntry, DatabaseDialect, ExcludedRouteRule, LogEntry, LogLevel, LogQueryOptions, LogQueryResult, MySqlConfig, PostgresConfig, Role, SessionRecord, StorageHealthInfo, TimescaleDbConfig, TTLRule, User, UserProfile } from '../types';
import { FastCrypto, EncryptedPayload } from './fast-crypto';
import { CryptoSecurity } from './crypto';
import { SafeRegex, SafePatternMatcher } from './safe-regex';
import { LogSanitizer } from './log-sanitizer';
import { PgPool, PgQueryable } from './pg-client';

export interface StoredAlertConfig {
  id: string;
  channel: 'email' | 'teams';
  enabled: boolean;
  levelThreshold: 'error' | 'warn' | 'all';
  encryptedPayload: EncryptedPayload;
  createdAt: number;
  updatedAt: number;
}

export interface SqlStoreOptions {
  dataDir?: string;
  storageDir?: string;
  folder?: string;
  initFolder?: string;
  sqlFilePath?: string;
  sqliteFilePath?: string;
  keyFilePath?: string;
  masterKey?: string;
  dialect?: DatabaseDialect;
  mysql?: MySqlConfig;
  postgres?: string | PostgresConfig;
  postgresql?: string | PostgresConfig;
  tablePrefix?: string;
  maxPersistedLogs?: number;
  skipSqlRestore?: boolean;
}

export class SqlStore {
  private db: DatabaseSync;
  private sqlFilePath: string;
  private sqliteFilePath: string;
  private keyFilePath: string;
  private masterKey: string;
  public readonly dialect: DatabaseDialect;
  public readonly mysqlConfig?: MySqlConfig;
  public readonly postgresConfig?: PostgresConfig;
  public readonly tablePrefix: string;
  public readonly tableUsers: string;
  public readonly tableSessions: string;
  public readonly tableAlerts: string;
  public readonly tableAudit: string;
  public readonly tableMeta: string;
  public readonly tableLogs: string;
  private stmtInsertLog?: StatementSync;
  private initMySqlPromise: Promise<void> | null = null;
  private initPostgresPromise: Promise<void> | null = null;
  private pgPool?: PgQueryable;
  private ownsPgPool = false;
  private postgresConnected = false;
  private lastPostgresError?: string;
  private pendingRemoteWrites = new Set<Promise<any>>();
  private timescaledbActive = false;
  private pgTimeColumn = 'timestamp';
  private pgUseTimestamptz = false;
  private maxPersistedLogs?: number;
  private estimatedLogCount: number | null = null;
  private storageErrorCount = 0;
  private storageConsecutiveFailures = 0;
  private lastStorageError?: string;
  private lastStorageErrorOperation?: string;
  private lastStorageErrorAt?: number;
  private lastStorageSuccessAt?: number;
  private lastWarnedStorageErrorAt = 0;
  private isReportingStorageError = false;

  constructor(options?: SqlStoreOptions) {
    const userSpecifiedDir = options?.dataDir || options?.storageDir || options?.folder || options?.initFolder;
    const dataDir = userSpecifiedDir || (existsSync('./.tracernest') ? './.tracernest' : './.tracernest');

    this.sqliteFilePath = options?.sqliteFilePath || join(dataDir, 'tracernest-logger.sqlite');
    this.sqlFilePath = options?.sqlFilePath || join(dataDir, 'tracernest-logger.sql');
    this.keyFilePath = options?.keyFilePath || join(dataDir, '.master.key');

    const rawDialect = options?.dialect || 'sqlite';
    this.dialect = rawDialect === 'postgresql' ? 'postgres' : rawDialect;
    this.maxPersistedLogs = options && 'maxPersistedLogs' in options
      ? options.maxPersistedLogs
      : 5000;
    this.mysqlConfig = options?.mysql;
    const rawPg = options?.postgres ?? options?.postgresql;
    this.postgresConfig = typeof rawPg === 'string' ? { connectionString: rawPg } : rawPg;

    if (this.dialect === 'postgres') {
      const tsCfg = this.getTimescaleConfig();
      if (tsCfg?.timeColumn) {
        if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(tsCfg.timeColumn)) {
          throw new Error(`[TracerNest-Logger] Security Error: Invalid TimescaleDB timeColumn '${tsCfg.timeColumn}'.`);
        }
        this.pgTimeColumn = tsCfg.timeColumn;
        this.pgUseTimestamptz = tsCfg.timeColumn !== 'timestamp';
      }
      this.initPgPool();
    }

    let p = options?.tablePrefix || 'tracenest_';
    if (!/^[a-zA-Z0-9_]{1,32}$/.test(p)) {
      throw new Error(`[TracerNest-Logger] Security Error: Invalid tablePrefix '${p}'. Table prefixes must be 1-32 alphanumeric characters and underscores only.`);
    }
    if (!p.endsWith('_')) p += '_';
    this.tablePrefix = p;
    this.tableUsers = `${this.tablePrefix}users`;
    this.tableSessions = `${this.tablePrefix}sessions`;
    this.tableAlerts = `${this.tablePrefix}alert_configs`;
    this.tableAudit = `${this.tablePrefix}audit_logs`;
    this.tableMeta = `${this.tablePrefix}system_meta`;
    this.tableLogs = `${this.tablePrefix}logs`;

    // Ensure parent directories exist
    const sqliteDir = dirname(this.sqliteFilePath);
    if (sqliteDir && sqliteDir !== '.' && !existsSync(sqliteDir)) {
      try {
        mkdirSync(sqliteDir, { recursive: true });
      } catch (err: any) {
        console.error(`[TracerNest-Logger] ERROR: Cannot create data directory '${sqliteDir}':`, err?.message || err);
        console.error('[TracerNest-Logger] TIP: In Docker, ensure the directory has write permissions (e.g. `chown -R node:node /app/.tracernest`) or set `dataDir: "/tmp/.tracernest"`.');
      }
    }
    const sqlDir = dirname(this.sqlFilePath);
    if (sqlDir && sqlDir !== '.' && !existsSync(sqlDir)) {
      try {
        mkdirSync(sqlDir, { recursive: true });
      } catch (err: any) {
        console.error(`[TracerNest-Logger] ERROR: Cannot create SQL export directory '${sqlDir}':`, err?.message || err);
      }
    }

    const sqliteExists = existsSync(this.sqliteFilePath);
    if (!NativeDatabaseSync) {
      throw new Error(
        'TracerNest built-in SQLite engine requires Node.js >= 22.5.0 with native node:sqlite. ' +
        'Please upgrade your Node.js runtime to >= 22.5.0 or configure dialect: "mysql".'
      );
    }
    // Initialize Native SQLite (used directly or as ultra-fast local tier)
    try {
      if ((this.dialect === 'mysql' || this.dialect === 'postgres') && !sqliteExists) {
        // In MySQL/PostgreSQL mode without pre-existing SQLite database file, run in-memory tier directly
        this.db = new NativeDatabaseSync(':memory:');
      } else {
        this.db = new NativeDatabaseSync(this.sqliteFilePath);
      }
      this.initTables();
    } catch (err: any) {
      console.error(`[TracerNest-Logger] ERROR: Failed to initialize SQLite storage at '${this.sqliteFilePath}':`, err?.message || err);
      console.error('[TracerNest-Logger] TIP: In Docker containers, ensure the directory is writable by the process user (e.g. `chown -R node:node /app/.tracernest`) or set `dataDir: "/tmp/.tracernest"`.');
      throw err;
    }

    // If sqlFilePath exists on disk and sqlite was missing/freshly initialized, restore data from sql file safely
    if (!options?.skipSqlRestore && this.dialect === 'sqlite' && !sqliteExists && existsSync(this.sqlFilePath) && this.getUserCount() === 0) {
      try {
        const sqlContent = readFileSync(this.sqlFilePath, 'utf8');
        if (sqlContent && sqlContent.trim().length > 0) {
          this.safeRestoreFromSqlFile(sqlContent);
        }
      } catch {
        // Ignore
      }
    }

    // Ensure or retrieve persistent master key for AES-256-GCM encryption
    this.masterKey = this.resolveMasterKey(options?.masterKey);

    // If MySQL or PostgreSQL is configured, initialize remote tables & perform SQLite auto-migration asynchronously
    if (this.dialect === 'mysql') {
      this.initMySql();
    } else if (this.dialect === 'postgres') {
      this.initPostgres();
    }

    // Only sync if sql file doesn't exist or database has data (and dialect is SQLite)
    if (this.dialect === 'sqlite' && (!existsSync(this.sqlFilePath) || this.getUserCount() > 0)) {
      this.syncSqlFile();
    }
  }

  private initTables(): void {
    // 0. Enable WAL journal mode & busy timeout for concurrent read/write resilience in containers & clusters
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = NORMAL;
      `);
    } catch { }

    // 1. Initialize tables with configured tablePrefix (default: logg_vault_)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${this.tableMeta} (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${this.tableUsers} (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_login_at INTEGER,
        must_change_password INTEGER DEFAULT 0,
        token_version INTEGER DEFAULT 1,
        is_active INTEGER DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS ${this.tableSessions} (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_${this.tableSessions}_user ON ${this.tableSessions} (user_id);

      CREATE TABLE IF NOT EXISTS ${this.tableAlerts} (
        id TEXT PRIMARY KEY,
        channel TEXT UNIQUE NOT NULL,
        enabled INTEGER NOT NULL,
        level_threshold TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        iv TEXT NOT NULL,
        auth_tag TEXT NOT NULL,
        salt TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${this.tableAudit} (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        user_id TEXT,
        username TEXT,
        action TEXT NOT NULL,
        ip TEXT,
        details TEXT
      );

      CREATE TABLE IF NOT EXISTS ${this.tableLogs} (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        expires_at INTEGER,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        message TEXT NOT NULL,
        raw TEXT,
        metadata TEXT,
        tags TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_${this.tableLogs}_ts ON ${this.tableLogs} (timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_${this.tableLogs}_level ON ${this.tableLogs} (level);
      CREATE INDEX IF NOT EXISTS idx_${this.tableLogs}_source ON ${this.tableLogs} (source);
      CREATE INDEX IF NOT EXISTS idx_${this.tableLogs}_expires ON ${this.tableLogs} (expires_at);
    `);

    // Ensure must_change_password and token_version columns exist if upgrading existing database
    try {
      this.db.exec(`ALTER TABLE ${this.tableUsers} ADD COLUMN must_change_password INTEGER DEFAULT 0`);
    } catch { }
    try {
      this.db.exec(`ALTER TABLE ${this.tableUsers} ADD COLUMN token_version INTEGER DEFAULT 1`);
    } catch { }
    try {
      this.db.exec(`ALTER TABLE ${this.tableUsers} ADD COLUMN is_active INTEGER DEFAULT 1`);
    } catch { }
    try {
      this.db.exec(`ALTER TABLE ${this.tableLogs} ADD COLUMN expires_at INTEGER`);
    } catch { }
    try {
      this.db.exec(`ALTER TABLE ${this.tableLogs} ADD COLUMN raw TEXT`);
    } catch { }
    try {
      this.db.exec(`ALTER TABLE ${this.tableLogs} ADD COLUMN metadata TEXT`);
    } catch { }
    try {
      this.db.exec(`ALTER TABLE ${this.tableLogs} ADD COLUMN tags TEXT`);
    } catch { }

    // 2. Seamless Migration: If legacy unprefixed tables exist in SQLite, copy records into logg_vault_ tables
    try {
      if (this.tableUsers !== 'users') {
        const oldUsers = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get();
        if (oldUsers) {
          this.db.exec(`INSERT OR IGNORE INTO ${this.tableUsers} SELECT * FROM users`);
        }
      }
      if (this.tableAlerts !== 'alert_configs') {
        const oldAlerts = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='alert_configs'").get();
        if (oldAlerts) {
          this.db.exec(`INSERT OR IGNORE INTO ${this.tableAlerts} SELECT * FROM alert_configs`);
        }
      }
      if (this.tableMeta !== 'system_meta') {
        const oldMeta = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='system_meta'").get();
        if (oldMeta) {
          this.db.exec(`INSERT OR IGNORE INTO ${this.tableMeta} SELECT * FROM system_meta`);
        }
      }
    } catch {
      // Ignore migration errors if legacy tables don't exist
    }
  }

  public async initMySql(): Promise<void> {
    if (this.initMySqlPromise) {
      return this.initMySqlPromise;
    }

    this.initMySqlPromise = (async () => {
      const client = this.mysqlConfig?.pool || this.mysqlConfig?.client;
      if (!client || typeof client.query !== 'function') return;

      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableMeta} (
            \`key\` VARCHAR(191) PRIMARY KEY,
            \`value\` MEDIUMTEXT NOT NULL
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableUsers} (
            id VARCHAR(64) PRIMARY KEY,
            username VARCHAR(191) UNIQUE NOT NULL,
            password_hash VARCHAR(255) NOT NULL,
            salt VARCHAR(64) NOT NULL,
            role VARCHAR(32) NOT NULL,
            created_at BIGINT NOT NULL,
            last_login_at BIGINT NULL,
            must_change_password TINYINT(1) NOT NULL DEFAULT 0,
            token_version INT NOT NULL DEFAULT 1,
            is_active TINYINT(1) NOT NULL DEFAULT 1
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableSessions} (
            id VARCHAR(64) PRIMARY KEY,
            user_id VARCHAR(64) NOT NULL,
            token_version INT NOT NULL DEFAULT 1,
            created_at BIGINT NOT NULL,
            last_activity_at BIGINT NOT NULL,
            expires_at BIGINT NOT NULL,
            revoked TINYINT(1) NOT NULL DEFAULT 0,
            INDEX idx_sessions_user (user_id)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        // Ensure newly introduced columns exist if upgrading package on an existing MySQL database
        try {
          await client.query(`ALTER TABLE ${this.tableUsers} ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0`);
        } catch { }
        try {
          await client.query(`ALTER TABLE ${this.tableUsers} ADD COLUMN token_version INT NOT NULL DEFAULT 1`);
        } catch { }
        try {
          await client.query(`ALTER TABLE ${this.tableUsers} ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1`);
        } catch { }

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableAlerts} (
            id VARCHAR(64) PRIMARY KEY,
            channel VARCHAR(32) UNIQUE NOT NULL,
            enabled TINYINT(1) NOT NULL,
            level_threshold VARCHAR(32) NOT NULL,
            ciphertext TEXT NOT NULL,
            iv VARCHAR(64) NOT NULL,
            auth_tag VARCHAR(64) NOT NULL,
            salt VARCHAR(64) NOT NULL,
            created_at BIGINT NOT NULL,
            updated_at BIGINT NOT NULL
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableAudit} (
            id VARCHAR(64) PRIMARY KEY,
            timestamp BIGINT NOT NULL,
            user_id VARCHAR(64) NULL,
            username VARCHAR(191) NULL,
            action VARCHAR(64) NOT NULL,
            ip VARCHAR(64) NULL,
            details TEXT NULL
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableLogs} (
            id VARCHAR(64) PRIMARY KEY,
            timestamp BIGINT NOT NULL,
            expires_at BIGINT NULL,
            level VARCHAR(16) NOT NULL,
            source VARCHAR(32) NOT NULL,
            message TEXT NOT NULL,
            raw MEDIUMTEXT NULL,
            metadata MEDIUMTEXT NULL,
            tags TEXT NULL,
            INDEX idx_logs_ts (timestamp DESC),
            INDEX idx_logs_level (level),
            INDEX idx_logs_source (source),
            INDEX idx_logs_expires (expires_at)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        // Ensure newly introduced columns exist on logs table if upgrading package
        try { await client.query(`ALTER TABLE ${this.tableLogs} ADD COLUMN expires_at BIGINT NULL`); } catch { }
        try { await client.query(`ALTER TABLE ${this.tableLogs} ADD COLUMN raw MEDIUMTEXT NULL`); } catch { }
        try { await client.query(`ALTER TABLE ${this.tableLogs} ADD COLUMN metadata MEDIUMTEXT NULL`); } catch { }
        try { await client.query(`ALTER TABLE ${this.tableLogs} ADD COLUMN tags TEXT NULL`); } catch { }

        // 2. Automatic SQLite -> MySQL Migration
        // If the developer changed initialization from SQLite to MySQL in app.js, auto-migrate all SQLite data to MySQL
        const sqliteFilePresent = existsSync(this.sqliteFilePath);
        const hasData = this.hasSqliteDataToMigrate();

        if (sqliteFilePresent || hasData) {
          if (hasData) {
            console.log('[TracerNest-Logger] Migrating existing SQLite data to MySQL...');
            await this.migrateSqliteToMySql(client);
            console.log('[TracerNest-Logger] SQLite data migrated to MySQL successfully.');
          }

          // 3. Clean up SQLite database, journals, and SQL dump files, strictly preserving .master.key
          this.deleteSqliteFilesPreservingKey();

          // 4. Switch local fast tier to in-memory SQLite
          try {
            this.db.close();
          } catch { }
          if (NativeDatabaseSync) {
            this.db = new NativeDatabaseSync(':memory:');
            this.stmtInsertLog = undefined;
            this.initTables();
          }
        }

        // 5. Synchronize local fast tier from MySQL
        await this.syncFromMySql(client);
      } catch (err: any) {
        console.warn('[TracerNest-Logger] Notice: MySQL table initialization:', err?.message || err);
      }
    })();

    return this.initMySqlPromise;
  }

  private hasSqliteDataToMigrate(): boolean {
    try {
      const u = (this.db.prepare(`SELECT COUNT(*) as count FROM ${this.tableUsers}`).get() as any)?.count || 0;
      const a = (this.db.prepare(`SELECT COUNT(*) as count FROM ${this.tableAlerts}`).get() as any)?.count || 0;
      const aud = (this.db.prepare(`SELECT COUNT(*) as count FROM ${this.tableAudit}`).get() as any)?.count || 0;
      const l = (this.db.prepare(`SELECT COUNT(*) as count FROM ${this.tableLogs}`).get() as any)?.count || 0;
      const m = (this.db.prepare(`SELECT COUNT(*) as count FROM ${this.tableMeta}`).get() as any)?.count || 0;
      return (u + a + aud + l + m) > 0;
    } catch {
      return false;
    }
  }

  private async migrateSqliteToMySql(client: any): Promise<void> {
    try {
      // 1. Users
      const users = this.db.prepare(`SELECT * FROM ${this.tableUsers}`).all() as any[];
      for (const u of users) {
        await client.query(`
          INSERT INTO ${this.tableUsers}
            (id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            password_hash = VALUES(password_hash),
            salt = VALUES(salt),
            role = VALUES(role),
            last_login_at = VALUES(last_login_at),
            must_change_password = VALUES(must_change_password),
            token_version = VALUES(token_version)
        `, [
          u.id,
          u.username,
          u.password_hash,
          u.salt,
          u.role,
          u.created_at,
          u.last_login_at ?? null,
          u.must_change_password ?? 0,
          u.token_version ?? 1
        ]);
      }

      // 2. Alert configurations
      const alerts = this.db.prepare(`SELECT * FROM ${this.tableAlerts}`).all() as any[];
      for (const a of alerts) {
        await client.query(`
          INSERT INTO ${this.tableAlerts}
            (id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            enabled = VALUES(enabled),
            level_threshold = VALUES(level_threshold),
            ciphertext = VALUES(ciphertext),
            iv = VALUES(iv),
            auth_tag = VALUES(auth_tag),
            salt = VALUES(salt),
            updated_at = VALUES(updated_at)
        `, [
          a.id,
          a.channel,
          a.enabled,
          a.level_threshold,
          a.ciphertext,
          a.iv,
          a.auth_tag,
          a.salt,
          a.created_at,
          a.updated_at
        ]);
      }

      // 3. Audit logs
      const audits = this.db.prepare(`SELECT * FROM ${this.tableAudit}`).all() as any[];
      for (const aud of audits) {
        await client.query(`
          INSERT INTO ${this.tableAudit}
            (id, timestamp, user_id, username, action, ip, details)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            action = VALUES(action),
            details = VALUES(details)
        `, [
          aud.id,
          aud.timestamp,
          aud.user_id ?? null,
          aud.username ?? null,
          aud.action,
          aud.ip ?? null,
          aud.details ?? null
        ]);
      }

      // 4. Telemetry and HTTP logs
      const logs = this.db.prepare(`SELECT * FROM ${this.tableLogs}`).all() as any[];
      for (const l of logs) {
        await client.query(`
          INSERT INTO ${this.tableLogs}
            (id, timestamp, expires_at, level, source, message, raw, metadata, tags)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            timestamp = VALUES(timestamp),
            expires_at = VALUES(expires_at),
            level = VALUES(level),
            source = VALUES(source),
            message = VALUES(message),
            raw = VALUES(raw),
            metadata = VALUES(metadata),
            tags = VALUES(tags)
        `, [
          l.id,
          l.timestamp,
          l.expires_at ?? null,
          l.level,
          l.source,
          l.message,
          l.raw ?? null,
          l.metadata ?? null,
          l.tags ?? null
        ]);
      }

      // 5. System metadata (excluding master_key)
      const metas = this.db.prepare(`SELECT * FROM ${this.tableMeta}`).all() as any[];
      for (const m of metas) {
        if (m.key === 'master_key') continue;
        await client.query(`
          INSERT INTO ${this.tableMeta} (\`key\`, \`value\`)
          VALUES (?, ?)
          ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`)
        `, [m.key, m.value]);
      }
    } catch (err: any) {
      console.error('[TracerNest-Logger] ERROR during SQLite -> MySQL migration:', err?.message || err);
      throw err;
    }
  }

  private deleteSqliteFilesPreservingKey(): void {
    try {
      // 1. Close current db so Windows releases file locks
      try {
        this.db.close();
      } catch { }

      // 2. Remove primary SQLite file and its journals/dumps (strictly targeted, never deletes adjacent third-party database files)
      const directFiles = [
        this.sqliteFilePath,
        `${this.sqliteFilePath}-wal`,
        `${this.sqliteFilePath}-shm`,
        this.sqlFilePath
      ];

      for (const filePath of directFiles) {
        try {
          if (filePath && existsSync(filePath)) {
            // Strictly protect master key file under all circumstances
            if (filePath.endsWith('.key') || filePath.includes('master-key') || filePath.includes('master.key')) {
              continue;
            }
            unlinkSync(filePath);
          }
        } catch { }
      }

      // 3. Verify that .master.key remains safely on disk
      if (existsSync(this.keyFilePath)) {
        console.log(`[TracerNest-Logger] SQLite files cleaned up. Master encryption key preserved at '${this.keyFilePath}'.`);
      }
    } catch (err: any) {
      console.warn('[TracerNest-Logger] Notice: SQLite file cleanup:', err?.message || err);
    }
  }

  private async syncFromMySql(client: any): Promise<void> {
    try {
      const helper = async (sql: string, params: any[] = []) => {
        const res = await client.query(sql, params);
        if (Array.isArray(res)) {
          return Array.isArray(res[0]) ? res[0] : res;
        }
        return res?.rows || [];
      };

      // Users
      const users = await helper(`SELECT * FROM ${this.tableUsers}`);
      if (Array.isArray(users) && users.length > 0) {
        const stmt = this.db.prepare(`
          INSERT OR REPLACE INTO ${this.tableUsers}
          (id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const u of users) {
          stmt.run(
            u.id,
            u.username,
            u.password_hash || u.passwordHash,
            u.salt,
            u.role,
            Number(u.created_at || u.createdAt),
            u.last_login_at ? Number(u.last_login_at) : null,
            u.must_change_password ? 1 : 0,
            u.token_version != null ? Number(u.token_version) : 1
          );
        }
      }

      // Alerts
      const alerts = await helper(`SELECT * FROM ${this.tableAlerts}`);
      if (Array.isArray(alerts) && alerts.length > 0) {
        const stmt = this.db.prepare(`
          INSERT OR REPLACE INTO ${this.tableAlerts}
          (id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const a of alerts) {
          stmt.run(
            a.id,
            a.channel,
            a.enabled ? 1 : 0,
            a.level_threshold || a.levelThreshold,
            a.ciphertext,
            a.iv,
            a.auth_tag || a.authTag,
            a.salt,
            Number(a.created_at || a.createdAt),
            Number(a.updated_at || a.updatedAt)
          );
        }
      }

      // System Meta
      const metas = await helper(`SELECT * FROM ${this.tableMeta}`);
      if (Array.isArray(metas) && metas.length > 0) {
        const stmt = this.db.prepare(`
          INSERT OR REPLACE INTO ${this.tableMeta} (key, value)
          VALUES (?, ?)
        `);
        for (const m of metas) {
          if (m.key === 'master_key') continue;
          stmt.run(m.key, m.value);
        }
      }

      // Active Logs
      const now = Date.now();
      const logs = await helper(`
        SELECT * FROM ${this.tableLogs}
        WHERE expires_at IS NULL OR expires_at > ?
        ORDER BY timestamp DESC
        LIMIT 5000
      `, [now]);
      if (Array.isArray(logs) && logs.length > 0) {
        const stmt = this.db.prepare(`
          INSERT OR REPLACE INTO ${this.tableLogs}
          (id, timestamp, expires_at, level, source, message, raw, metadata, tags)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const l of logs) {
          stmt.run(
            l.id,
            Number(l.timestamp),
            l.expires_at ? Number(l.expires_at) : null,
            l.level,
            l.source,
            l.message,
            l.raw || null,
            l.metadata ? (typeof l.metadata === 'string' ? l.metadata : JSON.stringify(l.metadata)) : null,
            l.tags ? (typeof l.tags === 'string' ? l.tags : JSON.stringify(l.tags)) : null
          );
        }
      }
    } catch (err: any) {
      console.warn('[TracerNest-Logger] Notice: MySQL fast-tier synchronization:', err?.message || err);
    }
  }

  private trackRemoteWrite<T>(promise: Promise<T>): Promise<T> {
    this.pendingRemoteWrites.add(promise);
    return promise.finally(() => {
      this.pendingRemoteWrites.delete(promise);
    });
  }

  public async flushPendingWrites(): Promise<void> {
    if (this.initMySqlPromise) {
      try { await this.initMySqlPromise; } catch { }
    }
    if (this.initPostgresPromise) {
      try { await this.initPostgresPromise; } catch { }
    }
    if (this.pendingRemoteWrites.size > 0) {
      await Promise.allSettled(Array.from(this.pendingRemoteWrites));
    }
  }

  private executeMySqlQuery(sql: string, params: any[] = []): Promise<any> {
    if (this.dialect !== 'mysql') return Promise.resolve();
    const client = this.mysqlConfig?.pool || this.mysqlConfig?.client;
    if (client && typeof client.query === 'function') {
      return this.trackRemoteWrite((async () => {
        try {
          return await client.query(sql, params);
        } catch (err: any) {
          this.recordStorageError('mysql', err);
          console.warn('[LogVault] MySQL query warning:', err?.message || err);
        }
      })());
    }
    return Promise.resolve();
  }

  private getTimescaleConfig(): TimescaleDbConfig | null {
    const raw = this.postgresConfig?.timescaledb;
    if (!raw) return null;
    if (raw === true) return { enabled: true };
    if (typeof raw === 'object') {
      return { enabled: raw.enabled !== false, ...raw };
    }
    return null;
  }

  private initPgPool(): void {
    const external = this.postgresConfig?.pool || this.postgresConfig?.client;
    if (external && typeof external.query === 'function') {
      this.pgPool = external;
      this.ownsPgPool = false;
      return;
    }
    if (this.postgresConfig && (this.postgresConfig.connectionString || this.postgresConfig.url || this.postgresConfig.host)) {
      this.pgPool = new PgPool(this.postgresConfig);
      this.ownsPgPool = true;
    }
  }

  private getPgClient(): PgQueryable | undefined {
    return this.pgPool || this.postgresConfig?.pool || this.postgresConfig?.client;
  }

  private parseIntervalToMs(interval: string | number): number | null {
    if (typeof interval === 'number' && !isNaN(interval) && interval > 0) {
      return Math.floor(interval);
    }
    if (typeof interval === 'string') {
      const m = interval.trim().match(/^(\d+)\s*(ms|millisecond|milliseconds|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mon|month|months|y|yr|yrs|year|years)$/i);
      if (!m) return null;
      const val = parseInt(m[1], 10);
      const unit = m[2].toLowerCase();
      if (unit.startsWith('ms') || unit.startsWith('milli')) return val;
      if (unit.startsWith('s')) return val * 1000;
      if (unit === 'm' || unit.startsWith('min')) return val * 60_000;
      if (unit.startsWith('h')) return val * 3_600_000;
      if (unit.startsWith('d')) return val * 86_400_000;
      if (unit.startsWith('w')) return val * 7 * 86_400_000;
      if (unit.startsWith('mo')) return val * 30 * 86_400_000;
      if (unit.startsWith('y')) return val * 365 * 86_400_000;
    }
    return null;
  }

  private sanitizePgInterval(interval: string | number): string | null {
    if (typeof interval === 'number' && !isNaN(interval) && interval > 0) {
      return `${Math.floor(interval)} milliseconds`;
    }
    if (typeof interval === 'string') {
      const trimmed = interval.trim();
      if (/^\d+\s+(microseconds?|milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|years?)$/i.test(trimmed)) {
        return trimmed;
      }
      const ms = this.parseIntervalToMs(trimmed);
      if (ms !== null) return `${ms} milliseconds`;
    }
    return null;
  }

  public isTimescaleDbActive(): boolean {
    return this.timescaledbActive;
  }

  public async initPostgres(): Promise<void> {
    if (this.initPostgresPromise) {
      return this.initPostgresPromise;
    }

    this.initPostgresPromise = (async () => {
      const client = this.getPgClient();
      if (!client || typeof client.query !== 'function') return;

      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableMeta} (
            "key" VARCHAR(191) PRIMARY KEY,
            "value" TEXT NOT NULL
          );
        `);

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableUsers} (
            id VARCHAR(64) PRIMARY KEY,
            username VARCHAR(191) UNIQUE NOT NULL,
            password_hash VARCHAR(255) NOT NULL,
            salt VARCHAR(64) NOT NULL,
            role VARCHAR(32) NOT NULL,
            created_at BIGINT NOT NULL,
            last_login_at BIGINT NULL,
            must_change_password SMALLINT NOT NULL DEFAULT 0,
            token_version INTEGER NOT NULL DEFAULT 1,
            is_active SMALLINT NOT NULL DEFAULT 1
          );
        `);

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableSessions} (
            id VARCHAR(64) PRIMARY KEY,
            user_id VARCHAR(64) NOT NULL,
            token_version INTEGER NOT NULL DEFAULT 1,
            created_at BIGINT NOT NULL,
            last_activity_at BIGINT NOT NULL,
            expires_at BIGINT NOT NULL,
            revoked SMALLINT NOT NULL DEFAULT 0
          );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_${this.tableSessions}_user ON ${this.tableSessions} (user_id);`);

        try {
          await client.query(`ALTER TABLE ${this.tableUsers} ADD COLUMN IF NOT EXISTS must_change_password SMALLINT NOT NULL DEFAULT 0`);
        } catch { }
        try {
          await client.query(`ALTER TABLE ${this.tableUsers} ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1`);
        } catch { }
        try {
          await client.query(`ALTER TABLE ${this.tableUsers} ADD COLUMN IF NOT EXISTS is_active SMALLINT NOT NULL DEFAULT 1`);
        } catch { }

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableAlerts} (
            id VARCHAR(64) PRIMARY KEY,
            channel VARCHAR(32) UNIQUE NOT NULL,
            enabled SMALLINT NOT NULL,
            level_threshold VARCHAR(32) NOT NULL,
            ciphertext TEXT NOT NULL,
            iv VARCHAR(64) NOT NULL,
            auth_tag VARCHAR(64) NOT NULL,
            salt VARCHAR(64) NOT NULL,
            created_at BIGINT NOT NULL,
            updated_at BIGINT NOT NULL
          );
        `);

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableAudit} (
            id VARCHAR(64) NOT NULL,
            timestamp BIGINT NOT NULL,
            user_id VARCHAR(64) NULL,
            username VARCHAR(191) NULL,
            action VARCHAR(64) NOT NULL,
            ip VARCHAR(64) NULL,
            details TEXT NULL,
            PRIMARY KEY (id, timestamp)
          );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_${this.tableAudit}_ts ON ${this.tableAudit} (timestamp DESC)`);

        const extraTimeColDef = this.pgUseTimestamptz
          ? `${this.pgTimeColumn} TIMESTAMPTZ NOT NULL DEFAULT NOW(),`
          : '';

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${this.tableLogs} (
            id VARCHAR(64) NOT NULL,
            timestamp BIGINT NOT NULL,
            ${extraTimeColDef}
            expires_at BIGINT NULL,
            level VARCHAR(16) NOT NULL,
            source VARCHAR(32) NOT NULL,
            message TEXT NOT NULL,
            raw TEXT NULL,
            metadata TEXT NULL,
            tags TEXT NULL,
            PRIMARY KEY (id, ${this.pgTimeColumn})
          );
        `);

        // Ensure newly introduced columns exist on logs table if upgrading package
        try { await client.query(`ALTER TABLE ${this.tableLogs} ADD COLUMN IF NOT EXISTS expires_at BIGINT NULL`); } catch { }
        try { await client.query(`ALTER TABLE ${this.tableLogs} ADD COLUMN IF NOT EXISTS raw TEXT NULL`); } catch { }
        try { await client.query(`ALTER TABLE ${this.tableLogs} ADD COLUMN IF NOT EXISTS metadata TEXT NULL`); } catch { }
        try { await client.query(`ALTER TABLE ${this.tableLogs} ADD COLUMN IF NOT EXISTS tags TEXT NULL`); } catch { }
        if (this.pgUseTimestamptz) {
          try { await client.query(`ALTER TABLE ${this.tableLogs} ADD COLUMN IF NOT EXISTS ${this.pgTimeColumn} TIMESTAMPTZ NOT NULL DEFAULT NOW()`); } catch { }
        }

        await client.query(`CREATE INDEX IF NOT EXISTS idx_${this.tableLogs}_ts ON ${this.tableLogs} (${this.pgTimeColumn} DESC)`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_${this.tableLogs}_level ON ${this.tableLogs} (level)`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_${this.tableLogs}_source ON ${this.tableLogs} (source)`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_${this.tableLogs}_expires ON ${this.tableLogs} (expires_at)`);

        // Optional TimescaleDB hypertables, chunk intervals & retention policies
        await this.setupTimescaleDb(client);

        // Automatic SQLite -> PostgreSQL Migration
        const sqliteFilePresent = existsSync(this.sqliteFilePath);
        const hasData = this.hasSqliteDataToMigrate();

        if (sqliteFilePresent || hasData) {
          if (hasData) {
            console.log('[TracerNest-Logger] Migrating existing SQLite data to PostgreSQL...');
            await this.migrateSqliteToPostgres(client);
            console.log('[TracerNest-Logger] SQLite data migrated to PostgreSQL successfully.');
          }

          this.deleteSqliteFilesPreservingKey();
          if (!NativeDatabaseSync) {
            throw new Error(
              'TracerNest built-in SQLite engine requires Node.js >= 22.5.0 with native node:sqlite. ' +
              'Please upgrade your Node.js runtime to >= 22.5.0 or configure dialect: "mysql".'
            );
          }

          try {
            this.db.close();
          } catch { }
          this.db = new NativeDatabaseSync(':memory:');
          this.stmtInsertLog = undefined;
          this.initTables();
        }

        await this.syncFromPostgres(client);
        this.postgresConnected = true;
        this.lastPostgresError = undefined;
      } catch (err: any) {
        this.postgresConnected = false;
        this.lastPostgresError = err?.message || String(err);
        console.warn('[TracerNest-Logger] Notice: PostgreSQL table initialization:', this.lastPostgresError);
      }
    })();

    return this.initPostgresPromise;
  }

  private async setupTimescaleDb(client: PgQueryable): Promise<void> {
    const tsCfg = this.getTimescaleConfig();
    if (!tsCfg || !tsCfg.enabled) return;

    try {
      if (tsCfg.createExtension) {
        try {
          await client.query('CREATE EXTENSION IF NOT EXISTS timescaledb CASCADE');
        } catch { }
      }

      const extRes = await client.query("SELECT extname FROM pg_extension WHERE extname = 'timescaledb'");
      const hasExtension = Array.isArray(extRes?.rows) && extRes.rows.length > 0;
      if (!hasExtension) {
        const msg = '[TracerNest-Logger] TimescaleDB extension is not installed on this PostgreSQL server; falling back to standard PostgreSQL tables.';
        if (tsCfg.strict) {
          throw new Error(msg);
        }
        console.warn(msg);
        return;
      }

      this.timescaledbActive = true;
      const targets = tsCfg.hypertables && tsCfg.hypertables.length > 0 ? tsCfg.hypertables : ['logs'];
      const migrateData = tsCfg.migrateData !== false;

      for (const target of targets) {
        const tableName = target === 'audit' ? this.tableAudit : this.tableLogs;
        const timeCol = target === 'audit' ? 'timestamp' : this.pgTimeColumn;
        const isTimestamptz = target === 'logs' && this.pgUseTimestamptz;

        if (tsCfg.chunkTimeInterval !== undefined) {
          if (isTimestamptz) {
            const pgInterval = this.sanitizePgInterval(tsCfg.chunkTimeInterval);
            if (pgInterval) {
              await client.query(
                `SELECT create_hypertable($1, $2, chunk_time_interval => INTERVAL '${pgInterval}', if_not_exists => TRUE, migrate_data => $3)`,
                [tableName, timeCol, migrateData]
              );
            } else {
              await client.query(
                `SELECT create_hypertable($1, $2, if_not_exists => TRUE, migrate_data => $3)`,
                [tableName, timeCol, migrateData]
              );
            }
          } else {
            const chunkMs = this.parseIntervalToMs(tsCfg.chunkTimeInterval);
            if (chunkMs !== null) {
              await client.query(
                `SELECT create_hypertable($1, $2, chunk_time_interval => $3::BIGINT, if_not_exists => TRUE, migrate_data => $4)`,
                [tableName, timeCol, chunkMs, migrateData]
              );
            } else {
              await client.query(
                `SELECT create_hypertable($1, $2, if_not_exists => TRUE, migrate_data => $3)`,
                [tableName, timeCol, migrateData]
              );
            }
          }
        } else {
          await client.query(
            `SELECT create_hypertable($1, $2, if_not_exists => TRUE, migrate_data => $3)`,
            [tableName, timeCol, migrateData]
          );
        }

        if (tsCfg.retentionInterval !== undefined) {
          if (isTimestamptz) {
            const pgInterval = this.sanitizePgInterval(tsCfg.retentionInterval);
            if (pgInterval) {
              await client.query(
                `SELECT add_retention_policy($1, drop_after => INTERVAL '${pgInterval}', if_not_exists => TRUE)`,
                [tableName]
              );
            }
          } else {
            const retMs = this.parseIntervalToMs(tsCfg.retentionInterval);
            if (retMs !== null) {
              const fnName = `${this.tablePrefix}unix_now_ms`;
              await client.query(
                `CREATE OR REPLACE FUNCTION ${fnName}() RETURNS BIGINT LANGUAGE SQL STABLE AS $$ SELECT (EXTRACT(EPOCH FROM now()) * 1000)::BIGINT; $$`
              );
              await client.query(
                `SELECT set_integer_now_func($1, $2, replace_if_exists => TRUE)`,
                [tableName, fnName]
              );
              await client.query(
                `SELECT add_retention_policy($1, drop_after => $2::BIGINT, if_not_exists => TRUE)`,
                [tableName, retMs]
              );
            }
          }
        }
      }
    } catch (err: any) {
      if (tsCfg.strict) {
        throw err;
      }
      console.warn('[TracerNest-Logger] Notice: TimescaleDB configuration warning:', err?.message || err);
    }
  }

  private async migrateSqliteToPostgres(client: PgQueryable): Promise<void> {
    try {
      const users = this.db.prepare(`SELECT * FROM ${this.tableUsers}`).all() as any[];
      for (const u of users) {
        await client.query(`
          INSERT INTO ${this.tableUsers}
            (id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (id) DO UPDATE SET
            password_hash = EXCLUDED.password_hash,
            salt = EXCLUDED.salt,
            role = EXCLUDED.role,
            last_login_at = EXCLUDED.last_login_at,
            must_change_password = EXCLUDED.must_change_password,
            token_version = EXCLUDED.token_version
        `, [
          u.id,
          u.username,
          u.password_hash,
          u.salt,
          u.role,
          u.created_at,
          u.last_login_at ?? null,
          u.must_change_password ?? 0,
          u.token_version ?? 1
        ]);
      }

      const alerts = this.db.prepare(`SELECT * FROM ${this.tableAlerts}`).all() as any[];
      for (const a of alerts) {
        await client.query(`
          INSERT INTO ${this.tableAlerts}
            (id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          ON CONFLICT (channel) DO UPDATE SET
            enabled = EXCLUDED.enabled,
            level_threshold = EXCLUDED.level_threshold,
            ciphertext = EXCLUDED.ciphertext,
            iv = EXCLUDED.iv,
            auth_tag = EXCLUDED.auth_tag,
            salt = EXCLUDED.salt,
            updated_at = EXCLUDED.updated_at
        `, [
          a.id,
          a.channel,
          a.enabled,
          a.level_threshold,
          a.ciphertext,
          a.iv,
          a.auth_tag,
          a.salt,
          a.created_at,
          a.updated_at
        ]);
      }

      const audits = this.db.prepare(`SELECT * FROM ${this.tableAudit}`).all() as any[];
      for (const aud of audits) {
        await client.query(`
          INSERT INTO ${this.tableAudit}
            (id, timestamp, user_id, username, action, ip, details)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (id, timestamp) DO UPDATE SET
            action = EXCLUDED.action,
            details = EXCLUDED.details
        `, [
          aud.id,
          aud.timestamp,
          aud.user_id ?? null,
          aud.username ?? null,
          aud.action,
          aud.ip ?? null,
          aud.details ?? null
        ]);
      }

      const logs = this.db.prepare(`SELECT * FROM ${this.tableLogs}`).all() as any[];
      for (const l of logs) {
        if (this.pgUseTimestamptz) {
          await client.query(`
            INSERT INTO ${this.tableLogs}
              (id, timestamp, ${this.pgTimeColumn}, expires_at, level, source, message, raw, metadata, tags)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT (id, ${this.pgTimeColumn}) DO UPDATE SET
              timestamp = EXCLUDED.timestamp,
              expires_at = EXCLUDED.expires_at,
              level = EXCLUDED.level,
              source = EXCLUDED.source,
              message = EXCLUDED.message,
              raw = EXCLUDED.raw,
              metadata = EXCLUDED.metadata,
              tags = EXCLUDED.tags
          `, [
            l.id,
            l.timestamp,
            new Date(Number(l.timestamp)).toISOString(),
            l.expires_at ?? null,
            l.level,
            l.source,
            l.message,
            l.raw ?? null,
            l.metadata ?? null,
            l.tags ?? null
          ]);
        } else {
          await client.query(`
            INSERT INTO ${this.tableLogs}
              (id, timestamp, expires_at, level, source, message, raw, metadata, tags)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (id, timestamp) DO UPDATE SET
              expires_at = EXCLUDED.expires_at,
              level = EXCLUDED.level,
              source = EXCLUDED.source,
              message = EXCLUDED.message,
              raw = EXCLUDED.raw,
              metadata = EXCLUDED.metadata,
              tags = EXCLUDED.tags
          `, [
            l.id,
            l.timestamp,
            l.expires_at ?? null,
            l.level,
            l.source,
            l.message,
            l.raw ?? null,
            l.metadata ?? null,
            l.tags ?? null
          ]);
        }
      }

      const metas = this.db.prepare(`SELECT * FROM ${this.tableMeta}`).all() as any[];
      for (const m of metas) {
        if (m.key === 'master_key') continue;
        await client.query(`
          INSERT INTO ${this.tableMeta} ("key", "value")
          VALUES ($1, $2)
          ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"
        `, [m.key, m.value]);
      }
    } catch (err: any) {
      console.error('[TracerNest-Logger] ERROR during SQLite -> PostgreSQL migration:', err?.message || err);
      throw err;
    }
  }

  private async syncFromPostgres(client: PgQueryable): Promise<void> {
    try {
      const helper = async (sql: string, params: any[] = []) => {
        const res = await client.query(sql, params);
        return res?.rows || [];
      };

      const users = await helper(`SELECT * FROM ${this.tableUsers}`);
      if (Array.isArray(users) && users.length > 0) {
        const stmt = this.db.prepare(`
          INSERT OR REPLACE INTO ${this.tableUsers}
          (id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const u of users) {
          stmt.run(
            u.id,
            u.username,
            u.password_hash || u.passwordHash,
            u.salt,
            u.role,
            Number(u.created_at || u.createdAt),
            u.last_login_at ? Number(u.last_login_at) : null,
            u.must_change_password ? 1 : 0,
            u.token_version != null ? Number(u.token_version) : 1
          );
        }
      }

      const alerts = await helper(`SELECT * FROM ${this.tableAlerts}`);
      if (Array.isArray(alerts) && alerts.length > 0) {
        const stmt = this.db.prepare(`
          INSERT OR REPLACE INTO ${this.tableAlerts}
          (id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const a of alerts) {
          stmt.run(
            a.id,
            a.channel,
            a.enabled ? 1 : 0,
            a.level_threshold || a.levelThreshold,
            a.ciphertext,
            a.iv,
            a.auth_tag || a.authTag,
            a.salt,
            Number(a.created_at || a.createdAt),
            Number(a.updated_at || a.updatedAt)
          );
        }
      }

      const metas = await helper(`SELECT * FROM ${this.tableMeta}`);
      if (Array.isArray(metas) && metas.length > 0) {
        const stmt = this.db.prepare(`
          INSERT OR REPLACE INTO ${this.tableMeta} (key, value)
          VALUES (?, ?)
        `);
        for (const m of metas) {
          if (m.key === 'master_key') continue;
          stmt.run(m.key, m.value);
        }
      }

      const now = Date.now();
      const logs = await helper(`
        SELECT * FROM ${this.tableLogs}
        WHERE expires_at IS NULL OR expires_at > $1
        ORDER BY ${this.pgTimeColumn} DESC
        LIMIT 5000
      `, [now]);
      if (Array.isArray(logs) && logs.length > 0) {
        const stmt = this.db.prepare(`
          INSERT OR REPLACE INTO ${this.tableLogs}
          (id, timestamp, expires_at, level, source, message, raw, metadata, tags)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const l of logs) {
          stmt.run(
            l.id,
            Number(l.timestamp),
            l.expires_at ? Number(l.expires_at) : null,
            l.level,
            l.source,
            l.message,
            l.raw || null,
            l.metadata ? (typeof l.metadata === 'string' ? l.metadata : JSON.stringify(l.metadata)) : null,
            l.tags ? (typeof l.tags === 'string' ? l.tags : JSON.stringify(l.tags)) : null
          );
        }
      }
    } catch (err: any) {
      console.warn('[TracerNest-Logger] Notice: PostgreSQL fast-tier synchronization:', err?.message || err);
    }
  }

  private executePostgresQuery(sql: string, params: any[] = []): Promise<any> {
    if (this.dialect !== 'postgres') return Promise.resolve();
    return this.trackRemoteWrite((async () => {
      if (this.initPostgresPromise) {
        try {
          await this.initPostgresPromise;
        } catch { }
      }
      const client = this.getPgClient();
      if (client && typeof client.query === 'function') {
        try {
          const res = await client.query(sql, params);
          this.postgresConnected = true;
          this.lastPostgresError = undefined;
          this.recordStorageSuccess();
          return res;
        } catch (err: any) {
          this.lastPostgresError = err?.message || String(err);
          this.recordStorageError('postgres', err);
          console.warn('[LogVault] PostgreSQL query warning:', this.lastPostgresError);
        }
      }
    })());
  }

  /**
   * Resolves the persistent AES-256-GCM encryption key.
   * SEC-08 Hardening: The master key is strictly managed OUTSIDE the database table,
   * preferring user configuration (options.masterKey / config.secret)
   * or an independent .master.key file with restricted file permissions (0600).
   * It is never stored in system_meta or dumped into .sql artifacts.
   */
  private resolveMasterKey(providedKey?: string): string {
    // 1. User-supplied key via initialization options (options.masterKey / config.secret)
    const explicitKey = (providedKey || '').trim();

    if (explicitKey.length >= 16) {
      this.purgeLegacyDbMasterKey();
      return explicitKey;
    }
    if (explicitKey.length > 0) {
      this.purgeLegacyDbMasterKey();
      return createHash('sha256').update(explicitKey).digest('hex');
    }

    // 2. Check independent external key file on disk (outside the SQLite / MySQL database)
    try {
      if (existsSync(this.keyFilePath)) {
        const fileKey = readFileSync(this.keyFilePath, 'utf8').trim();
        if (fileKey && fileKey.length >= 16) {
          this.purgeLegacyDbMasterKey();
          return fileKey;
        }
      }
    } catch { }

    // 3. Backward-compatible migration: check if an existing installation had master_key stored in system_meta
    let existingMetaKey: string | undefined;
    try {
      const row = this.db.prepare(`SELECT value FROM ${this.tableMeta} WHERE key = ?`).get('master_key') as { value?: string } | undefined;
      if (row && row.value && row.value.trim().length >= 16) {
        existingMetaKey = row.value.trim();
      }
    } catch { }

    const resolvedKey = existingMetaKey || CryptoSecurity.generateSecret(32);

    // Save key to independent external key file outside the database with mode 0600
    try {
      const keyDir = dirname(this.keyFilePath);
      if (keyDir && keyDir !== '.' && !existsSync(keyDir)) {
        mkdirSync(keyDir, { recursive: true });
      }
      writeFileSync(this.keyFilePath, resolvedKey, { encoding: 'utf8', mode: 0o600 });
    } catch (err: any) {
      console.warn('[TracerNest-Logger] Notice: Could not write independent .master.key file:', err?.message || err);
    }

    // Purge master_key from SQLite and MySQL tables to close SEC-08 vulnerability
    this.purgeLegacyDbMasterKey();

    return resolvedKey;
  }

  private purgeLegacyDbMasterKey(): void {
    try {
      this.db.prepare(`DELETE FROM ${this.tableMeta} WHERE key = ?`).run('master_key');
      this.executeMySqlQuery(`DELETE FROM ${this.tableMeta} WHERE \`key\` = ?`, ['master_key']);
      if (this.initPostgresPromise) {
        this.executePostgresQuery(`DELETE FROM ${this.tableMeta} WHERE "key" = $1`, ['master_key']);
      }
    } catch { }
  }

  public getMasterKey(): string {
    return this.masterKey;
  }

  // --- Users CRUD ---

  public getUserCount(): number {
    const row = this.db.prepare(`SELECT COUNT(*) as count FROM ${this.tableUsers}`).get() as { count: number };
    return row.count;
  }

  private mapUserRow(row: any): User {
    return {
      id: row.id,
      username: row.username,
      passwordHash: row.password_hash,
      salt: row.salt,
      role: row.role,
      createdAt: Number(row.created_at),
      lastLoginAt: row.last_login_at ? Number(row.last_login_at) : undefined,
      mustChangePassword: Boolean(row.must_change_password),
      tokenVersion: row.token_version != null ? Number(row.token_version) : 1,
      isActive: row.is_active == null ? true : Boolean(row.is_active)
    };
  }

  public createUser(user: User): UserProfile {
    const mustChange = user.mustChangePassword ? 1 : 0;
    const tokenVersion = user.tokenVersion || 1;
    const isActive = user.isActive === false ? 0 : 1;
    this.db.prepare(`
      INSERT INTO ${this.tableUsers} (id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      user.id,
      user.username.toLowerCase(),
      user.passwordHash,
      user.salt,
      user.role.toLowerCase(),
      user.createdAt,
      user.lastLoginAt ?? null,
      mustChange,
      tokenVersion,
      isActive
    );

    this.executeMySqlQuery(`
      REPLACE INTO ${this.tableUsers} (id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [user.id, user.username.toLowerCase(), user.passwordHash, user.salt, user.role.toLowerCase(), user.createdAt, user.lastLoginAt ?? null, mustChange, tokenVersion, isActive]);

    this.executePostgresQuery(`
      INSERT INTO ${this.tableUsers} (id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version, is_active)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (id) DO UPDATE SET
        username = EXCLUDED.username,
        password_hash = EXCLUDED.password_hash,
        salt = EXCLUDED.salt,
        role = EXCLUDED.role,
        last_login_at = EXCLUDED.last_login_at,
        must_change_password = EXCLUDED.must_change_password,
        token_version = EXCLUDED.token_version,
        is_active = EXCLUDED.is_active
    `, [user.id, user.username.toLowerCase(), user.passwordHash, user.salt, user.role.toLowerCase(), user.createdAt, user.lastLoginAt ?? null, mustChange, tokenVersion, isActive]);

    this.syncSqlFile();

    return {
      id: user.id,
      username: user.username,
      role: user.role,
      permissions: [],
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt,
      mustChangePassword: Boolean(mustChange),
      tokenVersion,
      isActive: Boolean(isActive)
    };
  }

  public getUserByUsername(username: string): User | null {
    const row = this.db.prepare(`SELECT * FROM ${this.tableUsers} WHERE username = ?`).get(username.toLowerCase()) as any;
    return row ? this.mapUserRow(row) : null;
  }

  public getUserById(id: string): User | null {
    const row = this.db.prepare(`SELECT * FROM ${this.tableUsers} WHERE id = ?`).get(id) as any;
    return row ? this.mapUserRow(row) : null;
  }

  public listUsers(): UserProfile[] {
    const rows = this.db.prepare(`SELECT id, username, role, created_at, last_login_at, must_change_password, token_version, is_active FROM ${this.tableUsers} ORDER BY created_at ASC`).all() as any[];
    return rows.map(r => ({
      id: r.id,
      username: r.username,
      role: r.role,
      permissions: [],
      createdAt: Number(r.created_at),
      lastLoginAt: r.last_login_at ? Number(r.last_login_at) : undefined,
      mustChangePassword: Boolean(r.must_change_password),
      tokenVersion: r.token_version != null ? Number(r.token_version) : 1,
      isActive: r.is_active == null ? true : Boolean(r.is_active)
    }));
  }

  public deleteUser(id: string): boolean {
    this.revokeSessionsByUser(id);
    const res = this.db.prepare(`DELETE FROM ${this.tableUsers} WHERE id = ?`).run(id);
    const deleted = (res as any).changes > 0;
    if (deleted) {
      this.executeMySqlQuery(`DELETE FROM ${this.tableUsers} WHERE id = ?`, [id]);
      this.executePostgresQuery(`DELETE FROM ${this.tableUsers} WHERE id = $1`, [id]);
      this.syncSqlFile();
    }
    return deleted;
  }

  public clearAllUsers(): void {
    this.db.exec(`DELETE FROM ${this.tableSessions}`);
    this.db.exec(`DELETE FROM ${this.tableUsers}`);
    this.executeMySqlQuery(`DELETE FROM ${this.tableSessions}`);
    this.executeMySqlQuery(`DELETE FROM ${this.tableUsers}`);
    this.executePostgresQuery(`DELETE FROM ${this.tableSessions}`);
    this.executePostgresQuery(`DELETE FROM ${this.tableUsers}`);
    this.syncSqlFile();
  }

  public updateUserPassword(id: string, passwordHash: string, salt: string, mustChangePassword = false): boolean {
    const flag = mustChangePassword ? 1 : 0;
    const res = this.db.prepare(`UPDATE ${this.tableUsers} SET password_hash = ?, salt = ?, must_change_password = ?, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`).run(passwordHash, salt, flag, id);
    const updated = (res as any).changes > 0;
    if (updated) {
      this.revokeSessionsByUser(id);
      this.executeMySqlQuery(`UPDATE ${this.tableUsers} SET password_hash = ?, salt = ?, must_change_password = ?, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`, [passwordHash, salt, flag, id]);
      this.executePostgresQuery(`UPDATE ${this.tableUsers} SET password_hash = $1, salt = $2, must_change_password = $3, token_version = COALESCE(token_version, 1) + 1 WHERE id = $4`, [passwordHash, salt, flag, id]);
      this.syncSqlFile();
    }
    return updated;
  }

  public updateUserRole(id: string, role: Role): boolean {
    const res = this.db.prepare(`UPDATE ${this.tableUsers} SET role = ?, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`).run(role.toLowerCase(), id);
    const updated = (res as any).changes > 0;
    if (updated) {
      this.revokeSessionsByUser(id);
      this.executeMySqlQuery(`UPDATE ${this.tableUsers} SET role = ?, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`, [role.toLowerCase(), id]);
      this.executePostgresQuery(`UPDATE ${this.tableUsers} SET role = $1, token_version = COALESCE(token_version, 1) + 1 WHERE id = $2`, [role.toLowerCase(), id]);
      this.syncSqlFile();
    }
    return updated;
  }

  public setUserActive(id: string, isActive: boolean): boolean {
    const flag = isActive ? 1 : 0;
    const res = this.db.prepare(`
      UPDATE ${this.tableUsers}
      SET is_active = ?, token_version = COALESCE(token_version, 1) + 1
      WHERE id = ?
    `).run(flag, id);
    const updated = (res as any).changes > 0;
    if (updated) {
      if (!isActive) {
        this.revokeSessionsByUser(id);
      }
      this.executeMySqlQuery(
        `UPDATE ${this.tableUsers} SET is_active = ?, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`,
        [flag, id]
      );
      this.executePostgresQuery(
        `UPDATE ${this.tableUsers} SET is_active = $1, token_version = COALESCE(token_version, 1) + 1 WHERE id = $2`,
        [flag, id]
      );
      this.syncSqlFile();
    }
    return updated;
  }

  public revokeUserSessions(id: string): boolean {
    const res = this.db.prepare(`UPDATE ${this.tableUsers} SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`).run(id);
    const updated = (res as any).changes > 0;
    if (updated) {
      this.revokeSessionsByUser(id);
      this.executeMySqlQuery(`UPDATE ${this.tableUsers} SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`, [id]);
      this.executePostgresQuery(`UPDATE ${this.tableUsers} SET token_version = COALESCE(token_version, 1) + 1 WHERE id = $1`, [id]);
      this.syncSqlFile();
    }
    return updated;
  }

  public createSession(session: SessionRecord): void {
    const revoked = session.revoked ? 1 : 0;
    this.db.prepare(`
      INSERT OR REPLACE INTO ${this.tableSessions}
        (id, user_id, token_version, created_at, last_activity_at, expires_at, revoked)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      session.id,
      session.userId,
      session.tokenVersion,
      session.createdAt,
      session.lastActivityAt,
      session.expiresAt,
      revoked
    );

    // Opportunistically prune old expired/revoked sessions to bound table size
    const pruneBefore = Date.now() - 86400_000;
    try {
      this.db.prepare(`DELETE FROM ${this.tableSessions} WHERE expires_at < ?`).run(pruneBefore);
    } catch { }

    this.executeMySqlQuery(`
      REPLACE INTO ${this.tableSessions}
        (id, user_id, token_version, created_at, last_activity_at, expires_at, revoked)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [session.id, session.userId, session.tokenVersion, session.createdAt, session.lastActivityAt, session.expiresAt, revoked]);

    this.executePostgresQuery(`
      INSERT INTO ${this.tableSessions}
        (id, user_id, token_version, created_at, last_activity_at, expires_at, revoked)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (id) DO UPDATE SET
        last_activity_at = EXCLUDED.last_activity_at,
        expires_at = EXCLUDED.expires_at,
        revoked = EXCLUDED.revoked
    `, [session.id, session.userId, session.tokenVersion, session.createdAt, session.lastActivityAt, session.expiresAt, revoked]);
  }

  public getSessionById(id: string): SessionRecord | null {
    const row = this.db.prepare(`SELECT * FROM ${this.tableSessions} WHERE id = ?`).get(id) as any;
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      tokenVersion: Number(row.token_version ?? 1),
      createdAt: Number(row.created_at),
      lastActivityAt: Number(row.last_activity_at),
      expiresAt: Number(row.expires_at),
      revoked: Boolean(row.revoked)
    };
  }

  public touchSession(id: string, lastActivityAt: number): void {
    this.db.prepare(`UPDATE ${this.tableSessions} SET last_activity_at = ? WHERE id = ? AND revoked = 0`).run(lastActivityAt, id);
    this.executeMySqlQuery(`UPDATE ${this.tableSessions} SET last_activity_at = ? WHERE id = ? AND revoked = 0`, [lastActivityAt, id]);
    this.executePostgresQuery(`UPDATE ${this.tableSessions} SET last_activity_at = $1 WHERE id = $2 AND revoked = 0`, [lastActivityAt, id]);
  }

  public revokeSession(id: string): boolean {
    const res = this.db.prepare(`UPDATE ${this.tableSessions} SET revoked = 1 WHERE id = ?`).run(id);
    const revoked = (res as any).changes > 0;
    if (revoked) {
      this.executeMySqlQuery(`UPDATE ${this.tableSessions} SET revoked = 1 WHERE id = ?`, [id]);
      this.executePostgresQuery(`UPDATE ${this.tableSessions} SET revoked = 1 WHERE id = $1`, [id]);
    }
    return revoked;
  }

  public revokeSessionsByUser(userId: string): void {
    this.db.prepare(`UPDATE ${this.tableSessions} SET revoked = 1 WHERE user_id = ?`).run(userId);
    this.executeMySqlQuery(`UPDATE ${this.tableSessions} SET revoked = 1 WHERE user_id = ?`, [userId]);
    this.executePostgresQuery(`UPDATE ${this.tableSessions} SET revoked = 1 WHERE user_id = $1`, [userId]);
  }

  public updateLastLogin(id: string, timestamp: number): void {
    this.db.prepare(`UPDATE ${this.tableUsers} SET last_login_at = ? WHERE id = ?`).run(timestamp, id);
    this.executeMySqlQuery(`UPDATE ${this.tableUsers} SET last_login_at = ? WHERE id = ?`, [timestamp, id]);
    this.executePostgresQuery(`UPDATE ${this.tableUsers} SET last_login_at = $1 WHERE id = $2`, [timestamp, id]);
  }

  // --- Alert Configurations (Encrypted with AES-256-GCM) ---

  public saveAlertConfig(
    channel: 'email' | 'teams',
    enabled: boolean,
    levelThreshold: 'error' | 'warn' | 'all',
    plainSettings: Record<string, any>
  ): void {
    const encrypted = FastCrypto.encrypt(JSON.stringify(plainSettings), this.masterKey);
    const id = `alert_${channel}`;
    const now = Date.now();

    this.db.prepare(`
      INSERT OR REPLACE INTO ${this.tableAlerts} (id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT created_at FROM ${this.tableAlerts} WHERE channel = ?), ?), ?)
    `).run(
      id,
      channel,
      enabled ? 1 : 0,
      levelThreshold,
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.authTag,
      encrypted.salt,
      channel,
      now,
      now
    );

    this.executeMySqlQuery(`
      REPLACE INTO ${this.tableAlerts} (id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, channel, enabled ? 1 : 0, levelThreshold, encrypted.ciphertext, encrypted.iv, encrypted.authTag, encrypted.salt, now, now]);

    this.executePostgresQuery(`
      INSERT INTO ${this.tableAlerts} (id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (channel) DO UPDATE SET
        enabled = EXCLUDED.enabled,
        level_threshold = EXCLUDED.level_threshold,
        ciphertext = EXCLUDED.ciphertext,
        iv = EXCLUDED.iv,
        auth_tag = EXCLUDED.auth_tag,
        salt = EXCLUDED.salt,
        updated_at = EXCLUDED.updated_at
    `, [id, channel, enabled ? 1 : 0, levelThreshold, encrypted.ciphertext, encrypted.iv, encrypted.authTag, encrypted.salt, now, now]);

    this.syncSqlFile();
  }

  public getAlertConfig(channel: 'email' | 'teams'): {
    channel: 'email' | 'teams';
    enabled: boolean;
    levelThreshold: 'error' | 'warn' | 'all';
    settings: Record<string, any>;
    createdAt: number;
    updatedAt: number;
  } | null {
    const row = this.db.prepare(`SELECT * FROM ${this.tableAlerts} WHERE channel = ?`).get(channel) as any;
    if (!row) return null;

    try {
      const payload: EncryptedPayload = {
        ciphertext: row.ciphertext,
        iv: row.iv,
        authTag: row.auth_tag,
        salt: row.salt
      };
      const decryptedJson = FastCrypto.decrypt(payload, this.masterKey);
      const settings = JSON.parse(decryptedJson);

      return {
        channel: row.channel,
        enabled: Boolean(row.enabled),
        levelThreshold: row.level_threshold,
        settings,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at)
      };
    } catch {
      return null;
    }
  }

  public listAlertConfigs(): Array<{
    channel: 'email' | 'teams';
    enabled: boolean;
    levelThreshold: 'error' | 'warn' | 'all';
    maskedSettings: Record<string, any>;
    updatedAt: number;
  }> {
    const rows = this.db.prepare(`SELECT channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, updated_at FROM ${this.tableAlerts}`).all() as any[];
    return rows.map(row => {
      let masked: Record<string, any> = {};
      try {
        const payload: EncryptedPayload = {
          ciphertext: row.ciphertext,
          iv: row.iv,
          authTag: row.auth_tag,
          salt: row.salt
        };
        const settings = JSON.parse(FastCrypto.decrypt(payload, this.masterKey));
        // Mask passwords/webhooks for safe UI presentation
        if (settings.password) settings.password = '••••••••••••';
        if (settings.webhookUrl) {
          const url = settings.webhookUrl;
          settings.webhookUrl = url.length > 25 ? url.substring(0, 18) + '...' + url.slice(-6) : '••••••••';
        }
        masked = settings;
      } catch {
        masked = { error: 'Failed to decrypt credentials' };
      }

      return {
        channel: row.channel,
        enabled: Boolean(row.enabled),
        levelThreshold: row.level_threshold,
        maskedSettings: masked,
        updatedAt: Number(row.updated_at)
      };
    });
  }

  // --- Audit Logs ---

  public saveAuditLog(entry: AuditLogEntry): void {
    this.db.prepare(`
      INSERT INTO ${this.tableAudit} (id, timestamp, user_id, username, action, ip, details)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.timestamp,
      entry.userId ?? null,
      entry.username ?? null,
      entry.action,
      entry.ip ?? null,
      entry.details ? JSON.stringify(entry.details) : null
    );

    this.executeMySqlQuery(`
      INSERT INTO ${this.tableAudit} (id, timestamp, user_id, username, action, ip, details)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [entry.id, entry.timestamp, entry.userId ?? null, entry.username ?? null, entry.action, entry.ip ?? null, entry.details ? JSON.stringify(entry.details) : null]);

    this.executePostgresQuery(`
      INSERT INTO ${this.tableAudit} (id, timestamp, user_id, username, action, ip, details)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (id, timestamp) DO UPDATE SET
        action = EXCLUDED.action,
        details = EXCLUDED.details
    `, [entry.id, entry.timestamp, entry.userId ?? null, entry.username ?? null, entry.action, entry.ip ?? null, entry.details ? JSON.stringify(entry.details) : null]);
  }

  public getAuditLogs(options?: { limit?: number; offset?: number; action?: string; username?: string }): {
    entries: AuditLogEntry[];
    total: number;
  } {
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;

    const totalRow = this.db.prepare(`SELECT COUNT(*) as count FROM ${this.tableAudit}`).get() as { count: number };
    const rows = this.db.prepare(`SELECT * FROM ${this.tableAudit} ORDER BY timestamp DESC LIMIT ? OFFSET ?`).all(limit, offset) as any[];

    const entries: AuditLogEntry[] = rows.map(r => ({
      id: r.id,
      timestamp: Number(r.timestamp),
      userId: r.user_id || undefined,
      username: r.username || undefined,
      action: r.action,
      ip: r.ip || undefined,
      details: r.details ? JSON.parse(r.details) : undefined
    }));

    return { entries, total: totalRow.count };
  }

  // --- Persistent Telemetry Logs (stdout, stderr, http, api) ---

  public setMaxPersistedLogs(limit?: number): void {
    this.maxPersistedLogs = limit;
  }

  public getMaxPersistedLogs(): number | undefined {
    return this.maxPersistedLogs;
  }

  private recordStorageSuccess(): void {
    this.storageConsecutiveFailures = 0;
    this.lastStorageSuccessAt = Date.now();
  }

  public recordStorageError(operation: string, err: unknown): void {
    const now = Date.now();
    const message = err instanceof Error ? err.message : String(err ?? 'Unknown storage error');
    this.storageErrorCount++;
    this.storageConsecutiveFailures++;
    this.lastStorageError = message;
    this.lastStorageErrorOperation = operation;
    this.lastStorageErrorAt = now;

    // Emit a rate-limited diagnostic notice without causing recursive stdout interception loops
    if (!this.isReportingStorageError && now - this.lastWarnedStorageErrorAt >= 10000) {
      this.isReportingStorageError = true;
      this.lastWarnedStorageErrorAt = now;
      try {
        process.stderr.write(
          `[TracerNest-Logger] Degraded storage (${operation}): ${message}\n`
        );
      } catch {
      } finally {
        this.isReportingStorageError = false;
      }
    }
  }

  public getStorageHealth(persistLogsEnabled = true): StorageHealthInfo {
    if (!persistLogsEnabled) {
      return {
        degraded: false,
        status: 'disabled',
        dialect: 'memory',
        errorCount: 0,
        consecutiveFailures: 0,
        maxPersistedLogs: this.maxPersistedLogs
      };
    }

    const dbHealth = this.checkHealth();
    const hasPostgresErr = this.dialect === 'postgres' && Boolean(this.lastPostgresError);
    const degraded =
      !dbHealth.connected ||
      this.storageConsecutiveFailures > 0 ||
      hasPostgresErr;

    const status: StorageHealthInfo['status'] = !dbHealth.connected
      ? 'unhealthy'
      : degraded
        ? 'degraded'
        : 'healthy';

    return {
      degraded,
      status,
      dialect: this.dialect,
      errorCount: this.storageErrorCount,
      consecutiveFailures: this.storageConsecutiveFailures,
      ...(this.lastStorageError ? { lastError: this.lastStorageError } : {}),
      ...(this.lastStorageErrorOperation ? { lastErrorOperation: this.lastStorageErrorOperation } : {}),
      ...(this.lastStorageErrorAt !== undefined ? { lastErrorAt: this.lastStorageErrorAt } : {}),
      ...(this.lastStorageSuccessAt !== undefined ? { lastSuccessAt: this.lastStorageSuccessAt } : {}),
      ...(this.estimatedLogCount !== null ? { persistedCount: this.estimatedLogCount } : {}),
      ...(this.maxPersistedLogs !== undefined ? { maxPersistedLogs: this.maxPersistedLogs } : {})
    };
  }

  public enforceMaxPersistedLogs(limit = this.maxPersistedLogs): number {
    if (!limit || limit <= 0 || !this.db) return 0;
    try {
      const countRow = this.db.prepare(
        `SELECT COUNT(*) as count FROM ${this.tableLogs}`
      ).get() as { count: number };
      const totalCount = Number(countRow?.count ?? 0);

      if (totalCount <= limit) {
        this.estimatedLogCount = totalCount;
        this.recordStorageSuccess();
        return 0;
      }

      const excess = totalCount - limit;
      const delRes = this.db.prepare(`
        DELETE FROM ${this.tableLogs}
        WHERE rowid IN (
          SELECT rowid FROM ${this.tableLogs}
          ORDER BY timestamp ASC, rowid ASC
          LIMIT ?
        )
      `).run(excess) as any;

      const trimmed = Number(delRes?.changes ?? 0);
      this.estimatedLogCount = Math.max(0, totalCount - trimmed);

      if (this.dialect === 'mysql') {
        this.executeMySqlQuery(
          `DELETE FROM ${this.tableLogs} ORDER BY timestamp ASC, id ASC LIMIT ?`,
          [excess]
        );
      } else if (this.dialect === 'postgres') {
        const pgCol = this.pgUseTimestamptz ? this.pgTimeColumn : 'timestamp';
        this.executePostgresQuery(`
          DELETE FROM ${this.tableLogs}
          WHERE (id, ${pgCol}) IN (
            SELECT id, ${pgCol} FROM ${this.tableLogs}
            ORDER BY ${pgCol} ASC, id ASC
            LIMIT $1
          )
        `, [excess]);
      }

      this.recordStorageSuccess();
      return trimmed;
    } catch (err) {
      this.recordStorageError('enforceMaxPersistedLogs', err);
      return 0;
    }
  }

  public saveLog(entry: LogEntry): void {
    try {
      const metaStr = entry.metadata ? LogSanitizer.safeJsonStringify(entry.metadata).json : null;
      const tagsStr = entry.tags ? LogSanitizer.safeJsonStringify(entry.tags).json : null;
      const rawStr = entry.raw || entry.message || '';

      if (!this.stmtInsertLog) {
        this.stmtInsertLog = this.db.prepare(`
          INSERT OR REPLACE INTO ${this.tableLogs}
          (id, timestamp, expires_at, level, source, message, raw, metadata, tags)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
      }

      this.stmtInsertLog.run(
        entry.id,
        entry.timestamp,
        entry.expiresAt ?? null,
        entry.level,
        entry.source,
        entry.message,
        rawStr,
        metaStr,
        tagsStr
      );

      this.recordStorageSuccess();

      if (this.maxPersistedLogs && this.maxPersistedLogs > 0) {
        if (this.estimatedLogCount === null) {
          const row = this.db.prepare(`SELECT COUNT(*) as count FROM ${this.tableLogs}`).get() as { count: number };
          this.estimatedLogCount = Number(row?.count ?? 0);
        } else {
          this.estimatedLogCount++;
        }
        if (this.estimatedLogCount > this.maxPersistedLogs) {
          this.enforceMaxPersistedLogs(this.maxPersistedLogs);
        }
      }

      this.executeMySqlQuery(`
        INSERT INTO ${this.tableLogs}
        (id, timestamp, expires_at, level, source, message, raw, metadata, tags)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          timestamp = VALUES(timestamp),
          expires_at = VALUES(expires_at),
          level = VALUES(level),
          source = VALUES(source),
          message = VALUES(message),
          raw = VALUES(raw),
          metadata = VALUES(metadata),
          tags = VALUES(tags)
      `, [
        entry.id,
        entry.timestamp,
        entry.expiresAt ?? null,
        entry.level,
        entry.source,
        entry.message,
        rawStr,
        metaStr,
        tagsStr
      ]);

      if (this.dialect === 'postgres') {
        if (this.pgUseTimestamptz) {
          this.executePostgresQuery(`
            INSERT INTO ${this.tableLogs}
            (id, timestamp, ${this.pgTimeColumn}, expires_at, level, source, message, raw, metadata, tags)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT (id, ${this.pgTimeColumn}) DO UPDATE SET
              timestamp = EXCLUDED.timestamp,
              expires_at = EXCLUDED.expires_at,
              level = EXCLUDED.level,
              source = EXCLUDED.source,
              message = EXCLUDED.message,
              raw = EXCLUDED.raw,
              metadata = EXCLUDED.metadata,
              tags = EXCLUDED.tags
          `, [
            entry.id,
            entry.timestamp,
            new Date(entry.timestamp).toISOString(),
            entry.expiresAt ?? null,
            entry.level,
            entry.source,
            entry.message,
            rawStr,
            metaStr,
            tagsStr
          ]);
        } else {
          this.executePostgresQuery(`
            INSERT INTO ${this.tableLogs}
            (id, timestamp, expires_at, level, source, message, raw, metadata, tags)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (id, timestamp) DO UPDATE SET
              expires_at = EXCLUDED.expires_at,
              level = EXCLUDED.level,
              source = EXCLUDED.source,
              message = EXCLUDED.message,
              raw = EXCLUDED.raw,
              metadata = EXCLUDED.metadata,
              tags = EXCLUDED.tags
          `, [
            entry.id,
            entry.timestamp,
            entry.expiresAt ?? null,
            entry.level,
            entry.source,
            entry.message,
            rawStr,
            metaStr,
            tagsStr
          ]);
        }
      }
    } catch (err) {
      // Non-blocking so logging never crashes the app, while surfacing explicit degraded storage state
      this.recordStorageError('saveLog', err);
    }
  }

  public getRecentLogs(limit = 5000, now = Date.now()): LogEntry[] {
    try {
      // Subquery grabs the latest unexpired logs (DESC), outer query re-sorts chronologically (ASC)
      // so they can be pushed in order into the in-memory circular buffer on server startup
      const rows = this.db.prepare(`
        SELECT * FROM (
          SELECT * FROM ${this.tableLogs}
          WHERE expires_at IS NULL OR expires_at > ?
          ORDER BY timestamp DESC
          LIMIT ?
        ) ORDER BY timestamp ASC
      `).all(now, limit) as any[];

      return rows.map(r => {
        let metadata: any = undefined;
        if (r.metadata) {
          try {
            metadata = JSON.parse(r.metadata);
          } catch {
            metadata = { raw: r.metadata };
          }
        }
        let tags: string[] | undefined = undefined;
        if (r.tags) {
          try {
            tags = JSON.parse(r.tags);
          } catch { }
        }
        return {
          id: r.id,
          timestamp: Number(r.timestamp),
          expiresAt: r.expires_at ? Number(r.expires_at) : undefined,
          level: r.level as LogLevel,
          source: r.source as any,
          message: r.message,
          raw: r.raw || r.message,
          metadata,
          tags
        };
      });
    } catch (err) {
      this.recordStorageError('getRecentLogs', err);
      return [];
    }
  }

  public purgeExpiredLogs(now = Date.now()): number {
    try {
      const res = this.db.prepare(`
        DELETE FROM ${this.tableLogs}
        WHERE expires_at IS NOT NULL AND expires_at <= ?
      `).run(now) as any;

      this.executeMySqlQuery(`
        DELETE FROM ${this.tableLogs}
        WHERE expires_at IS NOT NULL AND expires_at <= ?
      `, [now]);

      this.executePostgresQuery(`
        DELETE FROM ${this.tableLogs}
        WHERE expires_at IS NOT NULL AND expires_at <= $1
      `, [now]);

      const purged = res?.changes ?? 0;
      if (this.estimatedLogCount !== null && purged > 0) {
        this.estimatedLogCount = Math.max(0, this.estimatedLogCount - purged);
      }
      this.recordStorageSuccess();
      return purged;
    } catch (err) {
      this.recordStorageError('purgeExpiredLogs', err);
      return 0;
    }
  }

  /**
   * Fetch a batch of expired (or older than maxAgeMs) logs using keyset pagination
   * for bounded-memory streaming archival.
   */
  public getArchivableLogsBatch(options: {
    now?: number;
    maxAgeMs?: number;
    limit?: number;
    afterTimestamp?: number;
    afterId?: string;
  } = {}): LogEntry[] {
    if (!this.db) return [];
    const now = options.now ?? Date.now();
    const limit = Math.max(1, options.limit ?? 1000);
    const where: string[] = [];
    const params: any[] = [];

    if (options.maxAgeMs && options.maxAgeMs > 0) {
      where.push('((expires_at IS NOT NULL AND expires_at <= ?) OR timestamp <= ?)');
      params.push(now, now - options.maxAgeMs);
    } else {
      where.push('(expires_at IS NOT NULL AND expires_at <= ?)');
      params.push(now);
    }

    if (options.afterTimestamp !== undefined && options.afterId !== undefined) {
      where.push('(timestamp > ? OR (timestamp = ? AND id > ?))');
      params.push(options.afterTimestamp, options.afterTimestamp, options.afterId);
    }

    const sql = `
      SELECT * FROM ${this.tableLogs}
      WHERE ${where.join(' AND ')}
      ORDER BY timestamp ASC, id ASC
      LIMIT ?
    `;
    params.push(limit);

    try {
      const rows = this.db.prepare(sql).all(...params) as any[];
      return rows.map(r => {
        let metadata: any = undefined;
        if (r.metadata) {
          try { metadata = JSON.parse(r.metadata); } catch { metadata = { raw: r.metadata }; }
        }
        let tags: string[] | undefined = undefined;
        if (r.tags) {
          try { tags = JSON.parse(r.tags); } catch {}
        }
        return {
          id: r.id,
          timestamp: Number(r.timestamp),
          expiresAt: r.expires_at ? Number(r.expires_at) : undefined,
          level: r.level as LogLevel,
          source: r.source as any,
          message: r.message,
          raw: r.raw,
          metadata,
          tags
        };
      });
    } catch {
      return [];
    }
  }

  /**
   * Delete specific log IDs after verified archival and compact SQLite if applicable.
   */
  public deleteLogsByIds(ids: string[]): number {
    if (!ids || ids.length === 0) return 0;
    let deleted = 0;
    const chunkSize = 500;
    try {
      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(',');
        if (this.db) {
          const res = this.db.prepare(
            `DELETE FROM ${this.tableLogs} WHERE id IN (${placeholders})`
          ).run(...chunk) as any;
          deleted += res?.changes ?? 0;
        }
        this.executeMySqlQuery(
          `DELETE FROM ${this.tableLogs} WHERE id IN (${placeholders})`,
          chunk
        );
        const pgPlaceholders = chunk.map((_, idx) => `$${idx + 1}`).join(',');
        this.executePostgresQuery(
          `DELETE FROM ${this.tableLogs} WHERE id IN (${pgPlaceholders})`,
          chunk
        );
      }
      if (this.db && deleted > 0) {
        try { this.db.exec('PRAGMA optimize'); } catch {}
      }
    } catch {
      // Return partial count on failure
    }
    return deleted;
  }

  public clearLogs(): void {
    try {
      this.db.exec(`DELETE FROM ${this.tableLogs}`);
      this.estimatedLogCount = 0;
      this.executeMySqlQuery(`TRUNCATE TABLE ${this.tableLogs}`);
      this.executePostgresQuery(`TRUNCATE TABLE ${this.tableLogs}`);
      this.recordStorageSuccess();
    } catch (err) {
      this.recordStorageError('clearLogs', err);
    }
  }

  public getLogsCount(): number {
    try {
      const row = this.db.prepare(`SELECT COUNT(*) as count FROM ${this.tableLogs}`).get() as { count: number };
      const count = row?.count ?? 0;
      this.estimatedLogCount = count;
      this.recordStorageSuccess();
      return count;
    } catch (err) {
      this.recordStorageError('getLogsCount', err);
      return 0;
    }
  }

  public getActiveLogsCount(now = Date.now()): number {
    try {
      const row = this.db.prepare(`
        SELECT COUNT(*) as count FROM ${this.tableLogs}
        WHERE expires_at IS NULL OR expires_at > ?
      `).get(now) as any;
      this.recordStorageSuccess();
      return Number(row?.count ?? 0);
    } catch (err) {
      this.recordStorageError('getActiveLogsCount', err);
      return 0;
    }
  }

  public getLogCounts(now = Date.now()): {
    all: number;
    error: number;
    warn: number;
    info: number;
    debug: number;
    http: number;
  } {
    try {
      const row = this.db.prepare(`
        SELECT
          COUNT(*) as all_count,
          SUM(CASE WHEN level = 'error' THEN 1 ELSE 0 END) as error_count,
          SUM(CASE WHEN level = 'warn' THEN 1 ELSE 0 END) as warn_count,
          SUM(CASE WHEN level = 'info' THEN 1 ELSE 0 END) as info_count,
          SUM(CASE WHEN level = 'debug' THEN 1 ELSE 0 END) as debug_count,
          SUM(CASE WHEN source = 'http' OR metadata LIKE '%"http"%' THEN 1 ELSE 0 END) as http_count
        FROM ${this.tableLogs}
        WHERE expires_at IS NULL OR expires_at > ?
      `).get(now) as any;

      this.recordStorageSuccess();
      return {
        all: Number(row?.all_count ?? 0),
        error: Number(row?.error_count ?? 0),
        warn: Number(row?.warn_count ?? 0),
        info: Number(row?.info_count ?? 0),
        debug: Number(row?.debug_count ?? 0),
        http: Number(row?.http_count ?? 0)
      };
    } catch (err) {
      this.recordStorageError('getLogCounts', err);
      return { all: 0, error: 0, warn: 0, info: 0, debug: 0, http: 0 };
    }
  }

  public getAllActiveLogs(now = Date.now(), limit = 10000): LogEntry[] {
    try {
      const rows = this.db.prepare(`
        SELECT * FROM ${this.tableLogs}
        WHERE expires_at IS NULL OR expires_at > ?
        ORDER BY timestamp ASC
        LIMIT ?
      `).all(now, limit) as any[];

      this.recordStorageSuccess();
      return rows.map(r => {
        let metadata: any = undefined;
        if (r.metadata) {
          try { metadata = JSON.parse(r.metadata); } catch { metadata = { raw: r.metadata }; }
        }
        let tags: string[] | undefined = undefined;
        if (r.tags) {
          try { tags = JSON.parse(r.tags); } catch { }
        }
        return {
          id: r.id,
          timestamp: Number(r.timestamp),
          expiresAt: r.expires_at ? Number(r.expires_at) : undefined,
          level: r.level as LogLevel,
          source: r.source as any,
          message: r.message,
          raw: r.raw || r.message,
          metadata,
          tags
        };
      });
    } catch (err) {
      this.recordStorageError('getAllActiveLogs', err);
      return [];
    }
  }

  public queryLogs(options: LogQueryOptions = {}, now = Date.now()): LogQueryResult {
    const {
      search,
      isRegex,
      level,
      from,
      to,
      source,
      traceId,
      limit = 100,
      offset = 0,
      order = 'desc',
      sortBy = 'timestamp'
    } = options;

    const baseWhere = ['(expires_at IS NULL OR expires_at > ?)'];
    const params: any[] = [now];

    if (level && level !== 'all') {
      baseWhere.push('level = ?');
      params.push(level);
    }

    if (source && source !== 'all') {
      baseWhere.push('source = ?');
      params.push(source);
    }

    if (traceId && traceId.trim().length > 0) {
      baseWhere.push('metadata LIKE ?');
      params.push(`%"traceId":"${traceId.trim()}"%`);
    }

    if (from !== undefined) {
      baseWhere.push('timestamp >= ?');
      params.push(from);
    }

    if (to !== undefined) {
      baseWhere.push('timestamp <= ?');
      params.push(to);
    }

    let regex: SafePatternMatcher | null = null;
    if (search && search.trim().length > 0) {
      const s = search.trim();
      if (isRegex) {
        regex = SafeRegex.safeCompile(s, 'i');
        if (!regex) {
          baseWhere.push('(message LIKE ? OR raw LIKE ? OR metadata LIKE ?)');
          const sParam = `%${s}%`;
          params.push(sParam, sParam, sParam);
        }
      } else {
        baseWhere.push('(message LIKE ? OR raw LIKE ? OR metadata LIKE ?)');
        const sParam = `%${s}%`;
        params.push(sParam, sParam, sParam);
      }
    }

    const whereClause = baseWhere.join(' AND ');
    const counts = this.getLogCounts(now);

    if (regex) {
      const allRows = this.db.prepare(`
        SELECT * FROM ${this.tableLogs}
        WHERE ${whereClause}
        ORDER BY timestamp ${order === 'asc' ? 'ASC' : 'DESC'}
      `).all(...params) as any[];

      const matched: LogEntry[] = [];
      for (const r of allRows) {
        let metadata: any = undefined;
        if (r.metadata) {
          try { metadata = JSON.parse(r.metadata); } catch { metadata = { raw: r.metadata }; }
        }
        let tags: string[] | undefined = undefined;
        if (r.tags) {
          try { tags = JSON.parse(r.tags); } catch { }
        }
        const entry: LogEntry = {
          id: r.id,
          timestamp: Number(r.timestamp),
          expiresAt: r.expires_at ? Number(r.expires_at) : undefined,
          level: r.level as LogLevel,
          source: r.source as any,
          message: r.message,
          raw: r.raw || r.message,
          metadata,
          tags
        };

        const matchesMsg = SafeRegex.test(regex, entry.message);
        const matchesUrl = entry.metadata?.http?.url ? SafeRegex.test(regex, entry.metadata.http.url) : false;
        const matchesIp = (entry.metadata?.http?.clientIp ? SafeRegex.test(regex, entry.metadata.http.clientIp) : false) ||
          (entry.metadata?.http?.realIp ? SafeRegex.test(regex, entry.metadata.http.realIp) : false);
        const matchesMeta = entry.metadata ? SafeRegex.test(regex, JSON.stringify(entry.metadata)) : false;

        if (matchesMsg || matchesUrl || matchesIp || matchesMeta) {
          matched.push(entry);
        }
      }

      if (sortBy === 'level') {
        const levelRank: Record<LogLevel, number> = { error: 4, warn: 3, info: 2, debug: 1 };
        matched.sort((a, b) => {
          const diff = (levelRank[b.level] || 0) - (levelRank[a.level] || 0);
          return order === 'asc' ? -diff : diff;
        });
      }

      const total = matched.length;
      const paginated = matched.slice(offset, offset + limit);
      return { logs: paginated, total, offset, limit, counts };
    }

    const countRow = this.db.prepare(`
      SELECT COUNT(*) as total FROM ${this.tableLogs}
      WHERE ${whereClause}
    `).get(...params) as { total: number };

    const total = countRow?.total ?? 0;
    const orderDirection = order === 'asc' ? 'ASC' : 'DESC';
    let orderByClause = `timestamp ${orderDirection}`;
    if (sortBy === 'level') {
      orderByClause = `CASE level WHEN 'error' THEN 4 WHEN 'warn' THEN 3 WHEN 'info' THEN 2 WHEN 'debug' THEN 1 ELSE 0 END ${orderDirection}, timestamp DESC`;
    }

    const queryParams = [...params, limit, offset];
    const rows = this.db.prepare(`
      SELECT * FROM ${this.tableLogs}
      WHERE ${whereClause}
      ORDER BY ${orderByClause}
      LIMIT ? OFFSET ?
    `).all(...queryParams) as any[];

    const logs: LogEntry[] = rows.map(r => {
      let metadata: any = undefined;
      if (r.metadata) {
        try { metadata = JSON.parse(r.metadata); } catch { metadata = { raw: r.metadata }; }
      }
      let tags: string[] | undefined = undefined;
      if (r.tags) {
        try { tags = JSON.parse(r.tags); } catch { }
      }
      return {
        id: r.id,
        timestamp: Number(r.timestamp),
        expiresAt: r.expires_at ? Number(r.expires_at) : undefined,
        level: r.level as LogLevel,
        source: r.source as any,
        message: r.message,
        raw: r.raw || r.message,
        metadata,
        tags
      };
    });

    return { logs, total, offset, limit, counts };
  }

  public applyRuleToExistingLogs(rule: TTLRule): void {
    try {
      const conditions: string[] = ['expires_at IS NULL'];
      const params: any[] = [];

      if (rule.level && rule.level !== 'all') {
        conditions.push('level = ?');
        params.push(rule.level);
      }
      if (rule.source && rule.source !== 'all') {
        conditions.push('source = ?');
        params.push(rule.source);
      }
      if (rule.pattern && !rule.compiledRegex) {
        conditions.push('(message LIKE ? OR metadata LIKE ?)');
        const p = `%${rule.pattern.trim()}%`;
        params.push(p, p);
      }

      const ttlMs = rule.ttlSeconds * 1000;
      this.db.prepare(`
        UPDATE ${this.tableLogs}
        SET expires_at = timestamp + ?
        WHERE ${conditions.join(' AND ')}
      `).run(ttlMs, ...params);

      if (this.dialect === 'mysql') {
        this.executeMySqlQuery(`
          UPDATE ${this.tableLogs}
          SET expires_at = timestamp + ?
          WHERE ${conditions.join(' AND ')}
        `, [ttlMs, ...params]);
      } else if (this.dialect === 'postgres') {
        let idx = 1;
        const pgConditions = ['expires_at IS NULL'];
        const pgParams: any[] = [ttlMs];
        if (rule.level && rule.level !== 'all') {
          pgConditions.push(`level = $${++idx}`);
          pgParams.push(rule.level);
        }
        if (rule.source && rule.source !== 'all') {
          pgConditions.push(`source = $${++idx}`);
          pgParams.push(rule.source);
        }
        if (rule.pattern && !rule.compiledRegex) {
          const pIdx1 = ++idx;
          const pIdx2 = ++idx;
          pgConditions.push(`(message LIKE $${pIdx1} OR metadata LIKE $${pIdx2})`);
          const p = `%${rule.pattern.trim()}%`;
          pgParams.push(p, p);
        }
        this.executePostgresQuery(`
          UPDATE ${this.tableLogs}
          SET expires_at = timestamp + $1
          WHERE ${pgConditions.join(' AND ')}
        `, pgParams);
      }
      this.recordStorageSuccess();
    } catch (err) {
      this.recordStorageError('applyRuleToExistingLogs', err);
    }
  }

  public getMeta(key: string): string | null {
    if (!key || key === 'master_key') return null;
    try {
      const row: any = this.db.prepare(`SELECT value FROM ${this.tableMeta} WHERE key = ?`).get(key);
      return row && typeof row.value === 'string' ? row.value : null;
    } catch {
      return null;
    }
  }

  public setMeta(key: string, value: string): void {
    if (!key || key === 'master_key') return;
    try {
      this.db.prepare(`INSERT OR REPLACE INTO ${this.tableMeta} (key, value) VALUES (?, ?)`).run(key, value);
      if (this.dialect === 'mysql') {
        this.executeMySqlQuery(
          `INSERT INTO ${this.tableMeta} (\`key\`, \`value\`) VALUES (?, ?) ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`)`,
          [key, value]
        );
      } else if (this.dialect === 'postgres') {
        this.executePostgresQuery(
          `INSERT INTO ${this.tableMeta} ("key", "value") VALUES ($1, $2) ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`,
          [key, value]
        );
      }
    } catch {
      // Non-fatal so auxiliary metadata never interrupts application execution
    }
  }

  public deleteMeta(key: string): void {
    if (!key || key === 'master_key') return;
    try {
      this.db.prepare(`DELETE FROM ${this.tableMeta} WHERE key = ?`).run(key);
      if (this.dialect === 'mysql') {
        this.executeMySqlQuery(`DELETE FROM ${this.tableMeta} WHERE \`key\` = ?`, [key]);
      } else if (this.dialect === 'postgres') {
        this.executePostgresQuery(`DELETE FROM ${this.tableMeta} WHERE "key" = $1`, [key]);
      }
    } catch {
      // Non-fatal
    }
  }

  public getExcludedRoutes(): ExcludedRouteRule[] {
    try {
      const row: any = this.db.prepare(`SELECT value FROM ${this.tableMeta} WHERE key = 'excluded_routes'`).get();
      if (row && row.value) {
        const parsed = JSON.parse(row.value);
        return Array.isArray(parsed) ? parsed : [];
      }
    } catch (err: any) {
      console.warn('[LogVault] Notice: Failed to read excluded routes:', err?.message || err);
    }
    return [];
  }

  public saveExcludedRoutes(rules: ExcludedRouteRule[]): void {
    const jsonStr = JSON.stringify(rules || []);
    try {
      this.db.prepare(`INSERT OR REPLACE INTO ${this.tableMeta} (key, value) VALUES ('excluded_routes', ?)`).run(jsonStr);
      if (this.dialect === 'sqlite') {
        this.syncSqlFile();
      } else if (this.dialect === 'mysql') {
        this.executeMySqlQuery(
          `INSERT INTO ${this.tableMeta} (\`key\`, \`value\`) VALUES ('excluded_routes', ?) ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`)`,
          [jsonStr]
        );
      } else if (this.dialect === 'postgres') {
        this.executePostgresQuery(
          `INSERT INTO ${this.tableMeta} ("key", "value") VALUES ('excluded_routes', $1) ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`,
          [jsonStr]
        );
      }
    } catch (err: any) {
      console.warn('[LogVault] Notice: Failed to save excluded routes:', err?.message || err);
    }
  }

  /**
   * Generates or synchronizes the auto-generated .sql file on disk
   * ensuring all credentials are encrypted (AES-256-GCM) with salt and hashes (Scrypt),
   * outputting tables prefixed with logg_vault_ and providing both SQLite and MySQL DDL.
   */
  public syncSqlFile(): void {
    if (this.dialect === 'mysql' || this.dialect === 'postgres') {
      return;
    }
    try {
      const users = this.db.prepare(`SELECT * FROM ${this.tableUsers}`).all() as any[];
      const alerts = this.db.prepare(`SELECT * FROM ${this.tableAlerts}`).all() as any[];

      let sqlContent = `-- ==========================================================================\n`;
      sqlContent += `-- LogVault Secure SQL Store (Auto-generated)\n`;
      sqlContent += `-- Generated: ${new Date().toISOString()}\n`;
      sqlContent += `-- Dialect Support: SQLite, MySQL (InnoDB / utf8mb4), PostgreSQL & TimescaleDB\n`;
      sqlContent += `-- Table Prefix: ${this.tablePrefix}\n`;
      sqlContent += `-- Security Protocol:\n`;
      sqlContent += `--   - User passwords: Scrypt KDF hashed with 128-bit cryptographic salt\n`;
      sqlContent += `--   - Integration credentials: AES-256-GCM AEAD encrypted with salt & auth tags\n`;
      sqlContent += `-- ==========================================================================\n\n`;

      sqlContent += `-- --- SQLite Schema ---\n`;
      sqlContent += `CREATE TABLE IF NOT EXISTS ${this.tableMeta} (\n`;
      sqlContent += `  key TEXT PRIMARY KEY,\n`;
      sqlContent += `  value TEXT NOT NULL\n`;
      sqlContent += `);\n\n`;

      sqlContent += `CREATE TABLE IF NOT EXISTS ${this.tableUsers} (\n`;
      sqlContent += `  id TEXT PRIMARY KEY,\n`;
      sqlContent += `  username TEXT UNIQUE NOT NULL,\n`;
      sqlContent += `  password_hash TEXT NOT NULL,\n`;
      sqlContent += `  salt TEXT NOT NULL,\n`;
      sqlContent += `  role TEXT NOT NULL,\n`;
      sqlContent += `  created_at INTEGER NOT NULL,\n`;
      sqlContent += `  last_login_at INTEGER,\n`;
      sqlContent += `  must_change_password INTEGER DEFAULT 0,\n`;
      sqlContent += `  token_version INTEGER DEFAULT 1,\n`;
      sqlContent += `  is_active INTEGER DEFAULT 1\n`;
      sqlContent += `);\n\n`;

      sqlContent += `CREATE TABLE IF NOT EXISTS ${this.tableAlerts} (\n`;
      sqlContent += `  id TEXT PRIMARY KEY,\n`;
      sqlContent += `  channel TEXT UNIQUE NOT NULL,\n`;
      sqlContent += `  enabled INTEGER NOT NULL,\n`;
      sqlContent += `  level_threshold TEXT NOT NULL,\n`;
      sqlContent += `  ciphertext TEXT NOT NULL,\n`;
      sqlContent += `  iv TEXT NOT NULL,\n`;
      sqlContent += `  auth_tag TEXT NOT NULL,\n`;
      sqlContent += `  salt TEXT NOT NULL,\n`;
      sqlContent += `  created_at INTEGER NOT NULL,\n`;
      sqlContent += `  updated_at INTEGER NOT NULL\n`;
      sqlContent += `);\n\n`;

      sqlContent += `CREATE TABLE IF NOT EXISTS ${this.tableAudit} (\n`;
      sqlContent += `  id TEXT PRIMARY KEY,\n`;
      sqlContent += `  timestamp INTEGER NOT NULL,\n`;
      sqlContent += `  user_id TEXT,\n`;
      sqlContent += `  username TEXT,\n`;
      sqlContent += `  action TEXT NOT NULL,\n`;
      sqlContent += `  ip TEXT,\n`;
      sqlContent += `  details TEXT\n`;
      sqlContent += `);\n\n`;

      sqlContent += `CREATE TABLE IF NOT EXISTS ${this.tableLogs} (\n`;
      sqlContent += `  id TEXT PRIMARY KEY,\n`;
      sqlContent += `  timestamp INTEGER NOT NULL,\n`;
      sqlContent += `  expires_at INTEGER,\n`;
      sqlContent += `  level TEXT NOT NULL,\n`;
      sqlContent += `  source TEXT NOT NULL,\n`;
      sqlContent += `  message TEXT NOT NULL,\n`;
      sqlContent += `  raw TEXT,\n`;
      sqlContent += `  metadata TEXT,\n`;
      sqlContent += `  tags TEXT\n`;
      sqlContent += `);\n\n`;

      sqlContent += `-- --- MySQL Equivalent DDL (Copy-pasteable for MySQL Workbench / CLI) ---\n`;
      sqlContent += `-- CREATE TABLE IF NOT EXISTS ${this.tableMeta} (\`key\` VARCHAR(191) PRIMARY KEY, \`value\` TEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;\n`;
      sqlContent += `-- CREATE TABLE IF NOT EXISTS ${this.tableUsers} (id VARCHAR(64) PRIMARY KEY, username VARCHAR(191) UNIQUE NOT NULL, password_hash VARCHAR(255) NOT NULL, salt VARCHAR(64) NOT NULL, role VARCHAR(32) NOT NULL, created_at BIGINT NOT NULL, last_login_at BIGINT NULL, must_change_password TINYINT(1) NOT NULL DEFAULT 0, token_version INT NOT NULL DEFAULT 1, is_active TINYINT(1) NOT NULL DEFAULT 1) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;\n`;
      sqlContent += `-- CREATE TABLE IF NOT EXISTS ${this.tableAlerts} (id VARCHAR(64) PRIMARY KEY, channel VARCHAR(32) UNIQUE NOT NULL, enabled TINYINT(1) NOT NULL, level_threshold VARCHAR(32) NOT NULL, ciphertext TEXT NOT NULL, iv VARCHAR(64) NOT NULL, auth_tag VARCHAR(64) NOT NULL, salt VARCHAR(64) NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;\n`;
      sqlContent += `-- CREATE TABLE IF NOT EXISTS ${this.tableAudit} (id VARCHAR(64) PRIMARY KEY, timestamp BIGINT NOT NULL, user_id VARCHAR(64) NULL, username VARCHAR(191) NULL, action VARCHAR(64) NOT NULL, ip VARCHAR(64) NULL, details TEXT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;\n`;
      sqlContent += `-- CREATE TABLE IF NOT EXISTS ${this.tableLogs} (id VARCHAR(64) PRIMARY KEY, timestamp BIGINT NOT NULL, expires_at BIGINT NULL, level VARCHAR(16) NOT NULL, source VARCHAR(32) NOT NULL, message TEXT NOT NULL, raw MEDIUMTEXT NULL, metadata MEDIUMTEXT NULL, tags TEXT NULL, INDEX idx_logs_ts (timestamp DESC), INDEX idx_logs_level (level), INDEX idx_logs_source (source)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;\n\n`;

      sqlContent += `-- --- PostgreSQL / TimescaleDB Equivalent DDL ---\n`;
      sqlContent += `-- CREATE TABLE IF NOT EXISTS ${this.tableMeta} ("key" VARCHAR(191) PRIMARY KEY, "value" TEXT NOT NULL);\n`;
      sqlContent += `-- CREATE TABLE IF NOT EXISTS ${this.tableUsers} (id VARCHAR(64) PRIMARY KEY, username VARCHAR(191) UNIQUE NOT NULL, password_hash VARCHAR(255) NOT NULL, salt VARCHAR(64) NOT NULL, role VARCHAR(32) NOT NULL, created_at BIGINT NOT NULL, last_login_at BIGINT NULL, must_change_password SMALLINT NOT NULL DEFAULT 0, token_version INTEGER NOT NULL DEFAULT 1, is_active SMALLINT NOT NULL DEFAULT 1);\n`;
      sqlContent += `-- CREATE TABLE IF NOT EXISTS ${this.tableAlerts} (id VARCHAR(64) PRIMARY KEY, channel VARCHAR(32) UNIQUE NOT NULL, enabled SMALLINT NOT NULL, level_threshold VARCHAR(32) NOT NULL, ciphertext TEXT NOT NULL, iv VARCHAR(64) NOT NULL, auth_tag VARCHAR(64) NOT NULL, salt VARCHAR(64) NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);\n`;
      sqlContent += `-- CREATE TABLE IF NOT EXISTS ${this.tableAudit} (id VARCHAR(64) NOT NULL, timestamp BIGINT NOT NULL, user_id VARCHAR(64) NULL, username VARCHAR(191) NULL, action VARCHAR(64) NOT NULL, ip VARCHAR(64) NULL, details TEXT NULL, PRIMARY KEY (id, timestamp));\n`;
      sqlContent += `-- CREATE TABLE IF NOT EXISTS ${this.tableLogs} (id VARCHAR(64) NOT NULL, timestamp BIGINT NOT NULL, expires_at BIGINT NULL, level VARCHAR(16) NOT NULL, source VARCHAR(32) NOT NULL, message TEXT NOT NULL, raw TEXT NULL, metadata TEXT NULL, tags TEXT NULL, PRIMARY KEY (id, timestamp));\n`;
      sqlContent += `-- SELECT create_hypertable('${this.tableLogs}', 'timestamp', chunk_time_interval => 604800000, if_not_exists => TRUE);\n\n`;

      if (users.length > 0) {
        sqlContent += `-- Persisted User Accounts (Hashed & Salted)\n`;
        for (const u of users) {
          const id = escapeSqlString(u.id);
          const username = escapeSqlString(u.username);
          const hash = escapeSqlString(u.password_hash);
          const salt = escapeSqlString(u.salt);
          const role = escapeSqlString(u.role);
          const createdAt = escapeSqlNumber(u.created_at);
          const uLogin = escapeSqlNullableNumber(u.last_login_at);
          const mustChange = u.must_change_password ? 1 : 0;
          const tokenVer = escapeSqlNumber(u.token_version, 1);
          const isActive = u.is_active === 0 ? 0 : 1;
          sqlContent += `INSERT OR REPLACE INTO ${this.tableUsers} (id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version, is_active) VALUES (${id}, ${username}, ${hash}, ${salt}, ${role}, ${createdAt}, ${uLogin}, ${mustChange}, ${tokenVer}, ${isActive});\n`;
        }
        sqlContent += `\n`;
      }

      if (alerts.length > 0) {
        sqlContent += `-- Persisted Alert Integrations (AES-256-GCM Encrypted)\n`;
        for (const a of alerts) {
          const id = escapeSqlString(a.id);
          const channel = escapeSqlString(a.channel);
          const enabled = a.enabled ? 1 : 0;
          const threshold = escapeSqlString(a.level_threshold);
          const ciphertext = escapeSqlString(a.ciphertext);
          const iv = escapeSqlString(a.iv);
          const authTag = escapeSqlString(a.auth_tag);
          const salt = escapeSqlString(a.salt);
          const createdAt = escapeSqlNumber(a.created_at);
          const updatedAt = escapeSqlNumber(a.updated_at);
          sqlContent += `INSERT OR REPLACE INTO ${this.tableAlerts} (id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at) VALUES (${id}, ${channel}, ${enabled}, ${threshold}, ${ciphertext}, ${iv}, ${authTag}, ${salt}, ${createdAt}, ${updatedAt});\n`;
        }
        sqlContent += `\n`;
      }

      const excludedRules = this.getExcludedRoutes();
      if (excludedRules.length > 0) {
        const escapedMeta = escapeSqlString(JSON.stringify(excludedRules));
        sqlContent += `-- Persisted Excluded / Skipped API Routes\n`;
        sqlContent += `INSERT OR REPLACE INTO ${this.tableMeta} (key, value) VALUES ('excluded_routes', ${escapedMeta});\n\n`;
      }

      const dir = dirname(this.sqlFilePath);
      if (dir && dir !== '.' && !existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }

      writeFileSync(this.sqlFilePath, sqlContent, 'utf8');
    } catch {
      // Non-fatal if disk write fails
    }
  }

  public checkHealth(): { connected: boolean; dialect: DatabaseDialect; timescaledb?: boolean; error?: string } {
    try {
      if (this.dialect === 'sqlite') {
        const row = this.db.prepare('SELECT 1 as alive').get() as any;
        return { connected: Boolean(row && row.alive === 1), dialect: 'sqlite' };
      } else if (this.dialect === 'postgres') {
        const hasClient = Boolean(this.getPgClient());
        return {
          connected: hasClient && (this.postgresConnected || !this.lastPostgresError),
          dialect: 'postgres',
          timescaledb: this.timescaledbActive,
          ...(this.lastPostgresError ? { error: this.lastPostgresError } : {})
        };
      } else {
        return { connected: true, dialect: 'mysql' };
      }
    } catch (err: any) {
      return { connected: false, dialect: this.dialect, error: err.message };
    }
  }

  public close(): void {
    try {
      this.db.close();
    } catch { }
    if (this.ownsPgPool && this.pgPool && typeof this.pgPool.end === 'function') {
      try {
        const res = this.pgPool.end();
        if (res && typeof (res as Promise<void>).catch === 'function') {
          (res as Promise<void>).catch(() => { });
        }
      } catch { }
    }
  }

  public getSqliteFilePath(): string {
    return this.sqliteFilePath;
  }

  public getSqlFilePath(): string {
    return this.sqlFilePath;
  }

  public safeRestoreFromSqlFile(sqlContent: string): void {
    if (!sqlContent || typeof sqlContent !== 'string') return;

    let userStmt: StatementSync | null = null;
    let alertStmt: StatementSync | null = null;
    let metaStmt: StatementSync | null = null;

    try {
      userStmt = this.db.prepare(
        `INSERT OR REPLACE INTO ${this.tableUsers} (id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      alertStmt = this.db.prepare(
        `INSERT OR REPLACE INTO ${this.tableAlerts} (id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      metaStmt = this.db.prepare(
        `INSERT OR REPLACE INTO ${this.tableMeta} (key, value) VALUES (?, ?)`
      );
    } catch {
      return;
    }

    // Split statements safely by semicolon outside of quoted strings
    const statements: string[] = [];
    let current = '';
    let inQuote = false;
    let quoteChar = '';

    for (let i = 0; i < sqlContent.length; i++) {
      const char = sqlContent[i];
      if (inQuote) {
        current += char;
        if (char === quoteChar) {
          // Check for escaped quote (e.g. '' or \')
          if (quoteChar === "'" && i + 1 < sqlContent.length && sqlContent[i + 1] === "'") {
            current += sqlContent[i + 1];
            i++;
          } else if (sqlContent[i - 1] !== '\\') {
            inQuote = false;
          }
        }
      } else {
        if (char === "'" || char === '"' || char === '`') {
          inQuote = true;
          quoteChar = char;
          current += char;
        } else if (char === ';') {
          if (current.trim().length > 0) {
            statements.push(current.trim());
          }
          current = '';
        } else {
          current += char;
        }
      }
    }
    if (current.trim().length > 0) {
      statements.push(current.trim());
    }

    const parseSqlValues = (valuesStr: string): (string | number | null)[] => {
      const result: (string | number | null)[] = [];
      let i = 0;
      const len = valuesStr.length;
      while (i < len && valuesStr[i] !== '(') i++;
      if (i < len && valuesStr[i] === '(') i++;

      while (i < len) {
        while (i < len && /\s/.test(valuesStr[i])) i++;
        if (i >= len || valuesStr[i] === ')') break;

        if (valuesStr[i] === "'") {
          i++; // Skip opening quote
          let str = '';
          while (i < len) {
            if (valuesStr[i] === "'") {
              if (i + 1 < len && valuesStr[i + 1] === "'") {
                str += "'";
                i += 2;
              } else {
                i++; // Skip closing quote
                break;
              }
            } else if (valuesStr[i] === '\\' && i + 1 < len) {
              str += valuesStr[i + 1];
              i += 2;
            } else {
              str += valuesStr[i];
              i++;
            }
          }
          result.push(str);
        } else if (valuesStr.substring(i, i + 4).toUpperCase() === 'NULL') {
          result.push(null);
          i += 4;
        } else {
          let token = '';
          while (i < len && valuesStr[i] !== ',' && valuesStr[i] !== ')' && !/\s/.test(valuesStr[i])) {
            token += valuesStr[i];
            i++;
          }
          if (token.toLowerCase() === 'true') {
            result.push(1);
          } else if (token.toLowerCase() === 'false') {
            result.push(0);
          } else {
            const num = Number(token);
            result.push(isNaN(num) ? token : num);
          }
        }

        while (i < len && /\s/.test(valuesStr[i])) i++;
        if (i < len && valuesStr[i] === ',') i++;
      }
      return result;
    };

    for (const stmt of statements) {
      // Must strictly be an INSERT OR REPLACE INTO statement
      if (!stmt.toUpperCase().startsWith('INSERT OR REPLACE INTO')) {
        // Strictly ignore/skip DDL, DROP, ALTER, DELETE, ATTACH, PRAGMA, etc.
        continue;
      }

      const match = stmt.match(/^INSERT\s+OR\s+REPLACE\s+INTO\s+([`"'a-zA-Z0-9_]+)\s*\([^)]+\)\s*VALUES\s*(.*)$/is);
      if (!match) continue;

      const rawTable = match[1].replace(/[`"']/g, '').toLowerCase();
      const rawValues = match[2].trim();

      if (rawTable === this.tableUsers.toLowerCase() || rawTable.endsWith('_users') || rawTable === 'users') {
        try {
          const vals = parseSqlValues(rawValues);
          if (vals.length >= 6) {
            const id = String(vals[0] || '');
            const username = String(vals[1] || '');
            const password_hash = String(vals[2] || '');
            const salt = String(vals[3] || '');
            const role = String(vals[4] || 'viewer');
            const created_at = typeof vals[5] === 'number' ? vals[5] : Date.now();
            const last_login_at = typeof vals[6] === 'number' ? vals[6] : null;
            const must_change_password = vals[7] ? 1 : 0;
            const token_version = typeof vals[8] === 'number' ? vals[8] : 1;
            const is_active = vals.length >= 10 && vals[9] === 0 ? 0 : 1;
            userStmt.run(id, username, password_hash, salt, role, created_at, last_login_at, must_change_password, token_version, is_active);
          }
        } catch { }
      } else if (rawTable === this.tableAlerts.toLowerCase() || rawTable.endsWith('_alert_configs') || rawTable === 'alert_configs') {
        try {
          const vals = parseSqlValues(rawValues);
          if (vals.length >= 10) {
            const id = String(vals[0] || '');
            const channel = String(vals[1] || '');
            const enabled = vals[2] ? 1 : 0;
            const level_threshold = String(vals[3] || 'error');
            const ciphertext = String(vals[4] || '');
            const iv = String(vals[5] || '');
            const auth_tag = String(vals[6] || '');
            const salt = String(vals[7] || '');
            const created_at = typeof vals[8] === 'number' ? vals[8] : Date.now();
            const updated_at = typeof vals[9] === 'number' ? vals[9] : Date.now();
            alertStmt.run(id, channel, enabled, level_threshold, ciphertext, iv, auth_tag, salt, created_at, updated_at);
          }
        } catch { }
      } else if (rawTable === this.tableMeta.toLowerCase() || rawTable.endsWith('_system_meta') || rawTable === 'system_meta') {
        try {
          const vals = parseSqlValues(rawValues);
          if (vals.length >= 2) {
            const key = String(vals[0] || '');
            const value = String(vals[1] || '');
            metaStmt.run(key, value);
          }
        } catch { }
      }
    }
  }
}

function escapeSqlString(val: any): string {
  if (val === null || val === undefined) return "''";
  const str = String(val);
  return "'" + str.replace(/'/g, "''") + "'";
}

function escapeSqlNumber(val: any, fallback = 0): number {
  const n = Number(val);
  return isNaN(n) ? fallback : n;
}

function escapeSqlNullableNumber(val: any): string {
  if (val === null || val === undefined) return 'NULL';
  const n = Number(val);
  return isNaN(n) ? 'NULL' : String(n);
}

