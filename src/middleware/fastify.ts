import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyPluginOptions, TraceContext, TraceContextConfig } from '../types';
import type { TracerNestLogger } from '../core/logvault';
import { TraceContextManager } from '../core/trace-context';
import { extractClientIp, extractRealIp } from '../security/client-ip';

export interface FastifyRequestLike {
  raw: IncomingMessage;
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  ip?: string;
  [key: string]: unknown;
}

export interface FastifyReplyLike {
  raw: ServerResponse;
  statusCode: number;
  hijack?: () => void;
  [key: string]: unknown;
}

export interface FastifyInstanceLike {
  addHook: (name: string, handler: (...args: any[]) => any) => any;
  all: (path: string, handler: (request: FastifyRequestLike, reply: FastifyReplyLike) => any) => any;
  [key: string]: unknown;
}

export type FastifyPluginCallback = (
  fastify: FastifyInstanceLike,
  opts: FastifyPluginOptions,
  done: (err?: Error) => void
) => void;

const START_TIME_SYM = Symbol('tracernest.startTime');
const TRACE_CTX_SYM = Symbol('tracernest.traceCtx');
const RES_BODY_SYM = Symbol('tracernest.resBody');

/**
 * Create a zero-dependency Fastify plugin that captures HTTP requests/responses,
 * propagates W3C Trace Context, and optionally mounts the TracerNest dashboard
 * on the same Fastify server without opening an extra port.
 *
 * Example:
 *   fastify.register(tracernestFastify(logger));
 */
export function tracernestFastify(
  logger: TracerNestLogger,
  options: FastifyPluginOptions = {}
): FastifyPluginCallback {
  return (fastify, opts, done) => {
    const mergedOpts: FastifyPluginOptions = { ...options, ...(opts || {}) };
    const mountDashboard = mergedOpts.mountDashboard !== false;
    const basePath = logger.basePath;

    const traceCfg: TraceContextConfig | undefined =
      typeof logger.config.traceContext === 'object' ? logger.config.traceContext : undefined;
    const traceEnabled = logger.config.traceContext !== false && traceCfg?.enabled !== false;

    if (mountDashboard) {
      const dashboardHandler = async (request: FastifyRequestLike, reply: FastifyReplyLike) => {
        if (typeof reply.hijack === 'function') {
          reply.hijack();
        }
        const handled = await logger.handleRequest(request.raw, reply.raw);
        if (!handled && !reply.raw.writableEnded) {
          reply.raw.writeHead(404, { 'Content-Type': 'text/plain' });
          reply.raw.end('Not Found');
        }
      };

      fastify.all(basePath, dashboardHandler);
      fastify.all(`${basePath}/*`, dashboardHandler);
    }

    if (logger.config.interceptHttp !== false) {
      fastify.addHook('onRequest', (request: FastifyRequestLike, _reply: FastifyReplyLike, next: (err?: Error) => void) => {
        if (logger.httpHandler.isMatch(request.raw)) {
          return next();
        }
        (request as any)[START_TIME_SYM] = Date.now();
        if (traceEnabled) {
          const ctx = TraceContextManager.extractFromHeaders(request.headers, traceCfg);
          (request as any)[TRACE_CTX_SYM] = ctx;
          return TraceContextManager.runWithContext(ctx, () => next());
        }
        return next();
      });

      fastify.addHook('onSend', (request: FastifyRequestLike, _reply: FastifyReplyLike, payload: unknown, next: (err?: Error, value?: unknown) => void) => {
        if ((request as any)[START_TIME_SYM] !== undefined && payload !== undefined && payload !== null) {
          if (typeof payload === 'string' || Buffer.isBuffer(payload) || typeof payload === 'object') {
            const rawStr = Buffer.isBuffer(payload) ? payload.toString('utf8') : payload;
            (request as any)[RES_BODY_SYM] = rawStr;
          }
        }
        next(undefined, payload);
      });

      fastify.addHook('onResponse', (request: FastifyRequestLike, reply: FastifyReplyLike, next: (err?: Error) => void) => {
        const startTime: number | undefined = (request as any)[START_TIME_SYM];
        if (startTime === undefined) return next();

        const durationMs = Date.now() - startTime;
        const trace: TraceContext | undefined = (request as any)[TRACE_CTX_SYM];
        const clientIp = extractClientIp(request.raw, logger.config.trustProxy) || request.ip || '127.0.0.1';
        const realIp = extractRealIp(request.raw);

        logger.httpLogger.recordHttpEvent({
          method: request.method,
          url: request.url,
          statusCode: reply.statusCode || reply.raw?.statusCode || 200,
          durationMs,
          headers: request.headers,
          requestBody: request.body,
          responseBody: (request as any)[RES_BODY_SYM],
          clientIp,
          realIp,
          trace,
          extraExcludeRoutes: mergedOpts.excludeRoutes
        });
        next();
      });
    }

    done();
  };
}
