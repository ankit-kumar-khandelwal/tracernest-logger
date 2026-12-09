import type { LogEntry } from '../types';
import { Sanitizer } from './sanitizer';

export interface LogSanitizeOptions {
  redactSensitive?: boolean;
  customPatterns?: RegExp[];
  sensitiveFieldKeys?: string[];
  maxDepth?: number;
  maxKeys?: number;
  maxArrayItems?: number;
  maxStringLength?: number;
}

export interface SafeStringifyResult {
  json: string;
  ok: boolean;
  fallbackUsed: boolean;
  error?: string;
}

export const DEFAULT_SENSITIVE_FIELD_KEYS: readonly string[] = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'auth',
  'authorization',
  'creditcard',
  'cardnumber',
  'card_number',
  'cvv',
  'cvc',
  'ssn',
  'privatekey',
  'private_key',
  'passcode',
  'pin',
  'access_token',
  'refresh_token',
  'sessionid',
  'session_id',
  'bearer',
  'credential',
  'signature'
];

const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_KEYS = 250;
const DEFAULT_MAX_ARRAY_ITEMS = 250;
const DEFAULT_MAX_STRING_LENGTH = 256 * 1024;

function normalizeSensitiveKeys(extraKeys?: string[]): string[] {
  const merged = new Set<string>(DEFAULT_SENSITIVE_FIELD_KEYS);
  if (Array.isArray(extraKeys)) {
    for (const k of extraKeys) {
      if (typeof k === 'string') {
        const normalized = k.toLowerCase().trim();
        if (normalized) merged.add(normalized);
      }
    }
  }
  return Array.from(merged);
}

function redactTextIfEnabled(
  text: string,
  redact: boolean,
  customPatterns?: RegExp[]
): string {
  return redact ? Sanitizer.redactSensitive(text, customPatterns) : text;
}

function sanitizeValueInternal(
  obj: any,
  seen: WeakSet<object>,
  depth: number,
  opts: {
    redact: boolean;
    customPatterns?: RegExp[];
    sensitiveKeys: string[];
    maxDepth: number;
    maxKeys: number;
    maxArrayItems: number;
    maxStringLength: number;
  }
): any {
  if (obj === null || obj === undefined) return obj;

  const type = typeof obj;
  if (type === 'string') {
    const truncated =
      obj.length > opts.maxStringLength
        ? obj.slice(0, opts.maxStringLength) + '... [TRUNCATED]'
        : obj;
    return redactTextIfEnabled(truncated, opts.redact, opts.customPatterns);
  }
  if (type === 'number') {
    return Number.isFinite(obj) ? obj : String(obj);
  }
  if (type === 'boolean') {
    return obj;
  }
  if (type === 'bigint' || type === 'symbol') {
    return obj.toString();
  }
  if (type === 'function') {
    return undefined;
  }

  if (depth >= opts.maxDepth) {
    return '[Truncated: Max Depth]';
  }

  if (type === 'object') {
    if (seen.has(obj)) {
      return '[Circular]';
    }
    seen.add(obj);
  }

  if (Buffer.isBuffer(obj)) {
    return `[Buffer ${obj.length} bytes]`;
  }
  if (obj instanceof Date) {
    return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
  }
  if (obj instanceof RegExp) {
    return obj.toString();
  }
  if (obj instanceof Error) {
    return {
      name: obj.name,
      message: redactTextIfEnabled(obj.message || '', opts.redact, opts.customPatterns),
      stack: redactTextIfEnabled(obj.stack || '', opts.redact, opts.customPatterns)
    };
  }

  if (obj instanceof Map) {
    const mapResult: Record<string, any> = {};
    let idx = 0;
    for (const [k, v] of obj.entries()) {
      if (idx >= opts.maxKeys) {
        mapResult['_tracernest_truncated'] = `[${obj.size - opts.maxKeys} more Map entries truncated]`;
        break;
      }
      const keyStr = String(k);
      if (keyStr === '__proto__' || keyStr === 'constructor' || keyStr === 'prototype') {
        idx++;
        continue;
      }
      const lower = keyStr.toLowerCase();
      mapResult[keyStr] = opts.redact && opts.sensitiveKeys.some(sk => lower.includes(sk))
        ? '[REDACTED]'
        : sanitizeValueInternal(v, seen, depth + 1, opts);
      idx++;
    }
    return mapResult;
  }

  if (obj instanceof Set) {
    const setResult: any[] = [];
    let idx = 0;
    for (const item of obj.values()) {
      if (idx >= opts.maxArrayItems) {
        setResult.push(`... [${obj.size - opts.maxArrayItems} more items truncated]`);
        break;
      }
      setResult.push(sanitizeValueInternal(item, seen, depth + 1, opts));
      idx++;
    }
    return setResult;
  }

  // Stream, Socket, EventEmitter, Promise detection
  let ctorName: string | undefined;
  try {
    ctorName = obj.constructor?.name;
  } catch {
    ctorName = undefined;
  }
  if (
    typeof obj.pipe === 'function' ||
    typeof obj.then === 'function' ||
    ctorName === 'Socket' ||
    ctorName === 'TLSSocket'
  ) {
    return `[${ctorName || 'Complex Object'}]`;
  }

  // ORM / custom objects with .toJSON()
  if (typeof obj.toJSON === 'function') {
    try {
      const jsonVal = obj.toJSON();
      if (jsonVal !== obj && jsonVal !== null && jsonVal !== undefined) {
        return sanitizeValueInternal(jsonVal, seen, depth, opts);
      }
    } catch {
      // Fall back to safe property enumeration if .toJSON() throws
    }
  }

  if (Array.isArray(obj)) {
    const len = obj.length;
    const sliceLen = Math.min(len, opts.maxArrayItems);
    const result: any[] = [];
    for (let i = 0; i < sliceLen; i++) {
      try {
        result.push(sanitizeValueInternal(obj[i], seen, depth + 1, opts));
      } catch {
        result.push('[Unreadable Item]');
      }
    }
    if (len > opts.maxArrayItems) {
      result.push(`... [${len - opts.maxArrayItems} more items truncated]`);
    }
    return result;
  }

  const result: Record<string, any> = {};
  let keys: string[] = [];
  try {
    keys = Object.keys(obj);
  } catch {
    return '[Unenumerable Object]';
  }

  const keyLen = keys.length;
  const processLen = Math.min(keyLen, opts.maxKeys);
  for (let i = 0; i < processLen; i++) {
    const k = keys[i];
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      continue;
    }
    const lower = k.toLowerCase();
    const isSensitive = opts.redact && opts.sensitiveKeys.some(sk => lower.includes(sk));
    if (isSensitive) {
      result[k] = '[REDACTED]';
    } else {
      try {
        const val = obj[k];
        result[k] = sanitizeValueInternal(val, seen, depth + 1, opts);
      } catch {
        result[k] = '[Unreadable Property]';
      }
    }
  }

  if (keyLen > opts.maxKeys) {
    result['_tracernest_truncated'] = `[${keyLen - opts.maxKeys} more properties truncated]`;
  }

  return result;
}

/**
 * Centralized, fail-safe sanitizer and serializer for all TracerNest log ingestion,
 * persistence, and live SSE streaming paths.
 */
export class LogSanitizer {
  /**
   * Recursively sanitizes and normalizes arbitrary values (circular graphs, BigInt,
   * Errors, ORM objects, throwing getters) while masking sensitive keys/patterns.
   */
  public static sanitizeValue(value: any, options: LogSanitizeOptions = {}): any {
    if (value === null || value === undefined) return value;
    const redact = options.redactSensitive !== false;
    const sensitiveKeys = normalizeSensitiveKeys(options.sensitiveFieldKeys);
    try {
      return sanitizeValueInternal(value, new WeakSet(), 0, {
        redact,
        customPatterns: options.customPatterns,
        sensitiveKeys,
        maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
        maxKeys: options.maxKeys ?? DEFAULT_MAX_KEYS,
        maxArrayItems: options.maxArrayItems ?? DEFAULT_MAX_ARRAY_ITEMS,
        maxStringLength: options.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH
      });
    } catch {
      try {
        if (typeof value === 'string') {
          return redactTextIfEnabled(value, redact, options.customPatterns);
        }
        return '[Unserializable Data]';
      } catch {
        return '[Unserializable Data]';
      }
    }
  }

  /**
   * Centralizes string, metadata, and tag sanitization on a LogEntry before
   * buffering, broadcasting, or persisting. Never throws.
   */
  public static sanitizeLogEntry(
    entry: LogEntry,
    options: LogSanitizeOptions = {}
  ): LogEntry {
    const redact = options.redactSensitive !== false;
    let safeMessage: string;
    try {
      const rawMsg = typeof entry.message === 'string'
        ? entry.message
        : String(entry.message ?? '');
      safeMessage = redactTextIfEnabled(rawMsg, redact, options.customPatterns);
    } catch {
      safeMessage = '[Unserializable Message]';
    }

    let safeRaw: string;
    try {
      const rawText = typeof entry.raw === 'string'
        ? entry.raw
        : entry.raw !== undefined
          ? String(entry.raw)
          : safeMessage;
      safeRaw = redactTextIfEnabled(rawText, redact, options.customPatterns);
    } catch {
      safeRaw = safeMessage;
    }

    let safeMetadata = entry.metadata;
    if (entry.metadata !== undefined && entry.metadata !== null) {
      safeMetadata = LogSanitizer.sanitizeValue(entry.metadata, {
        ...options,
        redactSensitive: redact
      });
    }

    let safeTags = entry.tags;
    if (Array.isArray(entry.tags)) {
      safeTags = entry.tags
        .slice(0, 64)
        .map(tag => redactTextIfEnabled(String(tag ?? ''), redact, options.customPatterns));
    }

    return {
      ...entry,
      message: safeMessage,
      raw: safeRaw,
      ...(safeMetadata !== undefined ? { metadata: safeMetadata } : {}),
      ...(safeTags !== undefined ? { tags: safeTags } : {})
    };
  }

  /**
   * Safely serializes a value to JSON without ever throwing on circular structures,
   * BigInt values, throwing getters, or hostile `.toJSON()` implementations.
   */
  public static safeJsonStringify(
    value: unknown,
    options: LogSanitizeOptions & { fallbackPayload?: Record<string, unknown> } = {}
  ): SafeStringifyResult {
    // Fast path for already-clean plain JSON objects
    try {
      const json = JSON.stringify(value);
      if (typeof json === 'string') {
        return { json, ok: true, fallbackUsed: false };
      }
    } catch (firstErr: any) {
      // Normalized fallback path handles BigInt, circular refs, throwing getters/toJSON
      try {
        const sanitized = LogSanitizer.sanitizeValue(value, {
          redactSensitive: options.redactSensitive ?? true,
          customPatterns: options.customPatterns,
          sensitiveFieldKeys: options.sensitiveFieldKeys
        });
        if (sanitized === '[Unserializable Data]' && options.fallbackPayload) {
          return {
            json: JSON.stringify(options.fallbackPayload),
            ok: false,
            fallbackUsed: true,
            error: firstErr?.message || String(firstErr)
          };
        }
        const seen = new WeakSet<object>();
        const json = JSON.stringify(sanitized, (_key, val) => {
          if (typeof val === 'bigint') return val.toString();
          if (val !== null && typeof val === 'object') {
            if (seen.has(val)) return '[Circular]';
            seen.add(val);
          }
          return val;
        });
        if (typeof json === 'string') {
          return {
            json,
            ok: true,
            fallbackUsed: true,
            error: firstErr?.message || String(firstErr)
          };
        }
      } catch (secondErr: any) {
        const fallbackObj = options.fallbackPayload ?? {
          error: '[Serialization Failed]'
        };
        try {
          return {
            json: JSON.stringify(fallbackObj),
            ok: false,
            fallbackUsed: true,
            error: secondErr?.message || firstErr?.message || 'Serialization error'
          };
        } catch {
          return {
            json: '{"error":"[Serialization Failed]"}',
            ok: false,
            fallbackUsed: true,
            error: 'Serialization error'
          };
        }
      }
    }

    return {
      json: JSON.stringify(options.fallbackPayload ?? null),
      ok: false,
      fallbackUsed: true,
      error: 'Value serialized to undefined'
    };
  }

  /**
   * Estimates the UTF-8 in-memory footprint of a LogEntry in bytes safely.
   */
  public static estimateEntryBytes(entry: LogEntry): number {
    let bytes = 128; // Base object + id + timestamps + level/source overhead
    try {
      if (typeof entry.id === 'string') bytes += Buffer.byteLength(entry.id, 'utf8');
      if (typeof entry.message === 'string') bytes += Buffer.byteLength(entry.message, 'utf8');
      if (typeof entry.raw === 'string' && entry.raw !== entry.message) {
        bytes += Buffer.byteLength(entry.raw, 'utf8');
      }
      if (entry.metadata !== undefined) {
        const metaRes = LogSanitizer.safeJsonStringify(entry.metadata);
        bytes += Buffer.byteLength(metaRes.json, 'utf8');
      }
      if (Array.isArray(entry.tags)) {
        for (const t of entry.tags) {
          if (typeof t === 'string') bytes += Buffer.byteLength(t, 'utf8');
        }
      }
    } catch {
      bytes += 512;
    }
    return bytes;
  }
}
