import v8 from 'node:v8';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { RuntimeMetricsSample, RuntimeMetricsSnapshot, RuntimeMonitorConfig } from '../types';

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0;
  return Math.round((ns / 1e6) * 100) / 100;
}

export class RuntimeMonitor {
  private readonly enabled: boolean;
  private readonly samplingIntervalMs: number;
  private readonly historySize: number;
  private readonly lagSpikeThresholdMs: number;
  private readonly heapWarningPercent: number;
  private readonly history: RuntimeMetricsSample[] = [];
  private histogram: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private timer: NodeJS.Timeout | null = null;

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
      try {
        this.histogram = monitorEventLoopDelay({ resolution: 20 });
        this.histogram.enable();
      } catch {
        this.histogram = null;
      }

      // Capture initial sample immediately
      this.captureSample();

      this.timer = setInterval(() => {
        this.captureSample();
      }, this.samplingIntervalMs);

      if (this.timer.unref) {
        this.timer.unref();
      }
    }
  }

  public captureSample(): RuntimeMetricsSample {
    const mem = process.memoryUsage();
    const heapStats = v8.getHeapStatistics();
    const heapLimitBytes = heapStats.heap_size_limit || mem.heapTotal || 1;
    const heapUsagePercent = Math.round(((mem.heapUsed / heapLimitBytes) * 100) * 100) / 100;

    let p50 = 0;
    let p95 = 0;
    let p99 = 0;
    let max = 0;
    let mean = 0;

    if (this.histogram) {
      p50 = nsToMs(this.histogram.percentile(50));
      p95 = nsToMs(this.histogram.percentile(95));
      p99 = nsToMs(this.histogram.percentile(99));
      max = nsToMs(this.histogram.max);
      mean = nsToMs(this.histogram.mean);
      this.histogram.reset();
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
        highHeapUsage: current.heapUsagePercent >= this.heapWarningPercent,
        eventLoopSpike: current.eventLoopLagMs.p99 >= this.lagSpikeThresholdMs
      }
    };
  }

  public destroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.histogram) {
      try {
        this.histogram.disable();
      } catch {}
      this.histogram = null;
    }
  }
}
