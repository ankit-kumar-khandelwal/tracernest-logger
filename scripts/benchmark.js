#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { TracerNestLogger } = require('../dist/index');

function parseArgs(argv) {
  const args = {
    count: 50000,
    persist: false,
    payloadBytes: 128,
    level: 'info',
    json: false
  };
  for (let i = 2; i < argv.length; i++) {
    const [k, v] = argv[i].split('=');
    if (k === '--count' && v) args.count = Math.max(100, parseInt(v, 10));
    if (k === '--persist') args.persist = v !== 'false';
    if (k === '--payloadBytes' && v) args.payloadBytes = Math.max(16, parseInt(v, 10));
    if (k === '--level' && v) args.level = v;
    if (k === '--json') args.json = true;
  }
  return args;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function run() {
  const opts = parseArgs(process.argv);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracernest-bench-'));
  const logger = new TracerNestLogger({
    dataDir: tmpDir,
    persistLogs: opts.persist,
    interceptStdout: false,
    interceptStderr: false,
    gracefulShutdown: false,
    runtimeMonitor: false,
    telemetry: false,
    bufferSize: 5000
  });

  const payload = 'x'.repeat(opts.payloadBytes);
  const latenciesUs = new Float64Array(opts.count);
  const startCpu = process.cpuUsage();
  const startMem = process.memoryUsage();
  const t0 = performance.now();

  for (let i = 0; i < opts.count; i++) {
    const s = performance.now();
    logger.log(opts.level, `benchmark log #${i}`, { seq: i, payload });
    latenciesUs[i] = (performance.now() - s) * 1000;
  }

  const elapsedMs = performance.now() - t0;
  const endCpu = process.cpuUsage(startCpu);
  const endMem = process.memoryUsage();

  logger.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  const sorted = Array.from(latenciesUs).sort((a, b) => a - b);
  const logsPerSec = Math.round((opts.count / elapsedMs) * 1000);
  const report = {
    count: opts.count,
    persistLogs: opts.persist,
    payloadBytes: opts.payloadBytes,
    elapsedMs: Math.round(elapsedMs * 100) / 100,
    logsPerSec,
    latencyUs: {
      p50: Math.round(percentile(sorted, 50) * 100) / 100,
      p95: Math.round(percentile(sorted, 95) * 100) / 100,
      p99: Math.round(percentile(sorted, 99) * 100) / 100
    },
    cpuMs: {
      user: Math.round((endCpu.user / 1000) * 100) / 100,
      system: Math.round((endCpu.system / 1000) * 100) / 100
    },
    memoryDeltaMb: {
      rss: Math.round(((endMem.rss - startMem.rss) / (1024 * 1024)) * 100) / 100,
      heapUsed: Math.round(((endMem.heapUsed - startMem.heapUsed) / (1024 * 1024)) * 100) / 100
    }
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`TracerNest Throughput Benchmark`);
    console.log(`  Logs: ${report.count} | Persist: ${report.persistLogs} | Payload: ${report.payloadBytes}B`);
    console.log(`  Throughput: ${report.logsPerSec.toLocaleString()} logs/sec (${report.elapsedMs}ms)`);
    console.log(`  Latency (us): p50=${report.latencyUs.p50}, p95=${report.latencyUs.p95}, p99=${report.latencyUs.p99}`);
    console.log(`  CPU (ms): user=${report.cpuMs.user}, system=${report.cpuMs.system}`);
    console.log(`  Memory Delta (MB): rss=${report.memoryDeltaMb.rss}, heapUsed=${report.memoryDeltaMb.heapUsed}`);
  }
}

run();
