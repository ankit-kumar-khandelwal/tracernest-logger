import type { IncomingMessage, ServerResponse } from 'node:http';
import type { NestInterceptorOptions, TraceContext, TraceContextConfig, TracerNestLoggerConfig } from '../types';
import { TracerNestLogger } from '../core/logvault';
import { TraceContextManager } from '../core/trace-context';
import { extractClientIp, extractRealIp } from '../security/client-ip';

export interface NestExecutionContextLike {
  switchToHttp(): {
    getRequest<T = any>(): T;
    getResponse<T = any>(): T;
  };
}

export interface NestCallHandlerLike<T = any> {
  handle(): T;
}

/**
 * Zero-dependency NestJS-compatible global interceptor.
 * Captures HTTP request/response lifecycle metadata, execution duration,
 * and W3C Trace Context without requiring @nestjs/common or rxjs.
 *
 * Example:
 *   app.useGlobalInterceptors(new TracerNestInterceptor(logger));
 */
export class TracerNestInterceptor {
  private readonly logger: TracerNestLogger;
  private readonly options: NestInterceptorOptions;

  constructor(logger: TracerNestLogger, options: NestInterceptorOptions = {}) {
    this.logger = logger;
    this.options = options;
  }

  public intercept(context: NestExecutionContextLike, next: NestCallHandlerLike): any {
    const http = context.switchToHttp();
    const req = http.getRequest<IncomingMessage & { body?: unknown; originalUrl?: string; ip?: string }>();
    const res = http.getResponse<ServerResponse & { statusCode?: number }>();

    if (!req || !res || this.logger.httpHandler.isMatch(req) || this.logger.config.interceptHttp === false) {
      return next.handle();
    }

    const startTime = Date.now();
    const traceCfg: TraceContextConfig | undefined =
      typeof this.logger.config.traceContext === 'object' ? this.logger.config.traceContext : undefined;
    const traceEnabled = this.logger.config.traceContext !== false && traceCfg?.enabled !== false;
    const traceCtx: TraceContext | undefined = traceEnabled
      ? TraceContextManager.extractFromHeaders(req.headers, traceCfg)
      : undefined;

    if (typeof res.on === 'function') {
      res.on('finish', () => {
        const durationMs = Date.now() - startTime;
        const clientIp = extractClientIp(req, this.logger.config.trustProxy) || req.ip || '127.0.0.1';
        const realIp = extractRealIp(req);

        this.logger.httpLogger.recordHttpEvent({
          method: req.method || 'GET',
          url: req.originalUrl || req.url || '/',
          statusCode: res.statusCode || 200,
          durationMs,
          headers: req.headers,
          requestBody: req.body,
          clientIp,
          realIp,
          trace: traceCtx,
          extraExcludeRoutes: this.options.excludeRoutes
        });
      });
    }

    if (traceCtx) {
      return TraceContextManager.runWithContext(traceCtx, () => next.handle());
    }
    return next.handle();
  }
}

/**
 * NestJS-compatible middleware for mounting both the TracerNest dashboard/API
 * and HTTP request logging on the same application port.
 */
export class TracerNestMiddleware {
  private readonly handler: (req: IncomingMessage, res: ServerResponse, next: (err?: any) => void) => void;

  constructor(logger: TracerNestLogger) {
    this.handler = logger.middleware();
  }

  public use(req: IncomingMessage, res: ServerResponse, next: (err?: any) => void): void {
    this.handler(req, res, next);
  }
}

/**
 * Helper to create a NestJS dynamic module configuration for TracerNestLogger.
 */
export class TracerNestModule {
  public static forRoot(config: TracerNestLoggerConfig | TracerNestLogger) {
    const instance = config instanceof TracerNestLogger ? config : new TracerNestLogger(config);
    return {
      module: TracerNestModule,
      providers: [
        { provide: TracerNestLogger, useValue: instance },
        { provide: 'TRACERNEST_LOGGER', useValue: instance }
      ],
      exports: [TracerNestLogger, 'TRACERNEST_LOGGER']
    };
  }
}
