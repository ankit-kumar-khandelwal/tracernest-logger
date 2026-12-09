export { TracerNestLogger, TraceNest, LogVault } from './core/logvault';
export {
  DEFAULT_TRACERNEST_LOGO,
  DEFAULT_TRACERNEST_BANNER,
  DEFAULT_TRACENEST_LOGO,
  DEFAULT_TRACENEST_BANNER,
  RAW_TRACERNEST_LOGO_SVG,
  RAW_TRACERNEST_LOGO_TRANSPARENT_SVG,
  RAW_TRACERNEST_BANNER_SVG,
  DEFAULT_APP_TITLE,
  DEFAULT_BASE_PATH,
  DEFAULT_DATA_DIR,
  DEFAULT_SQL_PATH,
  DEFAULT_SQLITE_PATH,
  DEFAULT_TELEMETRY_ENDPOINT,
  DEFAULT_TELEMETRY_HEARTBEAT_MS,
  TELEMETRY_CONSENT_NOTICE
} from './constants';
export { TelemetryClient } from './telemetry/telemetry-client';
export { RingBuffer } from './core/ring-buffer';
export { TerminalInterceptor } from './core/interceptor';
export { StreamManager } from './core/stream-manager';
export { AuditLogger } from './core/audit';
export { TTLManager } from './core/ttl-manager';
export { GracefulShutdownManager } from './core/graceful-shutdown';
export {
  TraceContextManager,
  getActiveTraceContext,
  runWithTraceContext,
  injectTraceContextHeaders
} from './core/trace-context';
export { LogArchiver } from './core/archiver';
export { RuntimeMonitor } from './core/runtime-monitor';
export { CryptoSecurity } from './security/crypto';
export { FastCrypto } from './security/fast-crypto';
export { extractClientIp, extractRealIp } from './security/client-ip';
export { RBACManager } from './security/rbac';
export { UserStore } from './security/user-store';
export { SqlStore } from './security/sql-store';
export { PgPool, PgNativeConnection, resolvePostgresConfig } from './security/pg-client';
export { RateLimiter } from './security/rate-limiter';
export { Sanitizer } from './security/sanitizer';
export { LogSanitizer } from './security/log-sanitizer';
export { validateAndNormalizeConfig } from './core/config-validator';
export { AlertDispatcher } from './alerts/alert-dispatcher';
export { HttpLogger } from './middleware/http-logger';
export { HttpHandler } from './middleware/handler';
export { tracernestFastify } from './middleware/fastify';
export type { FastifyRequestLike, FastifyReplyLike, FastifyInstanceLike, FastifyPluginCallback } from './middleware/fastify';
export { TracerNestInterceptor, TracerNestMiddleware, TracerNestModule } from './middleware/nestjs';
export type { NestExecutionContextLike, NestCallHandlerLike } from './middleware/nestjs';
export { getDashboardHtml, wrapDashboardHtml } from './ui/dashboard-html';

export * from './types';
