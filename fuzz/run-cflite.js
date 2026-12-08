#!/usr/bin/env node
'use strict';

/**
 * Dependency-free Node.js ClusterFuzzLite Engine.
 *
 * Built exclusively on Node.js standard library modules (`node:crypto`, `node:fs`,
 * `node:path`, `node:worker_threads`, `node:inspector`) with zero external packages:
 * - Exception Detection: catches sync throws, rejected Promises, uncaughtException,
 *   unhandledRejection, and non-zero Worker crashes.
 * - Crash Input Preservation: writes raw failing input bytes + diagnostic metadata.
 * - Coverage-Guided Mutations: uses V8 `node:inspector` Profiler.takePreciseCoverage
 *   to detect new basic-block/edge hit buckets and promote inputs to the active corpus.
 * - Input Minimization: delta-debugging (`ddmin`) shrinks failing/hanging inputs.
 * - Timeout Enforcement: SharedArrayBuffer atomic watchdog terminates stalled inputs.
 * - Crash Replay: `--replay` / artifact-file replay verifies reproducers or fixes.
 */

const { createHash, randomBytes } = require('node:crypto');
const { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { basename, join, resolve } = require('node:path');
const { Worker } = require('node:worker_threads');

const WORKER_SCRIPT = join(__dirname, '_cflite-worker.js');
const MAX_SHARED_BYTES = 65536;

const DICTIONARY_TOKENS = [
  Buffer.from('__proto__'),
  Buffer.from('constructor'),
  Buffer.from('prototype'),
  Buffer.from('<script>alert(1)</script>'),
  Buffer.from('<foreignObject><body onload=alert(1)></foreignObject>'),
  Buffer.from('xlink:href="&#106;avascript:alert(1)"'),
  Buffer.from('((((a{1,32}){1,32}){1,32}){1,32})'),
  Buffer.from('00-00000000000000000000000000000000-0000000000000000-ff'),
  Buffer.from('Bearer eyJhbGciOiJIUzI1NiJ9.a.b'),
  Buffer.from('\r\n\x00\x1b[31m'),
  Buffer.from('?token=secret&apiKey=sk-12345678901234567890')
];

function nextRng(state) {
  let x = state[0] | 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  state[0] = x >>> 0;
  return state[0];
}

function mutateBuffer(base, rngState, maxLen) {
  const src = base.length > 0 ? base : randomBytes(16);
  const op = nextRng(rngState) % 7;
  const buf = Buffer.from(src.subarray(0, maxLen));

  if (op === 0 && buf.length > 0) {
    const idx = nextRng(rngState) % buf.length;
    buf[idx] ^= (nextRng(rngState) & 0xff) || 1;
    return buf;
  }
  if (op === 1 && buf.length < maxLen) {
    const tok = DICTIONARY_TOKENS[nextRng(rngState) % DICTIONARY_TOKENS.length];
    const pos = buf.length > 0 ? nextRng(rngState) % (buf.length + 1) : 0;
    return Buffer.concat([buf.subarray(0, pos), tok, buf.subarray(pos)]).subarray(0, maxLen);
  }
  if (op === 2 && buf.length > 2) {
    const start = nextRng(rngState) % buf.length;
    const delLen = Math.min(buf.length - start, 1 + (nextRng(rngState) % 8));
    return Buffer.concat([buf.subarray(0, start), buf.subarray(start + delLen)]);
  }
  if (op === 3) {
    const tok = DICTIONARY_TOKENS[nextRng(rngState) % DICTIONARY_TOKENS.length];
    const extraLen = nextRng(rngState) % 64;
    return Buffer.concat([tok, buf.subarray(0, extraLen), randomBytes(extraLen % 16)]).subarray(0, maxLen);
  }
  if (op === 4 && buf.length > 0) {
    const repeatCount = 2 + (nextRng(rngState) % 6);
    const chunk = buf.subarray(0, Math.min(buf.length, 64));
    return Buffer.concat(Array(repeatCount).fill(chunk)).subarray(0, maxLen);
  }
  if (op === 5 && buf.length > 4) {
    // Havoc: splice two slices of buf
    const cutA = nextRng(rngState) % buf.length;
    const cutB = nextRng(rngState) % buf.length;
    const lo = Math.min(cutA, cutB);
    const hi = Math.max(cutA, cutB);
    return Buffer.concat([buf.subarray(hi), buf.subarray(lo, hi), buf.subarray(0, lo)]).subarray(0, maxLen);
  }
  return randomBytes(1 + (nextRng(rngState) % Math.min(maxLen, 512)));
}

function loadCorpus(corpusDir) {
  const seeds = [
    Buffer.alloc(0),
    Buffer.from([0x00]),
    Buffer.from([0xff, 0xfe, 0x0a, 0x0d])
  ];
  if (!corpusDir || !existsSync(corpusDir)) return seeds;

  for (const name of readdirSync(corpusDir).sort()) {
    const p = join(corpusDir, name);
    try {
      if (!statSync(p).isFile()) continue;
      const raw = readFileSync(p);
      seeds.push(raw);
      for (const line of raw.toString('utf8').split(/\r?\n/)) {
        if (line) seeds.push(Buffer.from(line, 'utf8'));
      }
    } catch {
      // Ignore unreadable entries
    }
  }
  return seeds;
}

function parseIntFlag(raw, fallback) {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseArgs(argv) {
  const opts = {
    targets: [],
    replayPaths: [],
    maxTotalTimeSec: 15,
    maxRuns: 0,
    maxLen: 4096,
    timeoutMs: 2000,
    minimizeMaxMs: 3000,
    artifactPrefix: join(__dirname, 'artifacts', 'crash-'),
    sarifOut: '',
    coverage: true
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--max-seconds=')) {
      opts.maxTotalTimeSec = Math.max(1, parseIntFlag(arg.split('=')[1], 15));
    } else if (arg.startsWith('--max-runs=')) {
      opts.maxRuns = Math.max(0, parseIntFlag(arg.split('=')[1], 0));
    } else if (arg.startsWith('--max-len=')) {
      opts.maxLen = Math.min(MAX_SHARED_BYTES, Math.max(64, parseIntFlag(arg.split('=')[1], 4096)));
    } else if (arg.startsWith('--timeout-ms=')) {
      opts.timeoutMs = Math.max(50, parseIntFlag(arg.split('=')[1], 2000));
    } else if (arg.startsWith('--minimize-ms=')) {
      opts.minimizeMaxMs = Math.max(0, parseIntFlag(arg.split('=')[1], 3000));
    } else if (arg.startsWith('--artifact-prefix=')) {
      opts.artifactPrefix = arg.slice('--artifact-prefix='.length);
    } else if (arg.startsWith('--sarif-out=')) {
      opts.sarifOut = arg.slice('--sarif-out='.length);
    } else if (arg === '--no-coverage') {
      opts.coverage = false;
    } else if (arg === '--replay' && argv[i + 1]) {
      opts.replayPaths.push(argv[++i]);
    } else if (arg.startsWith('--replay=')) {
      opts.replayPaths.push(arg.slice('--replay='.length));
    } else if (!arg.startsWith('-')) {
      const resolved = resolve(arg);
      if (arg.endsWith('.js') || (existsSync(resolved) && statSync(resolved).isFile() && arg.includes('fuzz_'))) {
        opts.targets.push(resolved);
      } else {
        opts.replayPaths.push(resolved);
      }
    }
  }

  if (opts.targets.length === 0) {
    for (const file of readdirSync(__dirname).sort()) {
      if (file.startsWith('fuzz_') && file.endsWith('.js')) {
        opts.targets.push(join(__dirname, file));
      }
    }
  }
  return opts;
}

class FuzzWorkerSession {
  constructor(targetPath, timeoutMs, enableCoverage) {
    this.targetPath = targetPath;
    this.timeoutMs = timeoutMs;
    this.enableCoverage = enableCoverage;
    this.sharedBuffer = new SharedArrayBuffer(16 + MAX_SHARED_BYTES);
    this.header = new Int32Array(this.sharedBuffer, 0, 4);
    this.payload = new Uint8Array(this.sharedBuffer, 16, MAX_SHARED_BYTES);
    this.worker = null;
    this.watchdog = null;
    this.pendingResolve = null;
    this.terminatedByTimeout = false;
  }

  async start() {
    if (this.worker) return;
    await new Promise((resolveStart, rejectStart) => {
      const w = new Worker(WORKER_SCRIPT, {
        workerData: {
          targetPath: this.targetPath,
          sharedBuffer: this.sharedBuffer,
          maxInputBytes: MAX_SHARED_BYTES,
          enableCoverage: this.enableCoverage
        }
      });
      this.worker = w;
      let booted = false;

      const onInitialMessage = (msg) => {
        if (!msg) return;
        if (msg.type === 'ready') {
          booted = true;
          w.off('message', onInitialMessage);
          this.attachHandlers(w);
          resolveStart();
        } else if (msg.type === 'boot_error') {
          w.off('message', onInitialMessage);
          rejectStart(new Error(msg.message || 'Worker boot failed'));
        }
      };

      w.on('message', onInitialMessage);
      w.once('error', (err) => {
        if (!booted) rejectStart(err);
      });
    });
  }

  readActiveInputSnapshot() {
    const len = Math.max(0, Math.min(MAX_SHARED_BYTES, Atomics.load(this.header, 3)));
    return Buffer.from(this.payload.subarray(0, len));
  }

  attachHandlers(w) {
    const intervalMs = Math.max(15, Math.min(50, Math.floor(this.timeoutMs / 4)));
    this.watchdog = setInterval(() => {
      if (!this.pendingResolve || !this.worker) return;
      if (Atomics.load(this.header, 0) !== 1) return;

      const hi = Atomics.load(this.header, 1) >>> 0;
      const lo = Atomics.load(this.header, 2) >>> 0;
      const startMs = hi * 0x100000000 + lo;
      const elapsed = Date.now() - startMs;

      if (elapsed > this.timeoutMs) {
        this.terminatedByTimeout = true;
        const stalledInput = this.readActiveInputSnapshot();
        const done = this.pendingResolve;
        this.pendingResolve = null;
        this.forceClose().finally(() => {
          done({
            type: 'timeout',
            input: stalledInput,
            failure: {
              kind: 'timeout',
              message: `Input execution exceeded timeout (${elapsed}ms > ${this.timeoutMs}ms)`,
              stack: `TimeoutError: Input execution exceeded ${this.timeoutMs}ms (${elapsed}ms elapsed)`
            },
            totalCoveredEdges: 0
          });
        });
      }
    }, intervalMs);
    if (this.watchdog.unref) this.watchdog.unref();

    w.on('message', (msg) => {
      if (!this.pendingResolve) return;
      const done = this.pendingResolve;
      this.pendingResolve = null;
      done(msg);
    });

    w.on('exit', (code) => {
      if (this.terminatedByTimeout) return;
      if (this.pendingResolve && code !== 0) {
        const crashedInput = this.readActiveInputSnapshot();
        const done = this.pendingResolve;
        this.pendingResolve = null;
        this.clearWatchdog();
        this.worker = null;
        done({
          type: 'crash',
          input: crashedInput,
          failure: {
            kind: 'worker_exit',
            message: `Fuzz worker exited abnormally with code ${code}`,
            stack: `WorkerExitError: Process exited with code ${code}`
          },
          totalCoveredEdges: 0
        });
      }
    });
  }

  clearWatchdog() {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  async forceClose() {
    this.clearWatchdog();
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      try {
        await w.terminate();
      } catch {
        // Ignore already-exited worker
      }
    }
  }

  async stop() {
    this.clearWatchdog();
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      try {
        w.postMessage({ type: 'shutdown' });
        await w.terminate();
      } catch {
        // Ignore shutdown errors
      }
    }
  }

  async runBatch(inputs) {
    if (!this.worker) {
      this.terminatedByTimeout = false;
      await this.start();
    }
    return new Promise((resolve) => {
      this.pendingResolve = resolve;
      this.worker.postMessage({ type: 'batch', inputs });
    });
  }

  async runOne(buf) {
    if (!this.worker) {
      this.terminatedByTimeout = false;
      await this.start();
    }
    return new Promise((resolve) => {
      this.pendingResolve = resolve;
      this.worker.postMessage({ type: 'run_one', input: buf });
    });
  }
}

/**
 * Delta-debugging (`ddmin`) input minimizer to shrink failing or timing-out inputs
 * to minimal reproducible byte sequences while preserving failure behavior.
 */
async function minimizeInput(targetPath, initialBuf, timeoutMs, minimizeMaxMs) {
  if (!initialBuf || initialBuf.length <= 1 || minimizeMaxMs <= 0) {
    return Buffer.from(initialBuf || []);
  }

  const startMs = Date.now();
  const trialTimeoutMs = Math.max(50, Math.min(timeoutMs, 1000));
  const runner = new FuzzWorkerSession(targetPath, trialTimeoutMs, false);
  let best = Buffer.from(initialBuf);
  let trials = 0;
  const maxTrials = 120;

  async function stillFails(candidate) {
    if (Date.now() - startMs > minimizeMaxMs || trials >= maxTrials) {
      return null; // Budget exceeded
    }
    trials++;
    const res = await runner.runOne(candidate);
    return Boolean(res && (res.type === 'timeout' || res.type === 'crash' || res.failure));
  }

  try {
    await runner.start();

    // Quick empty check
    if (await stillFails(Buffer.alloc(0))) {
      return Buffer.alloc(0);
    }

    let n = 2;
    while (best.length >= 2 && (Date.now() - startMs) <= minimizeMaxMs && trials < maxTrials) {
      const chunkSize = Math.max(1, Math.floor(best.length / n));
      let reduced = false;

      // Complement subsets: remove 1 chunk at a time
      for (let i = 0; i < best.length; i += chunkSize) {
        const candidate = Buffer.concat([best.subarray(0, i), best.subarray(i + chunkSize)]);
        const failed = await stillFails(candidate);
        if (failed === null) break;
        if (failed && candidate.length < best.length) {
          best = candidate;
          n = Math.max(2, n - 1);
          reduced = true;
          break;
        }
      }

      if (!reduced) {
        if (n >= best.length) break;
        n = Math.min(best.length, n * 2);
      }
    }
  } finally {
    await runner.stop();
  }

  return best;
}

function saveCrashArtifacts(opts, targetName, rawBuf, minBuf, failure) {
  const hash = createHash('sha256').update(minBuf).digest('hex').slice(0, 12);
  const basePrefix = failure.kind === 'timeout'
    ? opts.artifactPrefix.replace(/crash-$/i, 'timeout-')
    : opts.artifactPrefix;
  const artifactDir = resolve(basePrefix, '..');
  if (!existsSync(artifactDir)) mkdirSync(artifactDir, { recursive: true });

  const binPath = `${basePrefix}${targetName}-${hash}`;
  const metaPath = `${binPath}.txt`;

  // Preserve exact raw minimal bytes for deterministic `crash replay`
  writeFileSync(binPath, minBuf);
  writeFileSync(
    metaPath,
    [
      `target=${targetName}`,
      `kind=${failure.kind}`,
      `originalBytes=${rawBuf.length}`,
      `minimizedBytes=${minBuf.length}`,
      `sha256=${createHash('sha256').update(minBuf).digest('hex')}`,
      `replayCommand=node fuzz/run-cflite.js fuzz/${targetName}.js --replay ${binPath}`,
      `message=${failure.message}`,
      '',
      failure.stack || ''
    ].join('\n'),
    'utf8'
  );

  return { binPath, metaPath };
}

function writeSarif(sarifPath, findings) {
  const dir = resolve(sarifPath, '..');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'TracerNest-ClusterFuzzLite-Node',
            version: '2.0.0',
            rules: [
              {
                id: 'CFL-FUZZ-EXCEPTION',
                shortDescription: { text: 'ClusterFuzzLite fuzzing exception or crash' }
              },
              {
                id: 'CFL-FUZZ-TIMEOUT',
                shortDescription: { text: 'ClusterFuzzLite per-input execution timeout / hang' }
              }
            ]
          }
        },
        results: findings.map((f) => ({
          ruleId: f.kind === 'timeout' ? 'CFL-FUZZ-TIMEOUT' : 'CFL-FUZZ-EXCEPTION',
          level: 'error',
          message: {
            text: `${f.target} (${f.kind}, ${f.minimizedBytes}B): ${f.message} [repro: ${f.artifactPath}]`
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.targetUri }
              }
            }
          ]
        }))
      }
    ]
  };
  writeFileSync(sarifPath, JSON.stringify(sarif, null, 2), 'utf8');
}

function collectReplayFiles(paths) {
  const files = [];
  for (const p of paths) {
    const abs = resolve(p);
    if (!existsSync(abs)) {
      throw new Error(`Replay path does not exist: ${p}`);
    }
    const st = statSync(abs);
    if (st.isFile()) {
      files.push(abs);
    } else if (st.isDirectory()) {
      for (const entry of readdirSync(abs).sort()) {
        if (entry.endsWith('.txt') || entry.endsWith('.json') || entry.endsWith('.sarif')) continue;
        const ep = join(abs, entry);
        if (statSync(ep).isFile()) files.push(ep);
      }
    }
  }
  return files;
}

async function runReplayMode(opts) {
  const replayFiles = collectReplayFiles(opts.replayPaths);
  if (replayFiles.length === 0) {
    console.log('[ClusterFuzzLite] No replay artifacts found.');
    return 0;
  }

  const findings = [];
  for (const targetPath of opts.targets) {
    const targetName = basename(targetPath, '.js');
    const runner = new FuzzWorkerSession(targetPath, opts.timeoutMs, false);
    await runner.start();

    try {
      for (const file of replayFiles) {
        const raw = readFileSync(file);
        const res = await runner.runOne(raw);
        if (res && (res.type === 'timeout' || res.type === 'crash' || res.failure)) {
          const failure = res.failure || { kind: res.type, message: 'Crash reproduced', stack: '' };
          console.error(`[ClusterFuzzLite] REPRODUCED ${targetName} on ${basename(file)} (${raw.length}B): ${failure.message}`);
          findings.push({
            target: targetName,
            targetUri: `fuzz/${targetName}.js`,
            kind: failure.kind,
            message: failure.message,
            minimizedBytes: raw.length,
            artifactPath: file
          });
        } else {
          console.log(`[ClusterFuzzLite] REPLAY PASS ${targetName} on ${basename(file)} (${raw.length}B)`);
        }
      }
    } finally {
      await runner.stop();
    }
  }

  if (opts.sarifOut) {
    writeSarif(opts.sarifOut, findings);
  }
  return findings.length > 0 ? 1 : 0;
}

async function fuzzTarget(targetPath, opts, rngState) {
  const targetName = basename(targetPath, '.js');
  const corpusDir = join(__dirname, 'corpus', targetName);
  const pool = loadCorpus(corpusDir);
  const favored = [];
  const startMs = Date.now();
  const deadlineMs = startMs + opts.maxTotalTimeSec * 1000;
  const runner = new FuzzWorkerSession(targetPath, opts.timeoutMs, opts.coverage);

  let execs = 0;
  let totalCoveredEdges = 0;

  async function handleFailure(rawInput, failure) {
    const minBuf = await minimizeInput(targetPath, rawInput, opts.timeoutMs, opts.minimizeMaxMs);
    const { binPath } = saveCrashArtifacts(opts, targetName, rawInput, minBuf, failure);
    console.error(
      `[ClusterFuzzLite] FAIL ${targetName} (${failure.kind}) at exec ${execs}: ${failure.message} ` +
      `(saved minimized ${minBuf.length}B [from ${rawInput.length}B] -> ${binPath})`
    );
    return {
      target: targetName,
      targetUri: `fuzz/${targetName}.js`,
      kind: failure.kind,
      message: failure.message,
      minimizedBytes: minBuf.length,
      artifactPath: binPath
    };
  }

  try {
    await runner.start();

    // 1. Execute initial seed corpus 1-by-1 to attribute baseline coverage
    for (const seed of pool) {
      if (opts.maxRuns > 0 && execs >= opts.maxRuns) break;
      const res = await runner.runOne(seed);
      execs++;
      if (res && (res.type === 'timeout' || res.type === 'crash' || res.failure)) {
        return await handleFailure(res.input || seed, res.failure);
      }
      totalCoveredEdges = Math.max(totalCoveredEdges, res.totalCoveredEdges || 0);
      if (res.newEdges > 0) {
        favored.push(seed);
      }
    }

    // 2. Coverage-guided mutation loop (batches of 8; individual attribution on new edges)
    const batchSize = 8;
    while (Date.now() < deadlineMs && (opts.maxRuns === 0 || execs < opts.maxRuns)) {
      const count = opts.maxRuns > 0 ? Math.min(batchSize, opts.maxRuns - execs) : batchSize;
      const batch = [];
      for (let i = 0; i < count; i++) {
        const useFavored = favored.length > 0 && (nextRng(rngState) % 4) !== 0;
        const sourcePool = useFavored ? favored : pool;
        const base = sourcePool[nextRng(rngState) % sourcePool.length];
        batch.push(mutateBuffer(base, rngState, opts.maxLen));
      }

      const res = await runner.runBatch(batch);
      if (res && (res.type === 'timeout' || res.type === 'crash' || res.failure)) {
        execs += (res.index !== undefined ? res.index + 1 : 1);
        const failingBuf = res.input || batch[res.index || 0] || Buffer.alloc(0);
        return await handleFailure(failingBuf, res.failure);
      }

      execs += res.executed || batch.length;
      totalCoveredEdges = Math.max(totalCoveredEdges, res.totalCoveredEdges || 0);

      // Promote inputs from batches that discovered new V8 basic-block edges
      if (res.newEdges > 0) {
        for (const candidate of batch) {
          if (pool.length < 1024) pool.push(candidate);
          if (favored.length < 256) favored.push(candidate);
        }
      }
    }

    const elapsedSec = Math.max(0.001, (Date.now() - startMs) / 1000).toFixed(2);
    console.log(
      `[ClusterFuzzLite] PASS ${targetName}: ${execs} execs in ${elapsedSec}s ` +
      `(covEdges=${totalCoveredEdges}, corpus=${pool.length}, favored=${favored.length})`
    );
    return null;
  } finally {
    await runner.stop();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.replayPaths.length > 0) {
    const code = await runReplayMode(opts);
    process.exit(code);
  }

  const findings = [];
  const rngState = new Uint32Array([0x9e3779b9]);

  for (const targetPath of opts.targets) {
    const finding = await fuzzTarget(targetPath, opts, rngState);
    if (finding) findings.push(finding);
  }

  if (opts.sarifOut) {
    writeSarif(opts.sarifOut, findings);
  }

  if (findings.length > 0) {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[ClusterFuzzLite] Fatal runner error:', err);
    process.exit(1);
  });
}

module.exports = {
  FuzzWorkerSession,
  minimizeInput,
  mutateBuffer,
  parseArgs,
  runReplayMode
};
