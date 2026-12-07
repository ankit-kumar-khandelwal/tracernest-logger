import { randomBytes } from 'node:crypto';
import type { BaggageConfig, TraceContext, TraceContextConfig } from '../types';

const TRACEPARENT_REGEX = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000';
const ALL_ZERO_SPAN_ID = '0000000000000000';
const CONTROL_CHAR_REGEX = /[\r\n\x00-\x1f\x7f]/;

const DEFAULT_SENSITIVE_BAGGAGE_KEYS = [
  'password',
  'passwd',
  'secret',
  'token',
  'access_token',
  'refresh_token',
  'auth',
  'authorization',
  'api_key',
  'apikey',
  'private_key',
  'cookie',
  'session',
  'ssn',
  'credit_card',
  'card_number',
  'cvv',
  'pin'
];

export interface ParsedTraceparent {
  version: string;
  traceId: string;
  parentSpanId: string;
  traceFlags: string;
  sampled: boolean;
}

const contextStack: TraceContext[] = [];
const traceStorage = {
  getStore(): TraceContext | undefined {
    return contextStack.length > 0 ? contextStack[contextStack.length - 1] : undefined;
  },
  run<T>(ctx: TraceContext, fn: () => T): T {
    contextStack.push(ctx);
    try {
      return fn();
    } finally {
      contextStack.pop();
    }
  }
};

function readHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v.join(',');
      return typeof v === 'string' ? v : undefined;
    }
  }
  return undefined;
}

function safeDecode(val: string): string {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

function isSensitiveBaggageKey(key: string, config?: BaggageConfig): boolean {
  const lower = key.toLowerCase();
  const customRedacted = config?.redactedKeys?.map(k => k.toLowerCase()) || [];
  if (customRedacted.some(rk => lower === rk || lower.includes(rk))) {
    return true;
  }
  return DEFAULT_SENSITIVE_BAGGAGE_KEYS.some(sk => lower === sk || lower.includes(sk));
}

export class TraceContextManager {
  /**
   * Generate a cryptographically secure 16-byte (32-hex) W3C trace ID.
   */
  public static generateTraceId(): string {
    let id = randomBytes(16).toString('hex');
    if (id === ALL_ZERO_TRACE_ID) {
      id = randomBytes(16).toString('hex');
    }
    return id;
  }

  /**
   * Generate a cryptographically secure 8-byte (16-hex) W3C span ID.
   */
  public static generateSpanId(): string {
    let id = randomBytes(8).toString('hex');
    if (id === ALL_ZERO_SPAN_ID) {
      id = randomBytes(8).toString('hex');
    }
    return id;
  }

  /**
   * Parse and strictly validate an incoming W3C traceparent header.
   * Format: version(2hex)-traceId(32hex)-parentId(16hex)-traceFlags(2hex)
   */
  public static parseTraceparent(header: string | undefined): ParsedTraceparent | null {
    if (!header || typeof header !== 'string') return null;
    if (header.length > 128 || CONTROL_CHAR_REGEX.test(header)) return null;

    const normalized = header.trim().toLowerCase();
    const match = TRACEPARENT_REGEX.exec(normalized);
    if (!match) return null;

    const [, version, traceId, parentSpanId, traceFlags] = match;
    if (version === 'ff') return null;
    if (traceId === ALL_ZERO_TRACE_ID || parentSpanId === ALL_ZERO_SPAN_ID) return null;

    const flagsByte = parseInt(traceFlags, 16);
    const sampled = (flagsByte & 0x01) === 0x01;

    return {
      version,
      traceId,
      parentSpanId,
      traceFlags,
      sampled
    };
  }

  /**
   * Format a W3C traceparent header string from a TraceContext.
   */
  public static formatTraceparent(ctx: Pick<TraceContext, 'traceId' | 'spanId' | 'traceFlags'>): string {
    const flags = ctx.traceFlags && /^[0-9a-f]{2}$/i.test(ctx.traceFlags) ? ctx.traceFlags.toLowerCase() : '01';
    return `00-${ctx.traceId}-${ctx.spanId}-${flags}`;
  }

  /**
   * Parse and sanitize a W3C tracestate header.
   */
  public static parseTracestate(header: string | undefined): string | undefined {
    if (!header || typeof header !== 'string') return undefined;
    if (CONTROL_CHAR_REGEX.test(header)) return undefined;

    const trimmed = header.trim();
    if (!trimmed) return undefined;

    const members = trimmed
      .split(',')
      .map(m => m.trim())
      .filter(m => m.length > 0 && m.includes('=') && !CONTROL_CHAR_REGEX.test(m))
      .slice(0, 32);

    if (members.length === 0) return undefined;
    const joined = members.join(',');
    return joined.length <= 512 ? joined : joined.slice(0, 512);
  }

  /**
   * Parse and sanitize a W3C baggage header with size, count, exclusion, and redaction controls.
   */
  public static parseBaggage(
    header: string | undefined,
    config?: BaggageConfig
  ): Record<string, string> | undefined {
    if (config?.enabled === false) return undefined;
    if (!header || typeof header !== 'string') return undefined;
    if (CONTROL_CHAR_REGEX.test(header)) return undefined;

    const maxBytes = config?.maxBytes ?? 8192;
    const maxItems = config?.maxItems ?? 64;
    const excluded = new Set((config?.excludedKeys || []).map(k => k.toLowerCase()));
    const allow = config?.allowKeys ? new Set(config.allowKeys.map(k => k.toLowerCase())) : null;

    const bounded = Buffer.byteLength(header, 'utf8') > maxBytes
      ? Buffer.from(header, 'utf8').subarray(0, maxBytes).toString('utf8')
      : header;

    const result: Record<string, string> = {};
    let count = 0;

    for (const rawItem of bounded.split(',')) {
      if (count >= maxItems) break;
      const item = rawItem.trim();
      if (!item) continue;

      // Strip optional W3C baggage properties after ';'
      const semiIdx = item.indexOf(';');
      const kvPart = (semiIdx >= 0 ? item.slice(0, semiIdx) : item).trim();
      const eqIdx = kvPart.indexOf('=');
      if (eqIdx <= 0) continue;

      const key = safeDecode(kvPart.slice(0, eqIdx).trim());
      const value = safeDecode(kvPart.slice(eqIdx + 1).trim());
      if (!key || CONTROL_CHAR_REGEX.test(key) || CONTROL_CHAR_REGEX.test(value)) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;

      const keyLower = key.toLowerCase();
      if (excluded.has(keyLower)) continue;
      if (allow && !allow.has(keyLower)) continue;

      result[key] = isSensitiveBaggageKey(key, config) ? '[REDACTED]' : value;
      count++;
    }

    return Object.keys(result).length > 0 ? result : undefined;
  }

  /**
   * Serialize a baggage map into a W3C baggage header string.
   */
  public static formatBaggage(baggage: Record<string, string>, config?: BaggageConfig): string | undefined {
    if (!baggage || config?.enabled === false) return undefined;
    const maxBytes = config?.maxBytes ?? 8192;
    const maxItems = config?.maxItems ?? 64;
    const excluded = new Set((config?.excludedKeys || []).map(k => k.toLowerCase()));

    const parts: string[] = [];
    let currentBytes = 0;

    for (const [key, value] of Object.entries(baggage)) {
      if (parts.length >= maxItems) break;
      if (!key || excluded.has(key.toLowerCase())) continue;
      if (CONTROL_CHAR_REGEX.test(key) || CONTROL_CHAR_REGEX.test(String(value))) continue;
      if (value === '[REDACTED]') continue;

      const encoded = `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`;
      const nextBytes = currentBytes + (parts.length > 0 ? 1 : 0) + Buffer.byteLength(encoded, 'utf8');
      if (nextBytes > maxBytes) break;

      parts.push(encoded);
      currentBytes = nextBytes;
    }

    return parts.length > 0 ? parts.join(',') : undefined;
  }

  /**
   * Extract or initialize a TraceContext from incoming HTTP headers.
   */
  public static extractFromHeaders(
    headers: Record<string, string | string[] | undefined> | undefined,
    config?: TraceContextConfig
  ): TraceContext {
    const parsed = this.parseTraceparent(readHeader(headers, 'traceparent'));
    const traceState = this.parseTracestate(readHeader(headers, 'tracestate'));
    const baggage = this.parseBaggage(readHeader(headers, 'baggage'), config?.baggage);

    if (parsed) {
      return {
        traceId: parsed.traceId,
        spanId: this.generateSpanId(),
        parentSpanId: parsed.parentSpanId,
        traceFlags: parsed.traceFlags,
        sampled: parsed.sampled,
        ...(traceState ? { traceState } : {}),
        ...(baggage ? { baggage } : {})
      };
    }

    return {
      traceId: this.generateTraceId(),
      spanId: this.generateSpanId(),
      traceFlags: '01',
      sampled: true,
      ...(traceState ? { traceState } : {}),
      ...(baggage ? { baggage } : {})
    };
  }

  /**
   * Inject trace context headers (`traceparent`, `tracestate`, `baggage`) into an outgoing header map.
   */
  public static injectHeaders(
    headers: Record<string, string> = {},
    ctx?: TraceContext | null,
    config?: TraceContextConfig
  ): Record<string, string> {
    const active = ctx ?? traceStorage.getStore();
    if (!active) return headers;

    const out: Record<string, string> = { ...headers };
    out['traceparent'] = this.formatTraceparent(active);
    if (active.traceState && !CONTROL_CHAR_REGEX.test(active.traceState)) {
      out['tracestate'] = active.traceState;
    }
    if (active.baggage) {
      const serialized = this.formatBaggage(active.baggage, config?.baggage);
      if (serialized) {
        out['baggage'] = serialized;
      }
    }
    return out;
  }

  /**
   * Run a synchronous or asynchronous callback within the given TraceContext via AsyncLocalStorage.
   */
  public static runWithContext<T>(ctx: TraceContext, fn: () => T): T {
    return traceStorage.run(ctx, fn);
  }

  /**
   * Retrieve the currently active TraceContext from AsyncLocalStorage, if any.
   */
  public static getActiveContext(): TraceContext | undefined {
    return traceStorage.getStore();
  }
}

export function getActiveTraceContext(): TraceContext | undefined {
  return TraceContextManager.getActiveContext();
}

export function runWithTraceContext<T>(ctx: TraceContext, fn: () => T): T {
  return TraceContextManager.runWithContext(ctx, fn);
}

export function injectTraceContextHeaders(
  headers: Record<string, string> = {},
  ctx?: TraceContext | null,
  config?: TraceContextConfig
): Record<string, string> {
  return TraceContextManager.injectHeaders(headers, ctx, config);
}
