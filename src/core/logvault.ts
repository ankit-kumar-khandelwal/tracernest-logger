import { createServer, IncomingMessage, ServerResponse, Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { TracerNestLoggerConfig, LogLevel, ExcludedRouteRule, LogEntry } from '../types';
import { CryptoSecurity } from '../security/crypto';
import { RBACManager } from '../security/rbac';
import { UserStore } from '../security/user-store';
import { SqlStore } from '../security/sql-store';
import { RateLimiter } from '../security/rate-limiter';
import { LogSanitizer } from '../security/log-sanitizer';
import { RingBuffer } from './ring-buffer';
import { TerminalInterceptor } from './interceptor';
import { StreamManager } from './stream-manager';
import { AuditLogger } from './audit';
import { AlertDispatcher } from '../alerts/alert-dispatcher';
import { TTLManager } from './ttl-manager';
import { HttpLogger } from '../middleware/http-logger';
import { HttpHandler } from '../middleware/handler';
import { GracefulShutdownManager } from './graceful-shutdown';
import { TelemetryClient } from '../telemetry/telemetry-client';
import { TraceContextManager } from './trace-context';
import { LogArchiver } from './archiver';
import { RuntimeMonitor } from './runtime-monitor';
import { NormalizedTracerNestConfig, validateAndNormalizeConfig } from './config-validator';
import { normalizeLogLevel } from './level-normalizer';

export class TracerNestLogger {
  public readonly config: NormalizedTracerNestConfig;
  public readonly secret!: string;
  public readonly rbac!: RBACManager;
  public readonly sqlStore!: SqlStore;
  public readonly userStore!: UserStore;
  public readonly alertDispatcher!: AlertDispatcher;
  public readonly ttlManager!: TTLManager;
  public readonly ringBuffer!: RingBuffer;
  public readonly interceptor!: TerminalInterceptor;
  public readonly streamManager!: StreamManager;
  public readonly auditLogger!: AuditLogger;
  public readonly rateLimiter!: RateLimiter;
  public readonly httpLogger!: HttpLogger;
  public readonly httpHandler!: HttpHandler;
  public readonly shutdownManager!: GracefulShutdownManager;
  public readonly archiver!: LogArchiver;
  public readonly runtimeMonitor!: RuntimeMonitor;
  public readonly telemetry!: TelemetryClient;
  public readonly basePath: string;
  public readonly publicPath: string;

  private server: Server | null = null;
  private isStopped: boolean = false;

  constructor(config: TracerNestLoggerConfig = {}) {
    const effectiveConfig = validateAndNormalizeConfig(config);
    this.config = effectiveConfig;

    const { basePath, publicPath } = this.resolveMountPaths(effectiveConfig);
    this.basePath = basePath;
    this.publicPath = publicPath;

    const activeEncryptionKey = this.initStorageAndSecurity(effectiveConfig);
    this.initBufferingAndRetention(effectiveConfig);
    this.initIngestionAndHandlers(effectiveConfig, activeEncryptionKey);
    this.initLifecycleServices(effectiveConfig);
  }

  private trimEdgeSlashes(value: string, trimLeading: boolean, trimTrailing: boolean): string {
    let start = 0;
    let end = value.length;
    if (trimLeading) {
      while (start < end && value.charCodeAt(start) === 47) start++;
    }
    if (trimTrailing) {
      while (end > start && value.charCodeAt(end - 1) === 47) end--;
    }
    return start === 0 && end === value.length ? value : value.slice(start, end);
  }

  private resolveMountPaths(config: NormalizedTracerNestConfig): { basePath: string; publicPath: string } {
    let basePath = config.path || '/tracernest-logger';
    if (!basePath.startsWith('/')) basePath = '/' + basePath;
    if (basePath.endsWith('/') && basePath.length > 1) basePath = basePath.slice(0, -1);

    let publicPath = config.publicPath;
    if (!publicPath && config.apiPrefix) {
      const prefixed = config.apiPrefix.startsWith('/') ? config.apiPrefix : '/' + config.apiPrefix;
      const cleanPfx = this.trimEdgeSlashes(prefixed, false, true);
      const cleanBase = this.trimEdgeSlashes(basePath, true, false);
      publicPath = `${cleanPfx}/${cleanBase}`;
    }

    return { basePath, publicPath: publicPath || basePath };
  }

  private initStorageAndSecurity(effectiveConfig: NormalizedTracerNestConfig): string {
    const userEncryptionKey = effectiveConfig.encryptionKey || effectiveConfig.secret || effectiveConfig.masterKey;

    (this as any).sqlStore = new SqlStore({
      dataDir: effectiveConfig.dataDir,
      sqlFilePath: effectiveConfig.sqlFilePath,
      sqliteFilePath: effectiveConfig.sqliteFilePath,
      masterKey: userEncryptionKey,
      dialect: effectiveConfig.dialect,
      mysql: effectiveConfig.mysql,
      postgres: effectiveConfig.postgres,
      tablePrefix: effectiveConfig.tablePrefix,
      maxPersistedLogs: effectiveConfig.maxPersistedLogs
    });

    (this as any).secret = userEncryptionKey || this.sqlStore.getMasterKey();
    const activeEncryptionKey = userEncryptionKey || this.secret;

    (this as any).rbac = new RBACManager(effectiveConfig.customRolePermissions);
    (this as any).userStore = new UserStore(this.sqlStore);
    this.seedInitialAdminIfConfigured(effectiveConfig);

    (this as any).alertDispatcher = new AlertDispatcher(this.sqlStore);
    (this as any).auditLogger = new AuditLogger(1000, this.sqlStore);
    (this as any).rateLimiter = new RateLimiter(effectiveConfig.rateLimit);

    return activeEncryptionKey;
  }

  private seedInitialAdminIfConfigured(effectiveConfig: NormalizedTracerNestConfig): void {
    const adminUser = effectiveConfig.initialAdmin?.username;
    const adminPass = effectiveConfig.initialAdmin?.password;
    if (!adminUser || !adminPass || this.userStore.hasUsers()) {
      return;
    }

    try {
      this.userStore.createUser(adminUser, adminPass, 'admin');
      console.log(`[TracerNest-Logger] Initial administrator account '${adminUser}' provisioned successfully.`);
    } catch (err: any) {
      console.error(`[TracerNest-Logger] Failed to provision initialAdmin '${adminUser}':`, err?.message || err);
    }
  }

  private initBufferingAndRetention(effectiveConfig: NormalizedTracerNestConfig): void {
    const shouldPersistLogs = effectiveConfig.persistLogs !== false;

    (this as any).ringBuffer = new RingBuffer(
      effectiveConfig.bufferSize,
      this.sqlStore,
      shouldPersistLogs,
      {
        maxMemoryBytes: effectiveConfig.maxMemoryBytes,
        maxEntryBytes: effectiveConfig.maxEntryBytes
      }
    );

    if (shouldPersistLogs) {
      this.sqlStore.enforceMaxPersistedLogs(effectiveConfig.maxPersistedLogs);
      try {
        const persistedLogs = this.sqlStore.getRecentLogs(effectiveConfig.bufferSize);
        if (persistedLogs.length > 0) {
          this.ringBuffer.loadPersistedLogs(persistedLogs);
        }
      } catch (err) {
        this.sqlStore.recordStorageError('startupLoadPersistedLogs', err);
      }
    }

    (this as any).streamManager = new StreamManager(effectiveConfig.sse);

    (this as any).ttlManager = new TTLManager({
      config: effectiveConfig.ttl,
      ringBuffer: this.ringBuffer,
      sqlStore: this.sqlStore,
      maxPersistedLogs: effectiveConfig.maxPersistedLogs,
      skipSqlPurge: effectiveConfig.archive?.enabled === true
    });

    (this as any).archiver = new LogArchiver(this.sqlStore, effectiveConfig.archive);
    if (this.archiver.isEnabled()) {
      this.archiver.start();
    }
  }

  private initIngestionAndHandlers(
    effectiveConfig: NormalizedTracerNestConfig,
    activeEncryptionKey: string
  ): void {
    const shouldEncryptPayloads = effectiveConfig.encryptPayloads !== false && Boolean(activeEncryptionKey);

    (this as any).httpLogger = new HttpLogger({
      ringBuffer: this.ringBuffer,
      streamManager: this.streamManager,
      ttlManager: this.ttlManager,
      alertDispatcher: this.alertDispatcher,
      basePath: this.basePath,
      trustProxy: effectiveConfig.trustProxy,
      maxBodyBytes: effectiveConfig.maxHttpBodyBytes,
      redactSensitive: effectiveConfig.redactSensitive ?? true,
      sensitiveHeaders: effectiveConfig.sensitiveHeaders,
      sensitiveFieldKeys: effectiveConfig.sensitiveFieldKeys,
      excludeRoutes: effectiveConfig.excludeRoutes,
      customPatterns: effectiveConfig.customRedactionPatterns,
      encryptionKey: activeEncryptionKey,
      encryptPayloads: shouldEncryptPayloads,
      traceContext: effectiveConfig.traceContext
    });

    try {
      const persistedExcludedRoutes = this.sqlStore.getExcludedRoutes();
      this.httpLogger.setDynamicExcludedRoutes(persistedExcludedRoutes);
    } catch {}

    (this as any).interceptor = new TerminalInterceptor({
      redactSensitive: effectiveConfig.redactSensitive ?? true,
      customPatterns: effectiveConfig.customRedactionPatterns,
      callback: (entry) => {
        const activeTrace = effectiveConfig.traceContext !== false ? TraceContextManager.getActiveContext() : undefined;
        const enrichedEntry = activeTrace && !entry.metadata?.trace
          ? { ...entry, metadata: { ...(entry.metadata || {}), trace: activeTrace } }
          : entry;
        const sanitizedEntry = this.sanitizeEntry(enrichedEntry);
        this.ttlManager.applyTTL(sanitizedEntry);
        this.ringBuffer.push(sanitizedEntry);
        this.streamManager.broadcast(sanitizedEntry);
        this.alertDispatcher.dispatch(sanitizedEntry);
      }
    });

    if (effectiveConfig.interceptStdout !== false || effectiveConfig.interceptStderr !== false) {
      this.interceptor.attach(
        effectiveConfig.interceptStdout !== false,
        effectiveConfig.interceptStderr !== false
      );
    }

    (this as any).runtimeMonitor = new RuntimeMonitor(effectiveConfig.runtimeMonitor);

    (this as any).httpHandler = new HttpHandler({
      config: effectiveConfig,
      userStore: this.userStore,
      sqlStore: this.sqlStore,
      alertDispatcher: this.alertDispatcher,
      ttlManager: this.ttlManager,
      rbac: this.rbac,
      ringBuffer: this.ringBuffer,
      streamManager: this.streamManager,
      auditLogger: this.auditLogger,
      rateLimiter: this.rateLimiter,
      secret: this.secret,
      httpLogger: this.httpLogger,
      runtimeMonitor: this.runtimeMonitor
    });
  }

  private initLifecycleServices(effectiveConfig: NormalizedTracerNestConfig): void {
    const shutdownOpts = typeof effectiveConfig.gracefulShutdown === 'object' ? effectiveConfig.gracefulShutdown : {};
    (this as any).shutdownManager = new GracefulShutdownManager(this, undefined, shutdownOpts);
    if (effectiveConfig.gracefulShutdown !== false) {
      this.shutdownManager.attach();
    }

    (this as any).telemetry = new TelemetryClient(effectiveConfig, this.sqlStore);
    this.telemetry.start();
  }

  private sanitizeEntry(entry: LogEntry): LogEntry {
    return LogSanitizer.sanitizeLogEntry(entry, {
      redactSensitive: this.config.redactSensitive !== false,
      customPatterns: this.config.customRedactionPatterns,
      sensitiveFieldKeys: this.config.sensitiveFieldKeys
    });
  }

  /**
   * Combined Express / Connect Middleware
   * Routes TraceNest requests seamlessly to the dashboard & API, while logging application requests.
   */
  public middleware(): (req: IncomingMessage, res: ServerResponse, next: (err?: any) => void) => void {
    const handlerMiddleware = this.httpHandler.middleware();
    const httpLoggerMiddleware = this.httpLogger.middleware();

    return (req, res, next) => {
      if (this.config.interceptHttp === false) {
        return handlerMiddleware(req, res, next);
      }

      if (this.httpHandler.isMatch(req)) {
        return handlerMiddleware(req, res, next);
      }

      httpLoggerMiddleware(req, res, next);
    };
  }

  /**
   * Manually handle incoming native HTTP requests
   */
  public async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    return this.httpHandler.handleRequest(req, res);
  }

  /**
   * Attach TraceNest directly to an existing Node HTTP server instance
   */
  public attach(server: Server): void {
    this.shutdownManager.setServer(server);
    const existingListeners = server.listeners('request').slice(0);
    server.removeAllListeners('request');

    server.on('request', async (req: IncomingMessage, res: ServerResponse) => {
      const handled = await this.httpHandler.handleRequest(req, res);
      if (!handled) {
        for (const listener of existingListeners) {
          listener.call(server, req, res);
        }
      }
    });
  }

  /**
   * Start a dedicated HTTP server for LogVault on a standalone port
   */
  public listen(port: number, host = '0.0.0.0', callback?: () => void): Server {
    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      this.httpHandler.handleRequest(req, res).then(handled => {
        if (!handled && !res.headersSent && !res.writableEnded) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not Found');
        }
      }).catch(err => {
        console.error('[TracerNest-Logger] HTTP request error:', err?.stack || err?.message || err);
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal Server Error' }));
        }
      });
    });

    this.shutdownManager.setServer(this.server);
    this.server.listen(port, host, callback);
    return this.server;
  }

  /**
   * Programmatic logging helper. Automatically correlates active W3C trace context
   * and applies centralized redaction + safe serialization.
   */
  public log(level: LogLevel, message: string, metadata?: Record<string, unknown>): void {
    const activeTrace = this.config.traceContext !== false ? TraceContextManager.getActiveContext() : undefined;
    const mergedMetadata = activeTrace
      ? { ...(metadata || {}), trace: activeTrace }
      : metadata;
    const rawEntry: LogEntry = {
      id: `log_${Date.now()}_${CryptoSecurity.generateSecret(4)}`,
      timestamp: Date.now(),
      level,
      source: 'api',
      message,
      raw: message,
      metadata: mergedMetadata
    };
    const entry = this.sanitizeEntry(rawEntry);
    this.ttlManager.applyTTL(entry);
    this.ringBuffer.push(entry);
    this.streamManager.broadcast(entry);
    this.alertDispatcher.dispatch(entry);
  }

  public debug(message: string, metadata?: Record<string, unknown>): void {
    this.log('debug', message, metadata);
  }

  public info(message: string, metadata?: Record<string, unknown>): void {
    this.log('info', message, metadata);
  }

  public warn(message: string, metadata?: Record<string, unknown>): void {
    this.log('warn', message, metadata);
  }

  public error(message: string, metadata?: Record<string, unknown>): void {
    this.log('error', message, metadata);
  }

  /**
   * Returns a zero-dependency Node.js Writable stream for piping existing
   * loggers (morgan, pino, winston Stream transport, etc.) into TracerNest.
   */
  public logStream(defaultLevel: LogLevel = 'info'): Writable {
    return new Writable({
      write: (chunk, _encoding, callback) => {
        try {
          const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
          for (const rawLine of text.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) continue;
            if (line.startsWith('{') && line.endsWith('}')) {
              try {
                const parsed = JSON.parse(line) as Record<string, unknown>;
                const { level, msg, message, ...rest } = parsed;
                const resolvedMsg = typeof msg === 'string' ? msg : (typeof message === 'string' ? message : line);
                const resolvedLevel = normalizeLogLevel(level, defaultLevel);
                this.log(resolvedLevel, resolvedMsg, Object.keys(rest).length > 0 ? rest : undefined);
                continue;
              } catch {
                // Fall through to plain-text logging if line is not valid JSON.
              }
            }
            this.log(defaultLevel, line);
          }
        } catch {
          // Never crash host stream pipelines on logging errors.
        }
        callback();
      }
    });
  }

  /**
   * Returns a zero-dependency Winston-compatible transport object ({ log(info, cb) })
   * so existing Winston setups can forward logs into TracerNest without extra packages.
   */
  public winstonTransport(): { log: (info: Record<string, unknown>, callback?: () => void) => void } {
    return {
      log: (info: Record<string, unknown>, callback?: () => void) => {
        try {
          const { level, message, ...rest } = info || {};
          const resolvedLevel = normalizeLogLevel(level, 'info');
          const resolvedMsg = typeof message === 'string' ? message : String(message ?? '');
          this.log(resolvedLevel, resolvedMsg, Object.keys(rest).length > 0 ? rest : undefined);
        } catch {
          // Fail-safe: never disrupt host logger pipeline.
        }
        if (typeof callback === 'function') callback();
      }
    };
  }

  public getExcludedRoutes(): ExcludedRouteRule[] {
    return this.sqlStore.getExcludedRoutes();
  }

  public addExcludedRoute(rule: Omit<ExcludedRouteRule, 'id' | 'createdAt'>): ExcludedRouteRule {
    const rules = this.sqlStore.getExcludedRoutes();
    const newRule: ExcludedRouteRule = {
      id: `excl_${Date.now()}_${randomUUID().slice(0, 6)}`,
      path: rule.path,
      method: rule.method || 'ALL',
      description: rule.description,
      enabled: rule.enabled !== false,
      createdAt: Date.now()
    };
    rules.push(newRule);
    this.sqlStore.saveExcludedRoutes(rules);
    this.httpLogger.setDynamicExcludedRoutes(rules);
    return newRule;
  }

  public deleteExcludedRoute(id: string): boolean {
    const rules = this.sqlStore.getExcludedRoutes();
    const filtered = rules.filter(r => r.id !== id);
    if (filtered.length !== rules.length) {
      this.sqlStore.saveExcludedRoutes(filtered);
      this.httpLogger.setDynamicExcludedRoutes(filtered);
      return true;
    }
    return false;
  }

  public toggleExcludedRoute(id: string, enabled?: boolean): boolean {
    const rules = this.sqlStore.getExcludedRoutes();
    const target = rules.find(r => r.id === id);
    if (target) {
      target.enabled = enabled !== undefined ? enabled : !target.enabled;
      this.sqlStore.saveExcludedRoutes(rules);
      this.httpLogger.setDynamicExcludedRoutes(rules);
      return true;
    }
    return false;
  }

  public async archiveNow(now?: number) {
    return this.archiver.archiveNow(now);
  }

  public async deleteTelemetryData(): Promise<{ deleted: boolean; installationId?: string }> {
    return this.telemetry.deleteData();
  }

  public async gracefulShutdown(signal?: string): Promise<void> {
    return this.shutdownManager.shutdown(signal);
  }

  /**
   * Idempotently stop ingestion, streams, background timers, SQL store, and standalone HTTP server.
   */
  public stop(): void {
    if (this.isStopped) return;
    this.isStopped = true;

    this.telemetry.stop();
    this.shutdownManager.detach();
    this.interceptor.restore();
    this.runtimeMonitor.destroy();
    this.ttlManager.destroy();
    this.archiver.stop();
    this.rateLimiter.destroy();
    this.streamManager.destroy();
    this.sqlStore.close();

    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }
}

export class TraceNest extends TracerNestLogger { }
export class LogVault extends TracerNestLogger { }
