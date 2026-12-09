export interface RateLimitEntry {
  attempts: number;
  resetAt: number;
}

export type RateLimitOverflowPolicy = 'evict-lru' | 'reject-new';

export interface RateLimiterOptions {
  windowMs?: number;
  maxAttempts?: number;
  maxEntries?: number;
  overflowPolicy?: RateLimitOverflowPolicy;
}

export interface RateLimitConsumeResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  retryAfterSec: number;
  overflowed?: boolean;
}

export interface RateLimiterStats {
  activeEntries: number;
  maxEntries: number;
  overflowPolicy: RateLimitOverflowPolicy;
  overflowEvictions: number;
  overflowRejections: number;
}

export class RateLimiter {
  private entries = new Map<string, RateLimitEntry>();
  private readonly windowMs: number;
  private readonly maxAttempts: number;
  private readonly maxEntries: number;
  private readonly overflowPolicy: RateLimitOverflowPolicy;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private overflowEvictions = 0;
  private overflowRejections = 0;

  constructor(options?: RateLimiterOptions) {
    const windowMs = options?.windowMs ?? 15 * 60 * 1000;
    const maxAttempts = options?.maxAttempts ?? 5;
    const maxEntries = options?.maxEntries ?? 10000;
    const overflowPolicy = options?.overflowPolicy ?? 'evict-lru';

    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new Error('[TracerNest-Logger] RateLimiter: windowMs must be a positive finite number');
    }
    if (typeof maxAttempts !== 'number' || !Number.isFinite(maxAttempts) || !Number.isInteger(maxAttempts) || maxAttempts <= 0) {
      throw new Error('[TracerNest-Logger] RateLimiter: maxAttempts must be a positive finite integer');
    }
    if (typeof maxEntries !== 'number' || !Number.isFinite(maxEntries) || !Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new Error('[TracerNest-Logger] RateLimiter: maxEntries must be a positive finite integer');
    }
    if (overflowPolicy !== 'evict-lru' && overflowPolicy !== 'reject-new') {
      throw new Error("[TracerNest-Logger] RateLimiter: overflowPolicy must be 'evict-lru' or 'reject-new'");
    }

    this.windowMs = windowMs;
    this.maxAttempts = maxAttempts;
    this.maxEntries = maxEntries;
    this.overflowPolicy = overflowPolicy;

    const cleanupIntervalMs = Math.min(Math.max(windowMs, 5000), 60000);
    this.cleanupTimer = setInterval(() => {
      this.cleanup();
    }, cleanupIntervalMs);

    if (this.cleanupTimer.unref) {
      this.cleanupTimer.unref();
    }
  }

  private normalizeKey(key: string): string {
    return (key || 'unknown').toLowerCase().trim();
  }

  /**
   * Evicts entries when at maxEntries capacity after expired cleanup.
   * Priority 1: Evict least-recently-used non-blocked entries so synthetic key floods
   * cannot displace actively throttled/blocked keys.
   * Priority 2: If all tracked keys are actively blocked, evict oldest blocked LRU key.
   */
  private evictForCapacity(): void {
    const targetEvictions = Math.max(1, Math.min(this.entries.size, Math.floor(this.maxEntries * 0.1)));
    let evicted = 0;

    // Pass 1: evict non-blocked LRU entries first
    for (const [k, entry] of this.entries.entries()) {
      if (evicted >= targetEvictions && this.entries.size < this.maxEntries) {
        break;
      }
      if (entry.attempts < this.maxAttempts) {
        this.entries.delete(k);
        evicted++;
      }
    }

    // Pass 2: if still at/above capacity (all tracked keys are blocked), evict oldest LRU entries
    if (this.entries.size >= this.maxEntries) {
      for (const k of this.entries.keys()) {
        if (this.entries.size < this.maxEntries) break;
        this.entries.delete(k);
        evicted++;
      }
    }

    this.overflowEvictions += evicted;
  }

  public consume(rawKey: string): RateLimitConsumeResult {
    const key = this.normalizeKey(rawKey);
    const now = Date.now();
    const existing = this.entries.get(key);

    if (existing) {
      // Refresh LRU ordering
      this.entries.delete(key);

      if (existing.resetAt <= now) {
        const fresh: RateLimitEntry = { attempts: 1, resetAt: now + this.windowMs };
        this.entries.set(key, fresh);
        return {
          allowed: true,
          remaining: Math.max(0, this.maxAttempts - 1),
          resetAt: fresh.resetAt,
          retryAfterSec: 0,
          overflowed: false
        };
      }

      existing.attempts++;
      this.entries.set(key, existing);

      if (existing.attempts > this.maxAttempts) {
        return {
          allowed: false,
          remaining: 0,
          resetAt: existing.resetAt,
          retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
          overflowed: false
        };
      }

      return {
        allowed: true,
        remaining: Math.max(0, this.maxAttempts - existing.attempts),
        resetAt: existing.resetAt,
        retryAfterSec: 0,
        overflowed: false
      };
    }

    // New key insertion: bound memory on capacity overflow
    if (this.entries.size >= this.maxEntries) {
      this.cleanup(now);
      if (this.entries.size >= this.maxEntries) {
        if (this.overflowPolicy === 'reject-new') {
          this.overflowRejections++;
          return {
            allowed: false,
            remaining: 0,
            resetAt: now + this.windowMs,
            retryAfterSec: Math.max(1, Math.ceil(this.windowMs / 1000)),
            overflowed: true
          };
        }
        this.evictForCapacity();
      }
    }

    const fresh: RateLimitEntry = { attempts: 1, resetAt: now + this.windowMs };
    this.entries.set(key, fresh);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxAttempts - 1),
      resetAt: fresh.resetAt,
      retryAfterSec: 0,
      overflowed: false
    };
  }

  public reset(rawKey: string): void {
    const key = this.normalizeKey(rawKey);
    this.entries.delete(key);
  }

  public get size(): number {
    return this.entries.size;
  }

  public cleanup(now = Date.now()): number {
    let purged = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.resetAt <= now) {
        this.entries.delete(key);
        purged++;
      }
    }
    return purged;
  }

  public getStats(): RateLimiterStats {
    return {
      activeEntries: this.entries.size,
      maxEntries: this.maxEntries,
      overflowPolicy: this.overflowPolicy,
      overflowEvictions: this.overflowEvictions,
      overflowRejections: this.overflowRejections
    };
  }

  public destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.entries.clear();
  }
}
