import { randomBytes } from 'node:crypto';
import { LogEntry, TTLConfig, TTLRule } from '../types';
import { RingBuffer } from './ring-buffer';
import { SqlStore } from '../security/sql-store';
import { SafeRegex } from '../security/safe-regex';
import { ClientValidationError } from '../security/validation-error';

export class TTLManager {
  private rules: Map<string, TTLRule> = new Map();
  private defaultTtlSeconds?: number;
  private sweepTimer: NodeJS.Timeout | null = null;
  private ringBuffer?: RingBuffer;
  private sqlStore?: SqlStore;
  private maxPersistedLogs?: number;
  private totalPurgedCount: number = 0;
  private skipSqlPurge: boolean;

  constructor(options?: {
    config?: TTLConfig;
    ringBuffer?: RingBuffer;
    sqlStore?: SqlStore;
    maxPersistedLogs?: number;
    skipSqlPurge?: boolean;
  }) {
    this.ringBuffer = options?.ringBuffer;
    this.sqlStore = options?.sqlStore;
    this.maxPersistedLogs = options?.maxPersistedLogs;
    this.skipSqlPurge = options?.skipSqlPurge === true;
    this.defaultTtlSeconds = options?.config?.defaultTtlSeconds;

    // Load initial rules from config
    if (options?.config?.rules && options.config.rules.length > 0) {
      for (const r of options.config.rules) {
        this.addRule(r);
      }
    }

    // Default built-in TTL presets when neither custom rules nor defaultTtlSeconds are configured:
    // debug logs expire after 1 hour (3600s) and HTTP info logs expire after 24 hours (86400s).
    // Warn and error logs remain retained unless custom rules, defaultTtlSeconds, or maxPersistedLogs apply.
    if (this.rules.size === 0 && !this.defaultTtlSeconds) {
      this.addRule({
        name: 'Auto-purge Debug Logs',
        level: 'debug',
        source: 'all',
        ttlSeconds: 3600 // 1 hour
      });
      this.addRule({
        name: 'Auto-purge HTTP Info Logs',
        level: 'info',
        source: 'http',
        ttlSeconds: 86400 // 24 hours
      });
    }

    // Start automated background sweep
    const intervalMs = options?.config?.sweepIntervalMs ?? 30000;
    this.sweepTimer = setInterval(() => {
      this.sweep();
    }, intervalMs);

    if (this.sweepTimer.unref) {
      this.sweepTimer.unref();
    }
  }

  public setRingBuffer(ringBuffer: RingBuffer): void {
    this.ringBuffer = ringBuffer;
  }

  /**
   * Applies the first matching TTL rule to a new log entry and sets expiresAt
   */
  public applyTTL(entry: LogEntry): void {
    const rulesList = Array.from(this.rules.values());

    for (const rule of rulesList) {
      if (this.matchesRule(rule, entry)) {
        entry.expiresAt = entry.timestamp + (rule.ttlSeconds * 1000);
        return;
      }
    }

    // Fallback to default TTL if set
    if (this.defaultTtlSeconds && this.defaultTtlSeconds > 0) {
      entry.expiresAt = entry.timestamp + (this.defaultTtlSeconds * 1000);
    }
  }

  private matchesRule(rule: TTLRule, entry: LogEntry): boolean {
    // 1. Level check
    if (rule.level && rule.level !== 'all' && rule.level !== entry.level) {
      return false;
    }

    // 2. Source check
    if (rule.source && rule.source !== 'all' && rule.source !== entry.source) {
      return false;
    }

    // 3. Pattern check (URL or message) (SEC-04: Uses SafeRegex pre-compiled pattern)
    if (rule.pattern && rule.pattern.trim().length > 0) {
      const p = rule.pattern.trim();
      let matched = false;

      if (rule.compiledRegex) {
        matched = SafeRegex.test(rule.compiledRegex, entry.message);
        if (!matched && entry.metadata?.http?.url) {
          matched = SafeRegex.test(rule.compiledRegex, entry.metadata.http.url);
        }
      } else {
        matched = entry.message.toLowerCase().includes(p.toLowerCase());
        if (!matched && entry.metadata?.http?.url) {
          matched = entry.metadata.http.url.toLowerCase().includes(p.toLowerCase());
        }
      }

      if (!matched) return false;
    }

    return true;
  }

  public addRule(rule: Omit<TTLRule, 'id'> & { id?: string }): TTLRule {
    const id = rule.id || `ttl_${Date.now()}_${randomBytes(3).toString('hex')}`;
    let compiledRegex: { test(input: string): boolean } | undefined = undefined;

    if (rule.pattern && rule.pattern.trim().length > 0) {
      const trimmedPattern = rule.pattern.trim();
      if (!SafeRegex.isSafe(trimmedPattern)) {
        throw new ClientValidationError('UNSAFE_TTL_PATTERN');
      }
      compiledRegex = SafeRegex.safeCompile(trimmedPattern, 'i') || undefined;
    }

    const fullRule: TTLRule = {
      id,
      name: rule.name || `TTL Rule (${rule.level || 'all'} - ${rule.ttlSeconds}s)`,
      level: rule.level || 'all',
      source: rule.source || 'all',
      pattern: rule.pattern,
      compiledRegex,
      ttlSeconds: rule.ttlSeconds,
      createdAt: Date.now()
    };

    this.rules.set(id, fullRule);
    if (this.sqlStore) {
      try {
        this.sqlStore.applyRuleToExistingLogs(fullRule);
      } catch {}
    }
    return fullRule;
  }

  public deleteRule(id: string): boolean {
    return this.rules.delete(id);
  }

  public listRules(): TTLRule[] {
    return Array.from(this.rules.values());
  }

  public getDefaultTtl(): number | undefined {
    return this.defaultTtlSeconds;
  }

  public setDefaultTtl(seconds?: number): void {
    this.defaultTtlSeconds = seconds;
  }

  public getMaxPersistedLogs(): number | undefined {
    return this.maxPersistedLogs;
  }

  public setMaxPersistedLogs(limit?: number): void {
    this.maxPersistedLogs = limit;
    if (this.sqlStore) {
      this.sqlStore.setMaxPersistedLogs(limit);
    }
  }

  /**
   * Executes a purge sweep of expired TTL logs and enforces maxPersistedLogs caps
   */
  public sweep(): number {
    let purged = 0;
    const now = Date.now();

    if (this.sqlStore && !this.skipSqlPurge) {
      purged += this.sqlStore.purgeExpiredLogs(now);
      if (this.maxPersistedLogs && this.maxPersistedLogs > 0) {
        purged += this.sqlStore.enforceMaxPersistedLogs(this.maxPersistedLogs);
      }
    }

    if (this.ringBuffer) {
      this.ringBuffer.purgeExpired(now);
    }

    this.totalPurgedCount += purged;
    return purged;
  }

  public getTotalPurged(): number {
    return this.totalPurgedCount;
  }

  public destroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
}

