import type { RuntimeMetricsSample, RuntimeMetricsSnapshot, RuntimeMonitorConfig } from '../types';

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0;
  return Math.round((ns / 1e6) * 100) / 100;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

/**
 * Monitors V8 heap memory and event-loop lag using standard Node.js process APIs
 * without importing `node:v8` or `node:perf_hooks`.
 */
export class RuntimeMonitor {
  private readonly enabled: boolean;
  private readonly samplingIntervalMs: number;
  private readonly historySize: number;
  private readonly lagSpikeThresholdMs: number;
  private readonly heapWarningPercent: number;
  private readonly history: RuntimeMetricsSample[] = [];
  private readonly lagWindowNs: number[] = [];
  private timer: NodeJS.Timeout | null = null;
  private lagProbeTimer: NodeJS.Timeout | null = null;
  private lastProbeTargetNs: bigint = 0n;

  constructor(config?: boolean | RuntimeMonitorConfig) {
    if (config === false) {
      this.enabled = false;
      this.samplingIntervalMs = 2000;
      this.historySize = 60;
      this.lagSpikeThresholdMs = 100;
      this.heapWarningPercent = 85;
      return;
    }

    const opts = typeof config === 'object' ? config : {};
    this.enabled = opts.enabled !== false;
    this.samplingIntervalMs = Math.max(250, opts.samplingIntervalMs ?? 2000);
    this.historySize = Math.max(5, opts.historySize ?? 60);
    this.lagSpikeThresholdMs = opts.lagSpikeThresholdMs ?? 100;
    this.heapWarningPercent = opts.heapWarningPercent ?? 85;

    if (this.enabled) {
      this.scheduleLagProbe();
      this.captureSample();

      this.timer = setInterval(() => {
        this.captureSample();
      }, this.samplingIntervalMs);

      if (this.timer.unref) {
        this.timer.unref();
      }
    }
  }

  private scheduleLagProbe(): void {
    const probeMs = 50;
    this.lastProbeTargetNs = process.hrtime.bigint() + BigInt(probeMs * 1_000_000);
    this.lagProbeTimer = setTimeout(() => {
      const nowNs = process.hrtime.bigint();
      const lagNs = Number(nowNs - this.lastProbeTargetNs);
      if (lagNs > 0) {
        this.lagWindowNs.push(lagNs);
        if (this.lagWindowNs.length > 200) {
          this.lagWindowNs.shift();
        }
      }
      if (this.enabled && this.timer) {
        this.scheduleLagProbe();
      }
    }, probeMs);
    if (this.lagProbeTimer.unref) {
      this.lagProbeTimer.unref();
    }
  }

  public captureSample(): RuntimeMetricsSample {
    const mem = process.memoryUsage();
    const heapLimitBytes = mem.heapTotal || 1;
    const heapUsagePercent = Math.round(((mem.heapUsed / heapLimitBytes) * 100) * 100) / 100;

    let p50 = 0;
    let p95 = 0;
    let p99 = 0;
    let max = 0;
    let mean = 0;

    if (this.lagWindowNs.length > 0) {
      const sorted = [...this.lagWindowNs].sort((a, b) => a - b);
      const sum = sorted.reduce((acc, v) => acc + v, 0);
      p50 = nsToMs(percentile(sorted, 50));
      p95 = nsToMs(percentile(sorted, 95));
      p99 = nsToMs(percentile(sorted, 99));
      max = nsToMs(sorted[sorted.length - 1]);
      mean = nsToMs(sum / sorted.length);
      this.lagWindowNs.length = 0;
    }

    const sample: RuntimeMetricsSample = {
      timestamp: Date.now(),
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      heapLimitBytes,
      rssBytes: mem.rss,
      externalBytes: mem.external,
      heapUsagePercent,
      eventLoopLagMs: { p50, p95, p99, max, mean }
    };

    if (this.enabled) {
      this.history.push(sample);
      if (this.history.length > this.historySize) {
        this.history.shift();
      }
    }

    return sample;
  }

  public getSnapshot(): RuntimeMetricsSnapshot {
    const current = this.history.length > 0
      ? this.history[this.history.length - 1]
      : this.captureSample();

    return {
      enabled: this.enabled,
      samplingIntervalMs: this.samplingIntervalMs,
      current,
      history: [...this.history],
      alerts: {
        highHeapUsage: current.heapUsedBytes > 64 * 1024 * 1024 && current.heapUsagePercent >= this.heapWarningPercent,
        eventLoopSpike: current.eventLoopLagMs.p99 >= this.lagSpikeThresholdMs
      }
    };
  }

  public destroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.lagProbeTimer) {
      clearTimeout(this.lagProbeTimer);
      this.lagProbeTimer = null;
    }
    this.lagWindowNs.length = 0;
  }
}
