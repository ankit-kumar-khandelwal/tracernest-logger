import { LogLevel } from '../types';

/**
 * Normalizes log levels from external loggers and ecosystems (Winston, Pino,
 * Python logging, Go slog, Monolog, syslog) into TracerNest's LogLevel union.
 */
export function normalizeLogLevel(raw: unknown, fallback: LogLevel = 'info'): LogLevel {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw >= 50) return 'error';
    if (raw >= 40) return 'warn';
    if (raw <= 20) return 'debug';
    return 'info';
  }
  if (typeof raw === 'string') {
    const clean = raw.replace(/\x1b\[[0-9;]*m/g, '').trim().toLowerCase();
    if (
      clean === 'error' ||
      clean === 'err' ||
      clean === 'fatal' ||
      clean === 'critical' ||
      clean === 'crit' ||
      clean === 'emerg' ||
      clean === 'alert'
    ) {
      return 'error';
    }
    if (clean === 'warn' || clean === 'warning') return 'warn';
    if (clean === 'debug' || clean === 'trace' || clean === 'silly' || clean === 'verbose') return 'debug';
    if (clean === 'info' || clean === 'http' || clean === 'notice') return 'info';
  }
  return fallback;
}
