import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { LogVaultConfig, Permission, UserProfile, ServerHealthInfo, ExcludedRouteRule, LogEntry, LogLevel } from '../types';
import { CryptoSecurity } from '../security/crypto';
import { RBACManager } from '../security/rbac';
import { UserStore } from '../security/user-store';
import { SqlStore } from '../security/sql-store';
import { RateLimiter } from '../security/rate-limiter';
import { RingBuffer } from '../core/ring-buffer';
import { StreamManager } from '../core/stream-manager';
import { AuditLogger } from '../core/audit';
import { AlertDispatcher } from '../alerts/alert-dispatcher';
import { TTLManager } from '../core/ttl-manager';
import { HttpLogger } from './http-logger';
import { RuntimeMonitor } from '../core/runtime-monitor';
import { normalizeLogLevel } from '../core/level-normalizer';
import { extractClientIp, extractRealIp } from '../security/client-ip';
import { FastCrypto } from '../security/fast-crypto';
import { LogSanitizer } from '../security/log-sanitizer';
import { ClientValidationError, getSafePublicErrorMessage } from '../security/validation-error';
import { getDashboardHtml, sanitizeSvg } from '../ui/dashboard-html';

export class HttpHandler {
  private config: LogVaultConfig;
  private basePath: string;
  private publicPath?: string;
  private secret: string;
  private userStore: UserStore;
  private sqlStore: SqlStore;
  private alertDispatcher: AlertDispatcher;
  private ttlManager: TTLManager;
  private rbac: RBACManager;
  private ringBuffer: RingBuffer;
  private streamManager: StreamManager;
  private auditLogger: AuditLogger;
  private rateLimiter: RateLimiter;
  private httpLogger?: HttpLogger;
  private runtimeMonitor?: RuntimeMonitor;
  private streamTickets = new Map<string, { userId: string; expiresAt: number }>();
  private sessionDurationSeconds: number;
  private sessionIdleTimeoutSeconds: number;

  constructor(dependencies: {
    config: LogVaultConfig;
    userStore: UserStore;
    sqlStore: SqlStore;
    alertDispatcher: AlertDispatcher;
    ttlManager: TTLManager;
    rbac: RBACManager;
    ringBuffer: RingBuffer;
    streamManager: StreamManager;
    auditLogger: AuditLogger;
    rateLimiter: RateLimiter;
    secret: string;
    httpLogger?: HttpLogger;
    runtimeMonitor?: RuntimeMonitor;
  }) {
    this.config = dependencies.config;
    this.userStore = dependencies.userStore;
    this.sqlStore = dependencies.sqlStore;
    this.alertDispatcher = dependencies.alertDispatcher;
    this.ttlManager = dependencies.ttlManager;
    this.rbac = dependencies.rbac;
    this.ringBuffer = dependencies.ringBuffer;
    this.streamManager = dependencies.streamManager;
    this.auditLogger = dependencies.auditLogger;
    this.rateLimiter = dependencies.rateLimiter;
    this.secret = dependencies.secret;
    this.httpLogger = dependencies.httpLogger;
    this.runtimeMonitor = dependencies.runtimeMonitor;

    let p = dependencies.config.path || dependencies.config.basePath || '/logvault';
    if (!p.startsWith('/')) p = '/' + p;
    if (p.endsWith('/') && p.length > 1) p = p.slice(0, -1);
    this.basePath = p;

    let pub = dependencies.config.publicPath;
    if (!pub && dependencies.config.apiPrefix) {
      const pfx = dependencies.config.apiPrefix.startsWith('/') ? dependencies.config.apiPrefix : '/' + dependencies.config.apiPrefix;
      let cleanPfx = pfx;
      while (cleanPfx.endsWith('/')) cleanPfx = cleanPfx.slice(0, -1);
      let cleanBase = this.basePath;
      while (cleanBase.startsWith('/')) cleanBase = cleanBase.slice(1);
      pub = `${cleanPfx}/${cleanBase}`;
    }
    if (pub) {
      let cleanPub = pub.startsWith('/') ? pub : '/' + pub;
      while (cleanPub.endsWith('/')) cleanPub = cleanPub.slice(0, -1);
      this.publicPath = cleanPub;
    } else {
      this.publicPath = undefined;
    }

    this.sessionDurationSeconds = dependencies.config.sessionDurationSeconds ?? 86400;
    this.sessionIdleTimeoutSeconds = dependencies.config.sessionIdleTimeoutSeconds ?? 1800;
  }

  /**
   * Return candidate base path prefixes to match against.
   * Enables seamless support for Nginx reverse proxies with rewrite rules
   * (e.g. location /api/ proxy_pass rewrites), subpath mounting,
   * and both 'tracernest' and 'tracenest' spellings.
   */
  public getCandidateBasePaths(): string[] {
    const paths = new Set<string>();
    const add = (candidate?: string) => {
      if (!candidate) return;
      let clean = candidate.trim();
      if (!clean.startsWith('/')) clean = '/' + clean;
      if (clean.endsWith('/') && clean.length > 1) clean = clean.slice(0, -1);
      paths.add(clean);
    };

    add(this.basePath);
    if (this.publicPath) add(this.publicPath);

    // If basePath doesn't start with /api, also register /api/basePath
    if (!this.basePath.startsWith('/api/') && this.basePath !== '/api') {
      add(`/api${this.basePath}`);
    } else {
      // If basePath starts with /api/, also register without /api/ for Nginx prefix stripping
      let withoutApi = this.basePath.startsWith('/api/') ? this.basePath.slice(4) : '/';
      while (withoutApi.length > 1 && withoutApi.endsWith('/')) {
        withoutApi = withoutApi.slice(0, -1);
      }
      if (withoutApi) add(withoutApi);
    }

    // Support both 'tracernest' and 'tracenest' spellings
    for (const item of Array.from(paths)) {
      if (item.includes('tracernest')) {
        add(item.replace(/tracernest/g, 'tracenest'));
      } else if (item.includes('tracenest')) {
        add(item.replace(/tracenest/g, 'tracernest'));
      }
    }

    return Array.from(paths).sort((a, b) => b.length - a.length);
  }

  /**
   * Check if an incoming request matches any candidate TracerNest route
   */
  public isMatch(req: IncomingMessage): boolean {
    const expressBaseUrl = (req as any).baseUrl || '';
    const originalUrl = (req as any).originalUrl || req.url || '/';
    const url = req.url || '/';

    const candidates = this.getCandidateBasePaths();
    return candidates.some(bp =>
      (expressBaseUrl === bp || expressBaseUrl.endsWith(bp)) ||
      (url === bp || url.startsWith(bp + '/') || url.startsWith(bp + '?')) ||
      (originalUrl === bp || originalUrl.startsWith(bp + '/') || originalUrl.startsWith(bp + '?'))
    );
  }

  public middleware(): (req: IncomingMessage, res: ServerResponse, next: (err?: any) => void) => void {
    return (req, res, next) => {
      if (this.isMatch(req)) {
        this.handleRequest(req, res).then(handled => {
          if (!handled) next();
        }).catch(err => {
          console.error('[TracerNest-Logger] Internal Handler Error:', err);
          this.sendJson(res, 500, { error: 'Internal server error' });
        });
      } else {
        next();
      }
    };
  }

  private parseRequestTarget(target: string): { pathname: string; searchParams: URLSearchParams } {
    const cleanTarget = (target || '/').split('#')[0];
    const qIdx = cleanTarget.indexOf('?');
    const rawPath = qIdx === -1 ? cleanTarget : cleanTarget.slice(0, qIdx);
    const query = qIdx === -1 ? '' : cleanTarget.slice(qIdx + 1);

    let pathname = rawPath || '/';
    const schemeIdx = pathname.indexOf('://');
    if (schemeIdx > 0) {
      const slashAfterHost = pathname.indexOf('/', schemeIdx + 3);
      pathname = slashAfterHost === -1 ? '/' : pathname.slice(slashAfterHost);
    }
    if (!pathname.startsWith('/')) {
      pathname = '/' + pathname;
    }
    return { pathname, searchParams: new URLSearchParams(query) };
  }

  public async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const expressBaseUrl = (req as any).baseUrl || '';
    const originalUrl = (req as any).originalUrl || req.url || '/';
    const rawUrl = req.url || '/';

    let subPath = '';
    const candidates = this.getCandidateBasePaths();
    let matchedPrefix = '';

    for (const bp of candidates) {
      if (expressBaseUrl === bp || expressBaseUrl.endsWith(bp)) {
        subPath = this.parseRequestTarget(rawUrl).pathname;
        matchedPrefix = bp;
        break;
      } else if (rawUrl === bp || rawUrl.startsWith(bp + '/') || rawUrl.startsWith(bp + '?')) {
        subPath = this.parseRequestTarget(rawUrl).pathname.slice(bp.length);
        matchedPrefix = bp;
        break;
      } else if (originalUrl === bp || originalUrl.startsWith(bp + '/') || originalUrl.startsWith(bp + '?')) {
        subPath = this.parseRequestTarget(originalUrl).pathname.slice(bp.length);
        matchedPrefix = bp;
        break;
      }
    }

    if (!matchedPrefix) {
      // Direct root microservice ingest fallback (e.g. POST /api/logs/ingest or /api/ingest)
      // Allows callers without basePath prefix to successfully ingest logs without 404
      const testPath = rawUrl.split('?')[0];
      if (req.method === 'POST' && (testPath === '/api/logs/ingest' || testPath === '/api/ingest')) {
        matchedPrefix = '';
        subPath = testPath;
      } else {
        return false;
      }
    }

    if (!subPath || !subPath.startsWith('/')) {
      subPath = '/' + (subPath || '');
    }

    const parsedUrl = this.parseRequestTarget(rawUrl);
    const method = (req.method || 'GET').toUpperCase();

    this.setSecurityHeaders(res);

    // Compute effective base path for client-side assets & API fetches (supporting Express sub-mounting and Nginx reverse proxy prefixes)
    let forwardedPrefix = (req.headers['x-forwarded-prefix'] as string || '').trim();
    while (forwardedPrefix.endsWith('/')) forwardedPrefix = forwardedPrefix.slice(0, -1);
    let effectiveBasePath = matchedPrefix || this.publicPath || this.basePath;
    if (expressBaseUrl && expressBaseUrl.endsWith(this.basePath)) {
      effectiveBasePath = expressBaseUrl;
    } else if (expressBaseUrl && !this.basePath.startsWith(expressBaseUrl)) {
      let cleanExpressBase = expressBaseUrl;
      while (cleanExpressBase.endsWith('/')) cleanExpressBase = cleanExpressBase.slice(0, -1);
      let cleanBase = this.basePath;
      while (cleanBase.startsWith('/')) cleanBase = cleanBase.slice(1);
      effectiveBasePath = `${cleanExpressBase}/${cleanBase}`;
    } else if (forwardedPrefix && !effectiveBasePath.startsWith(forwardedPrefix)) {
      let cleanEffective = effectiveBasePath;
      while (cleanEffective.startsWith('/')) cleanEffective = cleanEffective.slice(1);
      effectiveBasePath = `${forwardedPrefix}/${cleanEffective}`;
    }

    // 1. Dashboard UI Root & Direct Auth Pages
    if (method === 'GET' && (subPath === '/' || subPath === '' || subPath === '/login' || subPath === '/setup')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const logoUri = this.resolveLogo(this.config.logo);
      res.end(getDashboardHtml(effectiveBasePath, this.config.title, logoUri));
      return true;
    }

    // 2. Auth Status: Checks if system has users (first-time setup detection)
    if (method === 'GET' && subPath === '/api/auth/status') {
      const initialized = this.userStore.hasUsers();
      const setupDisabled = Boolean(this.config.disableSetupApi);
      this.sendJson(res, 200, { initialized, setupDisabled });
      return true;
    }

    // 2.1 Server Health Check Diagnostic (SEC-05: Minimal public liveness probe; detailed diagnostics require authentication or explicit config)
    if (method === 'GET' && (subPath === '/api/health' || subPath === '/health')) {
      const authUser = this.authenticateRequest(req, parsedUrl);
      const allowPublicDetailed = this.config.healthCheck === 'detailed';
      const isDetailed = Boolean(authUser) || allowPublicDetailed;
      const health = this.getHealthInfo(isDetailed);
      const statusCode = health.status === 'unhealthy' ? 503 : 200;
      this.sendJson(res, statusCode, health);
      return true;
    }

    // 3. First-Time Setup: Create Root Administrator
    if (method === 'POST' && (subPath === '/api/auth/setup' || subPath === '/api/auth/setup/')) {
      if (this.config.disableSetupApi) {
        this.sendJson(res, 403, { error: 'Web administrator setup is disabled. Please configure initialAdmin or use the CLI reset utility.' });
        return true;
      }

      try {
        if (this.userStore.hasUsers()) {
          this.sendJson(res, 400, { error: 'System is already initialized. Please sign in or use reset.' });
          return true;
        }

        const body = await this.readJsonBody(req, res);
        if (body === null) return true;
        const username = body?.username;
        const password = body?.password;

        if (!username || !password) {
          this.sendJson(res, 400, { error: 'Username and password are required' });
          return true;
        }

        const adminProfile = this.userStore.createUser(username, password, 'admin');
        const token = this.issueSessionToken(
          {
            id: adminProfile.id,
            username: adminProfile.username,
            role: 'admin',
            tokenVersion: adminProfile.tokenVersion || 1
          },
          res,
          req
        );

        this.auditLogger.log({
          action: 'ROOT_ADMIN_SETUP',
          userId: adminProfile.id,
          username: adminProfile.username,
          ip: this.getClientIp(req),
          details: { message: 'First-time setup completed in encrypted SQL store' }
        });

        if (!res.headersSent) {
          this.sendJson(res, 201, {
            token,
            user: {
              ...adminProfile,
              permissions: this.rbac.getPermissions('admin')
            }
          });
        }
      } catch (err: any) {
        console.error('[TracerNest-Logger] Setup error creating admin user:', err?.stack || err?.message || err);
        const errMsg = String(err?.message || '');
        let userFacingError = 'Failed to create root administrator';

        // Detect SQLite directory permission or readonly database issues in Docker
        if (errMsg.includes('readonly') || errMsg.includes('EACCES') || errMsg.includes('permission denied')) {
          userFacingError = 'Storage permission error: Unable to write SQLite database file in the configured data directory.';
        } else if (errMsg.includes('locked') || errMsg.includes('busy')) {
          userFacingError = 'Database locked: Concurrent write conflict in SQLite. Enable WAL mode or use MySQL/PostgreSQL dialect.';
        }

        this.sendJson(res, 500, {
          error: 'Administrator Setup Failed',
          details: userFacingError
        });
      }
      return true;
    }

    // 4. Standard Login
    if (method === 'POST' && subPath === '/api/auth/login') {
      const clientIp = this.getClientIp(req);
      const ipLimit = this.rateLimiter.consume(`login:ip:${clientIp}`);

      if (!ipLimit.allowed) {
        this.sendJson(res, 429, {
          error: `Too many login attempts. Please try again in ${ipLimit.retryAfterSec} seconds.`
        });
        return true;
      }

      const body = await this.readJsonBody(req, res);
      if (body === null) return true;
      const username = body?.username;
      const password = body?.password;

      if (!username || !password) {
        this.sendJson(res, 400, { error: 'Username and password are required' });
        return true;
      }

      // SEC-10: Dual throttling - Account-keyed login throttle to protect against distributed brute-force
      const normalizedUsername = typeof username === 'string' ? username.toLowerCase().trim() : '';
      const userLimit = this.rateLimiter.consume(`login:user:${normalizedUsername}`);
      if (!userLimit.allowed) {
        this.sendJson(res, 429, {
          error: `Too many login attempts for this account. Please try again in ${userLimit.retryAfterSec} seconds.`
        });
        return true;
      }

      const user = this.userStore.verifyCredentials(username, password);
      if (!user) {
        this.auditLogger.log({
          action: 'AUTH_LOGIN_FAILED',
          username,
          ip: clientIp
        });
        this.sendJson(res, 401, { error: 'Invalid username or password' });
        return true;
      }

      this.rateLimiter.reset(`login:ip:${clientIp}`);
      this.rateLimiter.reset(`login:${clientIp}`);
      this.rateLimiter.reset(`login:user:${normalizedUsername}`);

      const permissions = this.rbac.getPermissions(user.role);
      const token = this.issueSessionToken(user, res, req);

      this.auditLogger.log({
        action: 'AUTH_LOGIN_SUCCESS',
        userId: user.id,
        username: user.username,
        ip: clientIp
      });

      this.sendJson(res, 200, {
        token,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          mustChangePassword: Boolean(user.mustChangePassword),
          permissions
        },
        mustChangePassword: Boolean(user.mustChangePassword)
      });
      return true;
    }

    // 4.1 Reset Setup via Web Disabled (Only server-side CLI command permitted)
    if (method === 'POST' && subPath === '/api/auth/reset') {
      this.sendJson(res, 403, {
        error: 'Web reset is disabled for security. Run "npm run reset--admin--user" in your server terminal to reset credentials.'
      });
      return true;
    }

    // 4.2 External Telemetry Ingest API (Laravel 13, Monolog, Microservices, Python, Go)
    if (method === 'POST' && (subPath === '/api/logs/ingest' || subPath === '/api/ingest')) {
      const authHeader = req.headers['authorization'];
      const apiKeyHeader = req.headers['x-api-key'] || req.headers['x-tracernest-key'] || req.headers['x-tracenest-key'];
      const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

      let isAuthorized = false;

      const singleApiKey = Array.isArray(apiKeyHeader) ? apiKeyHeader[0] : apiKeyHeader;

      if (singleApiKey && CryptoSecurity.constantTimeEqual(singleApiKey, this.secret)) {
        isAuthorized = true;
      } else if (bearerToken && CryptoSecurity.constantTimeEqual(bearerToken, this.secret)) {
        isAuthorized = true;
      } else {
        const authedUser = this.authenticateRequest(req, parsedUrl);
        if (authedUser) {
          isAuthorized = true;
        }
      }

      if (!isAuthorized) {
        this.sendJson(res, 401, { error: 'Unauthorized: Valid API key (x-tracernest-key) or Bearer token required for log ingestion' });
        return true;
      }

      const body = await this.readJsonBody(req, res);
      if (!body) return true;

      const rawEntries = Array.isArray(body) ? body : (Array.isArray(body.logs) ? body.logs : [body]);
      const ingested: LogEntry[] = [];

      for (const item of rawEntries) {
        if (!item || typeof item !== 'object') continue;
        const entryId = item.id || `log_ing_${Date.now()}_${randomBytes(4).toString('hex')}`;
        const level: LogLevel = normalizeLogLevel(item.level, 'info');
        const source = item.source || (item.framework ? String(item.framework) : 'external');
        const message = String(item.message || item.msg || item.raw || 'Telemetry event');
        let timestamp = Date.now();
        if (typeof item.timestamp === 'number' && Number.isFinite(item.timestamp)) {
          timestamp = item.timestamp;
        } else if (typeof item.timestamp === 'string') {
          const parsedTs = Date.parse(item.timestamp);
          if (Number.isFinite(parsedTs)) timestamp = parsedTs;
        }
        const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : (item.context || undefined);
        const tags = Array.isArray(item.tags)
          ? item.tags
          : (item.framework ? [String(item.framework), 'external'] : [source, 'external']);

        // Encrypt request/response payloads if payload encryption is enabled
        let processedMeta = metadata;
        const shouldEncrypt = this.config.encryptPayloads !== false && Boolean(this.secret);
        if (shouldEncrypt && processedMeta?.http) {
          if (processedMeta.http.requestBody && typeof processedMeta.http.requestBody === 'object' && !processedMeta.http.requestBody.__encrypted) {
            const enc = FastCrypto.encrypt(JSON.stringify(processedMeta.http.requestBody), this.secret);
            processedMeta.http.requestBody = {
              __encrypted: true,
              encrypted: true,
              algorithm: 'aes-256-gcm',
              ...enc
            };
          }
          if (processedMeta.http.responseBody && typeof processedMeta.http.responseBody === 'object' && !processedMeta.http.responseBody.__encrypted) {
            const enc = FastCrypto.encrypt(JSON.stringify(processedMeta.http.responseBody), this.secret);
            processedMeta.http.responseBody = {
              __encrypted: true,
              encrypted: true,
              algorithm: 'aes-256-gcm',
              ...enc
            };
          }
        }

        const rawEntry: LogEntry = {
          id: entryId,
          timestamp,
          level,
          source,
          message,
          raw: item.raw || message,
          metadata: processedMeta,
          tags
        };

        const logEntry = LogSanitizer.sanitizeLogEntry(rawEntry, {
          redactSensitive: this.config.redactSensitive ?? true,
          customPatterns: this.config.customRedactionPatterns,
          sensitiveFieldKeys: this.config.sensitiveFieldKeys
        });

        // Apply active TTL rules if matching
        this.ttlManager.applyTTL(logEntry);

        this.ringBuffer.push(logEntry);
        this.sqlStore.saveLog(logEntry);
        this.alertDispatcher.dispatch(logEntry);
        this.streamManager.broadcast(logEntry);
        ingested.push(logEntry);
      }

      this.sendJson(res, 200, { success: true, count: ingested.length, ids: ingested.map(i => i.id) });
      return true;
    }

    // Authenticate subsequent API routes
    let user = this.authenticateRequest(req, parsedUrl);

    // SEC-01: Support short-lived single-use ticket for EventSource SSE stream
    if (!user && subPath === '/api/logs/stream' && parsedUrl.searchParams.has('ticket')) {
      const ticket = parsedUrl.searchParams.get('ticket')!;
      const ticketUserId = this.consumeStreamTicket(ticket);
      if (ticketUserId) {
        const dbUser = this.userStore.getUserById(ticketUserId);
        if (dbUser && dbUser.isActive !== false) {
          user = {
            id: dbUser.id,
            username: dbUser.username,
            role: dbUser.role,
            permissions: this.rbac.getPermissions(dbUser.role),
            createdAt: dbUser.createdAt,
            lastLoginAt: dbUser.lastLoginAt,
            mustChangePassword: dbUser.mustChangePassword,
            tokenVersion: dbUser.tokenVersion
          };
        }
      }
    }

    if (!user) {
      this.sendJson(res, 401, { error: 'Unauthorized: Valid Bearer token required' });
      return true;
    }

    // 5. Current User Info
    if (method === 'GET' && subPath === '/api/auth/me') {
      const userRecord = this.userStore.getUserById(user.id);
      const permissions = this.rbac.getPermissions(user.role);
      this.sendJson(res, 200, {
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          mustChangePassword: Boolean(userRecord?.mustChangePassword),
          permissions
        }
      });
      return true;
    }

    // 5.1 Change Password (Required when temporary reset password is used)
    if (method === 'POST' && subPath === '/api/auth/change-password') {
      const body = await this.readJsonBody(req, res);
      if (body === null) return true;
      const newPassword = body?.newPassword;

      if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
        this.sendJson(res, 400, { error: 'New password must be at least 6 characters' });
        return true;
      }

      try {
        this.userStore.changePassword(user.id, newPassword);

        this.auditLogger.log({
          action: 'AUTH_PASSWORD_CHANGED',
          userId: user.id,
          username: user.username,
          ip: this.getClientIp(req),
          details: { message: 'Password changed successfully in SQL store' }
        });

        const refreshedUser = this.userStore.getUserById(user.id);
        this.revokeStreamTicketsForUser(user.id);
        const freshToken = this.issueSessionToken(
          {
            id: user.id,
            username: user.username,
            role: refreshedUser?.role || user.role,
            tokenVersion: refreshedUser?.tokenVersion || 1
          },
          res,
          req
        );

        this.sendJson(res, 200, {
          success: true,
          message: 'Password updated successfully',
          token: freshToken
        });
      } catch (err: any) {
        this.sendSafeCatchError(res, err, 'Password update failure', 'Failed to update password');
      }
      return true;
    }

    // 5.2 Logout (Revoke active server-side session & clear HttpOnly cookie)
    if (method === 'POST' && subPath === '/api/auth/logout') {
      const rawToken = this.extractRequestToken(req);
      if (rawToken) {
        const claims = CryptoSecurity.verifyToken<{ sid?: string }>(rawToken, this.secret);
        if (claims?.sid) {
          this.sqlStore.revokeSession(claims.sid);
        }
      }
      this.revokeStreamTicketsForUser(user.id);
      this.auditLogger.log({
        action: 'AUTH_LOGOUT',
        userId: user.id,
        username: user.username,
        ip: this.getClientIp(req)
      });
      this.clearSessionCookie(res, req);
      this.sendJson(res, 200, { success: true, message: 'Logged out successfully' });
      return true;
    }

    // 5.3 Generate Short-Lived Single-Use Stream Ticket for EventSource (SEC-01)
    if (method === 'POST' && subPath === '/api/logs/stream/ticket') {
      if (!this.checkPermission(res, user.role, 'logs:stream')) return true;
      const ticket = this.createStreamTicket(user.id);
      this.sendJson(res, 200, { ticket, expiresIn: 15 });
      return true;
    }

    // 6. Query Logs
    if (method === 'GET' && subPath === '/api/logs') {
      if (!this.checkPermission(res, user.role, 'logs:read')) return true;

      const search = parsedUrl.searchParams.get('search') || undefined;
      const isRegex = parsedUrl.searchParams.get('isRegex') === 'true';
      const level = (parsedUrl.searchParams.get('level') as any) || undefined;
      const source = (parsedUrl.searchParams.get('source') as any) || undefined;
      const traceId = parsedUrl.searchParams.get('traceId') || undefined;
      const from = parsedUrl.searchParams.get('from') ? parseInt(parsedUrl.searchParams.get('from')!, 10) : undefined;
      const to = parsedUrl.searchParams.get('to') ? parseInt(parsedUrl.searchParams.get('to')!, 10) : undefined;
      const limit = parsedUrl.searchParams.get('limit') ? parseInt(parsedUrl.searchParams.get('limit')!, 10) : 100;
      const offset = parsedUrl.searchParams.get('offset') ? parseInt(parsedUrl.searchParams.get('offset')!, 10) : 0;
      const orderParam = (parsedUrl.searchParams.get('order') || parsedUrl.searchParams.get('sort'))?.toLowerCase();
      const order = orderParam === 'asc' || orderParam === 'time_asc' ? 'asc' : 'desc';
      const sortBy = parsedUrl.searchParams.get('sortBy') === 'level' ? 'level' : 'timestamp';

      const result = this.ringBuffer.query({
        search,
        isRegex,
        level,
        source,
        traceId,
        from,
        to,
        limit: Math.min(limit, 1000),
        offset,
        order,
        sortBy
      });

      if (parsedUrl.searchParams.get('decrypt') === 'true') {
        result.logs = result.logs.map(l => this.decryptLogEntry(l));
      }

      this.sendJson(res, 200, result);
      return true;
    }

    // 6.05 Real-Time V8 Memory & Event-Loop Metrics
    if (method === 'GET' && subPath === '/api/runtime/metrics') {
      if (!this.checkPermission(res, user.role, 'logs:read')) return true;
      if (!this.runtimeMonitor) {
        this.sendJson(res, 200, { enabled: false, history: [] });
        return true;
      }
      this.sendJson(res, 200, this.runtimeMonitor.getSnapshot());
      return true;
    }

    // 6.1 On-Demand Payload Decryption Endpoint
    if (method === 'POST' && (subPath === '/api/logs/decrypt' || subPath === '/api/logs/decrypt-payload')) {
      if (!this.checkPermission(res, user.role, 'logs:read')) return true;
      const body = await this.readJsonBody(req, res);
      if (!body) return true;

      const payload = body.payload || body;
      const key = body.key || this.secret;
      try {
        const decrypted = FastCrypto.decryptPayload(payload, key);
        this.sendJson(res, 200, { success: true, decrypted });
      } catch (err: any) {
        console.error('[TracerNest-Logger] Payload decryption error:', err?.message || err);
        this.sendJson(res, 400, { success: false, error: 'Decryption failed or invalid payload' });
      }
      return true;
    }

    // 7. Live SSE Log Stream
    if (method === 'GET' && subPath === '/api/logs/stream') {
      if (!this.checkPermission(res, user.role, 'logs:stream')) return true;

      const level = (parsedUrl.searchParams.get('level') as any) || undefined;
      const search = parsedUrl.searchParams.get('search') || undefined;
      const clientId = `client_${Date.now()}_${randomUUID().slice(0, 8)}`;

      const accepted = this.streamManager.addClient(clientId, res, { level, search });
      if (!accepted) {
        this.sendJson(res, 503, {
          error: 'Too many active SSE stream connections',
          maxClients: this.streamManager.getMaxClients()
        });
      }
      return true;
    }

    // 8. Clear Buffer
    if (method === 'DELETE' && subPath === '/api/logs') {
      if (!this.checkPermission(res, user.role, 'logs:clear')) return true;

      const clearedCount = this.ringBuffer.size();
      this.ringBuffer.clear();

      this.auditLogger.log({
        action: 'LOGS_CLEARED',
        userId: user.id,
        username: user.username,
        ip: this.getClientIp(req),
        details: { count: clearedCount }
      });

      this.sendJson(res, 200, { message: 'Buffer cleared successfully', clearedCount });
      return true;
    }

    // 9. Export Logs
    if (method === 'GET' && subPath === '/api/logs/export') {
      if (!this.checkPermission(res, user.role, 'logs:export')) return true;

      const rawFmt = (parsedUrl.searchParams.get('format') || 'json').toLowerCase();
      const format = rawFmt === 'csv' ? 'csv' : rawFmt === 'ndjson' ? 'ndjson' : 'json';
      const search = parsedUrl.searchParams.get('search') || undefined;
      const isRegex = parsedUrl.searchParams.get('isRegex') === 'true';
      const level = (parsedUrl.searchParams.get('level') as any) || undefined;
      const source = (parsedUrl.searchParams.get('source') as any) || undefined;
      const traceId = parsedUrl.searchParams.get('traceId') || undefined;
      const from = parsedUrl.searchParams.get('from') ? parseInt(parsedUrl.searchParams.get('from')!, 10) : undefined;
      const to = parsedUrl.searchParams.get('to') ? parseInt(parsedUrl.searchParams.get('to')!, 10) : undefined;

      const result = this.ringBuffer.query({ search, isRegex, level, source, from, to, limit: 10000 });
      if (parsedUrl.searchParams.get('decrypt') === 'true') {
        result.logs = result.logs.map(l => this.decryptLogEntry(l));
      }
      const filename = `tracernest-export-${Date.now()}.${format}`;

      this.auditLogger.log({
        action: 'LOGS_EXPORTED',
        userId: user.id,
        username: user.username,
        ip: this.getClientIp(req),
        details: { format, count: result.logs.length }
      });

      if (format === 'csv') {
        const escapeCsvCell = (raw: unknown): string => {
          const str = String(raw ?? '');
          const neutralized = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
          return `"${neutralized.replace(/"/g, '""')}"`;
        };
        const header = 'id,timestamp,iso_time,level,source,message,url,status\n';
        const rows = result.logs.map(l => {
          const idCell = escapeCsvCell(l.id);
          const isoCell = escapeCsvCell(new Date(l.timestamp).toISOString());
          const levelCell = escapeCsvCell(l.level);
          const sourceCell = escapeCsvCell(l.source);
          const msgCell = escapeCsvCell(l.message);
          const urlCell = escapeCsvCell(l.metadata?.http?.url || '');
          const status = l.metadata?.http?.statusCode ?? '';
          return `${idCell},${l.timestamp},${isoCell},${levelCell},${sourceCell},${msgCell},${urlCell},${status}`;
        }).join('\n');

        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`
        });
        res.end(header + rows);
        return true;
      }

      if (format === 'ndjson') {
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`
        });
        const ndjsonLines = result.logs.map(l => JSON.stringify(l)).join('\n');
        res.end(ndjsonLines);
        return true;
      }

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`
      });
      res.end(JSON.stringify(result.logs, null, 2));
      return true;
    }

    // 10. Metrics (SEC-03: Gated by logs:read permission check)
    if (method === 'GET' && subPath === '/api/metrics') {
      if (!this.checkPermission(res, user.role, 'logs:read')) return true;
      const stats = this.ringBuffer.getStats();
      stats.stream = this.streamManager.getStats();
      this.sendJson(res, 200, { stats });
      return true;
    }

    // 11. TTL System: Get Config and Rules
    if (method === 'GET' && subPath === '/api/ttl') {
      if (!this.checkPermission(res, user.role, 'logs:read')) return true;
      const rules = this.ttlManager.listRules();
      const defaultTtlSeconds = this.ttlManager.getDefaultTtl();
      const totalPurged = this.ttlManager.getTotalPurged();
      this.sendJson(res, 200, { rules, defaultTtlSeconds, totalPurged });
      return true;
    }

    // 12. TTL System: Create Rule
    if (method === 'POST' && subPath === '/api/ttl/rules') {
      if (!this.checkPermission(res, user.role, 'ttl:manage')) return true;
      const body = await this.readJsonBody(req, res);
      if (body === null) return true;
      const ttlSeconds = parseInt(body?.ttlSeconds, 10);

      if (isNaN(ttlSeconds) || ttlSeconds <= 0) {
        this.sendJson(res, 400, { error: 'Valid positive ttlSeconds is required' });
        return true;
      }

      try {
        const rule = this.ttlManager.addRule({
          name: body.name,
          level: body.level || 'all',
          source: body.source || 'all',
          pattern: body.pattern,
          ttlSeconds
        });

        this.auditLogger.log({
          action: 'TTL_RULE_CREATED',
          userId: user.id,
          username: user.username,
          details: { rule }
        });

        this.sendJson(res, 201, { rule });
      } catch (err: any) {
        this.sendSafeCatchError(res, err, 'TTL rule creation error', 'Failed to create TTL rule');
      }
      return true;
    }

    // 13. TTL System: Delete Rule
    if (method === 'DELETE' && subPath.startsWith('/api/ttl/rules/')) {
      if (!this.checkPermission(res, user.role, 'ttl:manage')) return true;
      const ruleId = subPath.replace('/api/ttl/rules/', '').trim();
      const success = this.ttlManager.deleteRule(ruleId);
      if (success) {
        this.auditLogger.log({
          action: 'TTL_RULE_DELETED',
          userId: user.id,
          username: user.username,
          details: { ruleId }
        });
        this.sendJson(res, 200, { message: 'TTL rule deleted' });
      } else {
        this.sendJson(res, 404, { error: 'TTL rule not found' });
      }
      return true;
    }

    // 14. TTL System: Manual Purge Sweep
    if (method === 'POST' && subPath === '/api/ttl/purge') {
      if (!this.checkPermission(res, user.role, 'ttl:manage')) return true;
      const purged = this.ttlManager.sweep();
      this.auditLogger.log({
        action: 'TTL_MANUAL_PURGE',
        userId: user.id,
        username: user.username,
        details: { purgedCount: purged }
      });
      this.sendJson(res, 200, { purged, remaining: this.ringBuffer.size() });
      return true;
    }

    // 15. Users Management: List
    if (method === 'GET' && subPath === '/api/users') {
      if (!this.checkPermission(res, user.role, 'users:manage')) return true;
      const users = this.userStore.listUsers();
      this.sendJson(res, 200, { users });
      return true;
    }

    // 16. Users Management: Create
    if (method === 'POST' && subPath === '/api/users') {
      if (!this.checkPermission(res, user.role, 'users:manage')) return true;
      const body = await this.readJsonBody(req, res);
      if (body === null) return true;
      try {
        const newUser = this.userStore.createUser(body.username, body.password, body.role);
        this.auditLogger.log({
          action: 'USER_CREATED',
          userId: user.id,
          username: user.username,
          details: { createdUser: newUser.username, role: newUser.role }
        });
        this.sendJson(res, 201, { user: newUser });
      } catch (err: any) {
        this.sendSafeCatchError(res, err, 'User creation error', 'Failed to create user');
      }
      return true;
    }

    // 17. Users Management: Delete
    if (method === 'DELETE' && subPath.startsWith('/api/users/')) {
      if (!this.checkPermission(res, user.role, 'users:manage')) return true;
      const targetId = subPath.replace('/api/users/', '').trim();
      try {
        const success = this.userStore.deleteUser(targetId);
        if (success) {
          this.revokeStreamTicketsForUser(targetId);
          this.auditLogger.log({
            action: 'USER_DELETED',
            userId: user.id,
            username: user.username,
            details: { targetUserId: targetId }
          });
          this.sendJson(res, 200, { message: 'User deleted' });
        } else {
          this.sendJson(res, 404, { error: 'User not found' });
        }
      } catch (err: any) {
        this.sendSafeCatchError(res, err, 'User deletion error', 'Failed to delete user');
      }
      return true;
    }

    // 17.1 Users Management: Deactivate / Activate User Account
    if (method === 'POST' && subPath.startsWith('/api/users/') && (subPath.endsWith('/deactivate') || subPath.endsWith('/activate'))) {
      if (!this.checkPermission(res, user.role, 'users:manage')) return true;
      const activate = subPath.endsWith('/activate');
      const targetId = subPath.replace('/api/users/', '').split('/')[0].trim();
      try {
        const success = this.userStore.setUserActive(targetId, activate, user.id);
        if (success) {
          if (!activate) {
            this.revokeStreamTicketsForUser(targetId);
          }
          this.auditLogger.log({
            action: activate ? 'USER_ACTIVATED' : 'USER_DEACTIVATED',
            userId: user.id,
            username: user.username,
            details: { targetUserId: targetId }
          });
          this.sendJson(res, 200, {
            message: activate ? 'User account activated' : 'User account deactivated',
            isActive: activate
          });
        } else {
          this.sendJson(res, 404, { error: 'User not found' });
        }
      } catch (err: any) {
        this.sendSafeCatchError(res, err, 'User status update error', 'Failed to update user status');
      }
      return true;
    }

    // 17.2 Users Management: Update Role and/or Active Status (SEC-02: Revokes old sessions)
    if ((method === 'PUT' || method === 'PATCH') && subPath.startsWith('/api/users/')) {
      if (!this.checkPermission(res, user.role, 'users:manage')) return true;
      const targetId = subPath.replace('/api/users/', '').split('/')[0].trim();
      const body = await this.readJsonBody(req, res);
      if (body === null) return true;
      const newRole = body?.role;
      const requestedActive = typeof body?.isActive === 'boolean'
        ? body.isActive
        : (typeof body?.active === 'boolean' ? body.active : undefined);

      if (newRole === undefined && requestedActive === undefined) {
        this.sendJson(res, 400, { error: 'Role or active status is required' });
        return true;
      }
      if (newRole !== undefined && (!newRole || !this.rbac.listRoles().includes(String(newRole).toLowerCase()))) {
        this.sendJson(res, 400, { error: 'Invalid or missing role' });
        return true;
      }
      try {
        let updated = false;
        if (newRole !== undefined) {
          updated = this.userStore.updateRole(targetId, newRole) || updated;
          if (updated) {
            this.revokeStreamTicketsForUser(targetId);
            this.auditLogger.log({
              action: 'USER_ROLE_UPDATED',
              userId: user.id,
              username: user.username,
              details: { targetUserId: targetId, newRole }
            });
          }
        }
        if (requestedActive !== undefined) {
          const activeUpdated = this.userStore.setUserActive(targetId, requestedActive, user.id);
          updated = updated || activeUpdated;
          if (activeUpdated) {
            if (!requestedActive) {
              this.revokeStreamTicketsForUser(targetId);
            }
            this.auditLogger.log({
              action: requestedActive ? 'USER_ACTIVATED' : 'USER_DEACTIVATED',
              userId: user.id,
              username: user.username,
              details: { targetUserId: targetId }
            });
          }
        }
        if (updated) {
          this.sendJson(res, 200, {
            message: newRole !== undefined ? 'User role updated' : 'User status updated',
            ...(newRole !== undefined ? { role: newRole } : {}),
            ...(requestedActive !== undefined ? { isActive: requestedActive } : {})
          });
        } else {
          this.sendJson(res, 404, { error: 'User not found' });
        }
      } catch (err: any) {
        this.sendSafeCatchError(res, err, 'User role update error', 'Failed to update user role');
      }
      return true;
    }

    // 18. Alert Integrations: List
    if (method === 'GET' && subPath === '/api/alerts') {
      if (!this.checkPermission(res, user.role, 'alerts:manage')) return true;
      const configs = this.sqlStore.listAlertConfigs();
      this.sendJson(res, 200, { configs });
      return true;
    }

    // 19. Alert Integrations: Save / Update
    if (method === 'POST' && subPath === '/api/alerts') {
      if (!this.checkPermission(res, user.role, 'alerts:manage')) return true;
      const body = await this.readJsonBody(req, res);
      if (body === null) return true;
      const channel = body?.channel as 'email' | 'teams';
      const enabled = Boolean(body?.enabled);
      const levelThreshold = body?.levelThreshold || 'error';
      const settings = body?.settings || {};

      if (!channel || (channel !== 'email' && channel !== 'teams')) {
        this.sendJson(res, 400, { error: 'Invalid alert channel' });
        return true;
      }

      this.sqlStore.saveAlertConfig(channel, enabled, levelThreshold, settings);

      this.auditLogger.log({
        action: 'ALERT_CONFIG_UPDATED',
        userId: user.id,
        username: user.username,
        ip: this.getClientIp(req),
        details: { channel, enabled, levelThreshold }
      });

      this.sendJson(res, 200, { message: `${channel.toUpperCase()} configuration encrypted and saved to SQL!` });
      return true;
    }

    // 20. Alert Integrations: Test
    if (method === 'POST' && subPath === '/api/alerts/test') {
      if (!this.checkPermission(res, user.role, 'alerts:manage')) return true;
      const body = await this.readJsonBody(req, res);
      if (body === null) return true;
      const channel = body?.channel as 'email' | 'teams';

      if (!channel) {
        this.sendJson(res, 400, { error: 'Channel is required' });
        return true;
      }

      const result = await this.alertDispatcher.testAlert(channel);
      this.sendJson(res, 200, result);
      return true;
    }

    // 6.05 Real-Time V8 Memory & Event-Loop Metrics
    if (method === 'GET' && subPath === '/api/runtime/metrics') {
      if (!this.checkPermission(res, user.role, 'logs:read')) return true;
      if (!this.runtimeMonitor) {
        this.sendJson(res, 200, { enabled: false, history: [] });
        return true;
      }
      this.sendJson(res, 200, this.runtimeMonitor.getSnapshot());
      return true;
    }

    // 21. Security Audit Logs
    if (method === 'GET' && subPath === '/api/audit') {
      if (!this.checkPermission(res, user.role, 'audit:read')) return true;
      const result = this.auditLogger.query({ limit: 100 });
      this.sendJson(res, 200, result);
      return true;
    }

    // 6.05 Real-Time V8 Memory & Event-Loop Metrics
    if (method === 'GET' && subPath === '/api/runtime/metrics') {
      if (!this.checkPermission(res, user.role, 'logs:read')) return true;
      if (!this.runtimeMonitor) {
        this.sendJson(res, 200, { enabled: false, history: [] });
        return true;
      }
      this.sendJson(res, 200, this.runtimeMonitor.getSnapshot());
      return true;
    }

    // 22. Excluded Routes: List
    if (method === 'GET' && subPath === '/api/excluded-routes') {
      if (!this.checkPermission(res, user.role, 'logs:read')) return true;
      const rules = this.sqlStore.getExcludedRoutes();
      const staticRules = (this.config.excludeRoutes || this.config.excludePaths || this.config.ignoreRoutes || []);
      this.sendJson(res, 200, { rules, staticCount: staticRules.length });
      return true;
    }

    // 23. Excluded Routes: Create
    if (method === 'POST' && subPath === '/api/excluded-routes') {
      if (!this.checkPermission(res, user.role, 'users:manage')) return true;
      const body = await this.readJsonBody(req, res);
      if (body === null) return true;
      const rawPath = body?.path?.trim();
      if (!rawPath) {
        this.sendJson(res, 400, { error: 'Route path is required (e.g. /api/auth/login or /api/payments/*)' });
        return true;
      }
      const path = rawPath.startsWith('/') || rawPath.startsWith('*') ? rawPath : '/' + rawPath;
      const methodChoice = (body?.method || 'ALL').toUpperCase();
      const description = (body?.description || '').trim();

      const rules = this.sqlStore.getExcludedRoutes();
      const existing = rules.find(r => r.path === path && (r.method || 'ALL') === methodChoice);
      if (existing) {
        this.sendJson(res, 400, { error: 'An exclusion rule for this path and method already exists' });
        return true;
      }

      const newRule: ExcludedRouteRule = {
        id: `excl_${Date.now()}_${randomBytes(3).toString('hex')}`,
        path,
        method: methodChoice,
        description,
        enabled: true,
        createdAt: Date.now()
      };
      rules.unshift(newRule);
      this.sqlStore.saveExcludedRoutes(rules);
      if (this.httpLogger) {
        this.httpLogger.setDynamicExcludedRoutes(rules);
      }

      this.auditLogger.log({
        action: 'EXCLUDED_ROUTE_ADDED',
        userId: user.id,
        username: user.username,
        ip: this.getClientIp(req),
        details: { path, method: methodChoice, description }
      });

      this.sendJson(res, 201, { rule: newRule });
      return true;
    }

    // 24. Excluded Routes: Toggle Enabled
    if ((method === 'PATCH' || method === 'POST') && subPath.startsWith('/api/excluded-routes/') && subPath.endsWith('/toggle')) {
      if (!this.checkPermission(res, user.role, 'users:manage')) return true;
      const ruleId = subPath.replace('/api/excluded-routes/', '').replace('/toggle', '').trim();
      const rules = this.sqlStore.getExcludedRoutes();
      const rule = rules.find(r => r.id === ruleId);
      if (!rule) {
        this.sendJson(res, 404, { error: 'Exclusion rule not found' });
        return true;
      }
      rule.enabled = !rule.enabled;
      this.sqlStore.saveExcludedRoutes(rules);
      if (this.httpLogger) {
        this.httpLogger.setDynamicExcludedRoutes(rules);
      }

      this.auditLogger.log({
        action: 'EXCLUDED_ROUTE_TOGGLED',
        userId: user.id,
        username: user.username,
        details: { ruleId, enabled: rule.enabled }
      });

      this.sendJson(res, 200, { rule });
      return true;
    }

    // 25. Excluded Routes: Delete
    if (method === 'DELETE' && subPath.startsWith('/api/excluded-routes/')) {
      if (!this.checkPermission(res, user.role, 'users:manage')) return true;
      const ruleId = subPath.replace('/api/excluded-routes/', '').trim();
      const rules = this.sqlStore.getExcludedRoutes();
      const filtered = rules.filter(r => r.id !== ruleId);
      if (filtered.length === rules.length) {
        this.sendJson(res, 404, { error: 'Exclusion rule not found' });
        return true;
      }
      this.sqlStore.saveExcludedRoutes(filtered);
      if (this.httpLogger) {
        this.httpLogger.setDynamicExcludedRoutes(filtered);
      }

      this.auditLogger.log({
        action: 'EXCLUDED_ROUTE_DELETED',
        userId: user.id,
        username: user.username,
        ip: this.getClientIp(req),
        details: { ruleId }
      });

      this.sendJson(res, 200, { message: 'Exclusion rule deleted' });
      return true;
    }

    this.sendJson(res, 404, { error: 'Route not found in LogVault' });
    return true;
  }

  private createStreamTicket(userId: string): string {
    const now = Date.now();
    for (const [t, data] of this.streamTickets.entries()) {
      if (now > data.expiresAt) this.streamTickets.delete(t);
    }
    const ticket = randomBytes(24).toString('hex');
    this.streamTickets.set(ticket, {
      userId,
      expiresAt: now + 15000 // 15 seconds TTL
    });
    return ticket;
  }

  private consumeStreamTicket(ticket: string): string | null {
    const data = this.streamTickets.get(ticket);
    if (!data) return null;
    this.streamTickets.delete(ticket); // Single use only
    if (Date.now() > data.expiresAt) {
      return null;
    }
    return data.userId;
  }

  private extractRequestToken(req: IncomingMessage): string | null {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.substring(7).trim();
    }

    if (req.headers.cookie) {
      const match = req.headers.cookie.match(/(?:^|;\s*)tracernest_token=([^;]+)/);
      if (match) {
        return decodeURIComponent(match[1]).trim();
      }
    }

    return null;
  }

  private setSessionCookie(res: ServerResponse, req: IncomingMessage, token: string): void {
    const isHttps = req.headers['x-forwarded-proto'] === 'https' || (req.socket as any)?.encrypted;
    res.setHeader(
      'Set-Cookie',
      `tracernest_token=${encodeURIComponent(token)}; Path=/; Max-Age=${Math.floor(this.sessionDurationSeconds)}; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`
    );
  }

  private clearSessionCookie(res: ServerResponse, req: IncomingMessage): void {
    const isHttps = req.headers['x-forwarded-proto'] === 'https' || (req.socket as any)?.encrypted;
    res.setHeader(
      'Set-Cookie',
      `tracernest_token=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:01 GMT; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`
    );
  }

  private issueSessionToken(
    user: { id: string; username: string; role: string; tokenVersion?: number },
    res: ServerResponse,
    req: IncomingMessage
  ): string {
    const sessionId = randomBytes(16).toString('hex');
    const nowMs = Date.now();
    const tokenVersion = user.tokenVersion || 1;
    const absoluteExpiresAtMs = nowMs + this.sessionDurationSeconds * 1000;

    const token = CryptoSecurity.createToken(
      {
        userId: user.id,
        username: user.username,
        role: user.role,
        tokenVersion,
        sid: sessionId
      },
      this.secret,
      this.sessionDurationSeconds
    );

    this.sqlStore.createSession({
      id: sessionId,
      userId: user.id,
      tokenVersion,
      createdAt: nowMs,
      lastActivityAt: nowMs,
      expiresAt: absoluteExpiresAtMs,
      revoked: false
    });

    this.setSessionCookie(res, req, token);
    return token;
  }

  private revokeStreamTicketsForUser(userId: string): void {
    for (const [ticket, info] of this.streamTickets.entries()) {
      if (info.userId === userId) {
        this.streamTickets.delete(ticket);
      }
    }
  }

  private authenticateRequest(req: IncomingMessage, _url?: { pathname: string; searchParams: URLSearchParams }): UserProfile | null {
    // SEC-01: Query string bearer tokens are strictly rejected to prevent URL leakage in proxy/browser logs.
    const token = this.extractRequestToken(req);
    if (!token) return null;

    const payload = CryptoSecurity.verifyToken<{
      userId: string;
      username: string;
      role: string;
      tokenVersion?: number;
      sid?: string;
    }>(token, this.secret);
    if (!payload || !payload.userId || !payload.sid) return null;

    // SEC-02: Resolve current user from database and reject deleted or deactivated accounts
    const user = this.userStore.getUserById(payload.userId);
    if (!user || user.isActive === false) {
      return null;
    }

    // SEC-02: Check token version revocation (invalidated on password change, deactivation, or role change)
    const currentTokenVersion = user.tokenVersion || 1;
    const tokenVersionClaim = payload.tokenVersion || 1;
    if (currentTokenVersion !== tokenVersionClaim) {
      return null;
    }

    // SEC-02: Server-side session check (explicit logout, idle timeout, and absolute lifetime)
    const session = this.sqlStore.getSessionById(payload.sid);
    if (!session || session.revoked || session.userId !== user.id || session.tokenVersion !== currentTokenVersion) {
      return null;
    }

    const nowMs = Date.now();
    if (nowMs >= session.expiresAt) {
      this.sqlStore.revokeSession(session.id);
      return null;
    }

    const idleLimitMs = this.sessionIdleTimeoutSeconds * 1000;
    if (nowMs - session.lastActivityAt >= idleLimitMs) {
      this.sqlStore.revokeSession(session.id);
      return null;
    }

    // Extend sliding idle timeout window on valid authenticated activity
    this.sqlStore.touchSession(session.id, nowMs);

    // SEC-02: Use live database role rather than stale token payload
    const activeRole = user.role;

    return {
      id: user.id,
      username: user.username,
      role: activeRole,
      permissions: this.rbac.getPermissions(activeRole),
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt,
      mustChangePassword: user.mustChangePassword,
      tokenVersion: user.tokenVersion,
      isActive: user.isActive
    };
  }

  private checkPermission(res: ServerResponse, role: string, permission: Permission): boolean {
    if (!this.rbac.hasPermission(role, permission)) {
      this.sendJson(res, 403, {
        error: `Forbidden: Role '${role}' lacks permission '${permission}'`
      });
      return false;
    }
    return true;
  }

  private setSecurityHeaders(res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (this.config.csp === false) {
      return;
    }

    if (typeof this.config.csp === 'string') {
      res.setHeader('Content-Security-Policy', this.config.csp);
      return;
    }

    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self' 'unsafe-inline'; " +
      "style-src 'self' 'unsafe-inline'; " +
      "font-src 'self' data:; " +
      "img-src 'self' data:; " +
      "connect-src 'self'; " +
      "object-src 'none'; " +
      "base-uri 'self'; " +
      "frame-ancestors 'none'"
    );
  }

  public getHealthInfo(isDetailed: boolean = true): ServerHealthInfo {
    const uptimeSec = Math.round(process.uptime());
    const days = Math.floor(uptimeSec / 86400);
    const hours = Math.floor((uptimeSec % 86400) / 3600);
    const mins = Math.floor((uptimeSec % 3600) / 60);
    const secs = uptimeSec % 60;
    const uptimeFormatted = `${days > 0 ? days + 'd ' : ''}${hours > 0 ? hours + 'h ' : ''}${mins > 0 ? mins + 'm ' : ''}${secs}s`;

    const dbHealth = this.sqlStore.checkHealth();
    const stats = this.ringBuffer.getStats();
    const storageHealth = stats.storage ?? this.ringBuffer.getStorageHealth();
    const streamStats = this.streamManager.getStats();

    const isDegraded = !dbHealth.connected || storageHealth.degraded || stats.errorCount > 500;
    const status = !dbHealth.connected ? 'unhealthy' : (isDegraded ? 'degraded' : 'healthy');

    // Minimal public health check (SEC-05: prevents unauthenticated host fingerprinting)
    if (!isDetailed) {
      return {
        status,
        uptime: uptimeSec,
        uptimeFormatted,
        timestamp: new Date().toISOString()
      };
    }

    const safeStorageHealth = {
      ...storageHealth,
      ...(storageHealth.degraded
        ? { lastError: 'Storage persistence error (see server logs)' }
        : { lastError: undefined })
    };
    const mem = process.memoryUsage();
    return {
      status,
      uptime: uptimeSec,
      uptimeFormatted,
      timestamp: new Date().toISOString(),
      process: {
        pid: process.pid,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch
      },
      memory: {
        heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 100) / 100,
        heapTotalMb: Math.round((mem.heapTotal / 1024 / 1024) * 100) / 100,
        rssMb: Math.round((mem.rss / 1024 / 1024) * 100) / 100,
        heapUsagePercent: Math.round((mem.heapUsed / mem.heapTotal) * 100)
      },
      database: {
        status: dbHealth.connected ? 'connected' : 'error',
        dialect: dbHealth.dialect,
        hasUsers: this.userStore.hasUsers(),
        degraded: storageHealth.degraded,
        errorCount: storageHealth.errorCount,
        ...(storageHealth.degraded ? { lastError: 'Storage persistence error (see server logs)' } : {}),
        ...(storageHealth.lastErrorAt !== undefined ? { lastErrorAt: storageHealth.lastErrorAt } : {})
      },
      storage: safeStorageHealth,
      logs: {
        bufferCount: this.ringBuffer.size(),
        capacity: this.config.bufferSize || 5000,
        bufferUsagePercent: stats.bufferUsagePercent,
        bufferBytes: stats.bufferBytes,
        maxMemoryBytes: stats.maxMemoryBytes,
        bufferByteUsagePercent: stats.bufferByteUsagePercent,
        droppedByMemoryLimit: stats.droppedByMemoryLimit,
        totalPurged: stats.expiredLogsPurged,
        throughputPerSec: stats.logsPerSecond
      },
      stream: streamStats
    };
  }

  private decryptLogEntry(entry: any): any {
    if (!entry.metadata?.http) return entry;
    const http = entry.metadata.http;
    const key = this.secret;
    if (!key) return entry;

    let decryptedReq = http.requestBody;
    if (http.requestBody && (http.requestBody.encrypted || http.requestBody.__encrypted)) {
      try {
        decryptedReq = FastCrypto.decryptPayload(http.requestBody, key);
      } catch { }
    }

    let decryptedRes = http.responseBody;
    if (http.responseBody && (http.responseBody.encrypted || http.responseBody.__encrypted)) {
      try {
        decryptedRes = FastCrypto.decryptPayload(http.responseBody, key);
      } catch { }
    }

    return {
      ...entry,
      metadata: {
        ...entry.metadata,
        http: {
          ...http,
          requestBody: decryptedReq,
          responseBody: decryptedRes,
          decrypted: true
        }
      }
    };
  }

  private getClientIp(req: IncomingMessage): string {
    return extractClientIp(req, this.config.trustProxy);
  }

  private getRealIp(req: IncomingMessage): string {
    return extractRealIp(req);
  }

  private sendSafeCatchError(res: ServerResponse, err: unknown, logLabel: string, fallback: string): void {
    if (err instanceof ClientValidationError) {
      this.sendJson(res, 400, { error: getSafePublicErrorMessage(err, fallback) });
      return;
    }
    const detail = err instanceof Error ? (err.stack || err.message) : String(err);
    console.error(`[TracerNest-Logger] ${logLabel}:`, detail);
    this.sendJson(res, 500, { error: fallback });
  }

  private sendJson(res: ServerResponse, statusCode: number, data: any): void {
    if (res.headersSent || (res as any).writableEnded) return;
    try {
      const payload = JSON.stringify(data);
      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload)
      });
      res.end(payload);
    } catch (err: any) {
      console.error('[TracerNest-Logger] sendJson failure:', err?.message || err);
    }
  }

  /**
   * Safely parse incoming JSON request body with strict size bounding.
   *
   * SEC-09 Remediation:
   * - Validates Content-Length header up front if provided.
   * - Strict byte bound (default: 1 MiB).
   * - Immediately removes stream listeners and nullifies body accumulator upon threshold breach.
   * - Safely drains/resumes stream to prevent socket hang.
   * - Responds with HTTP 413 Payload Too Large and resolves null so caller can terminate cleanly.
   */
  private async readJsonBody(req: IncomingMessage, res?: ServerResponse, maxBytes: number = 1024 * 1024): Promise<any | null> {
    // 0. Pre-check Content-Length header if provided
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader) {
      const contentLength = parseInt(contentLengthHeader, 10);
      if (!isNaN(contentLength) && contentLength > maxBytes) {
        if (typeof req.resume === 'function') {
          req.resume(); // Drain and discard
        }
        if (res && !res.headersSent) {
          this.sendJson(res, 413, { error: 'Payload Too Large: Request body exceeds size limit' });
        }
        return null;
      }
    }

    // 1. If body was already parsed by upstream body parser (express.json(), bodyParser, etc.)
    if ((req as any).body !== undefined) {
      if (typeof (req as any).body === 'object' && (req as any).body !== null) {
        try {
          if (Buffer.byteLength(JSON.stringify((req as any).body)) > maxBytes) {
            if (res && !res.headersSent) {
              this.sendJson(res, 413, { error: 'Payload Too Large: Request body exceeds size limit' });
            }
            return null;
          }
        } catch { }
        return (req as any).body;
      }
      if (typeof (req as any).body === 'string') {
        if (Buffer.byteLength((req as any).body) > maxBytes) {
          if (res && !res.headersSent) {
            this.sendJson(res, 413, { error: 'Payload Too Large: Request body exceeds size limit' });
          }
          return null;
        }
        if ((req as any).body.trim().length > 0) {
          try {
            return JSON.parse((req as any).body);
          } catch {
            return {};
          }
        }
        return {};
      }
    }

    // 2. If stream has already finished or has ended
    if (req.complete || (req as any).readableEnded || !(req as any).readable) {
      return (req as any).body || {};
    }

    // 3. Otherwise read from incoming stream with safety timeout and strict byte bound
    return new Promise((resolve) => {
      let body = '';
      let receivedBytes = 0;
      let limitExceeded = false;
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('error', onError);
        req.removeListener('close', onClose);
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve((req as any).body || {});
      }, 5000);

      const onData = (chunk: Buffer | string) => {
        if (limitExceeded || settled) return;
        const chunkLen = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        receivedBytes += chunkLen;
        if (receivedBytes > maxBytes) {
          limitExceeded = true;
          settled = true;
          cleanup();
          body = ''; // Stop retaining chunks immediately and reclaim memory

          // Safely resume stream so incoming bytes drain and socket does not stall
          if (typeof req.resume === 'function') {
            req.resume();
          }

          if (res && !res.headersSent) {
            this.sendJson(res, 413, { error: 'Payload Too Large: Request body exceeds size limit' });
          }
          resolve(null);
          return;
        }
        body += chunk;
      };

      const onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          resolve(body ? JSON.parse(body) : (req as any).body || {});
        } catch {
          resolve((req as any).body || {});
        } finally {
          body = '';
        }
      };

      const onError = () => {
        if (settled) return;
        settled = true;
        cleanup();
        body = '';
        resolve((req as any).body || {});
      };

      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        body = '';
        resolve((req as any).body || {});
      };

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('close', onClose);
    });
  }

  private resolveLogo(logo?: string): string | undefined {
    if (!logo) return undefined;
    const trimmed = logo.trim();
    if (trimmed.startsWith('<svg')) {
      const cleanSvg = sanitizeSvg(trimmed);
      if (!cleanSvg) return undefined;
      return `data:image/svg+xml;base64,${Buffer.from(cleanSvg).toString('base64')}`;
    }
    if (trimmed.startsWith('data:image/svg+xml;utf8,') && (trimmed.includes('"') || trimmed.includes('<'))) {
      const raw = trimmed.slice('data:image/svg+xml;utf8,'.length);
      const cleanSvg = sanitizeSvg(raw);
      if (!cleanSvg) return undefined;
      return `data:image/svg+xml;base64,${Buffer.from(cleanSvg).toString('base64')}`;
    }
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('data:') || trimmed.startsWith('/')) {
      return trimmed;
    }
    return trimmed;
  }
}
