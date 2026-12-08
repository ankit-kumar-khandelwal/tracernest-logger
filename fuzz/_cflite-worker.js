'use strict';

/**
 * Isolated Worker thread for dependency-free ClusterFuzzLite execution.
 *
 * Responsibilities:
 * - Captures sync throws, rejected Promises, uncaughtException, and unhandledRejection.
 * - Records live input bytes + start timestamp into SharedArrayBuffer for parent timeout watchdog.
 * - Collects V8 precise basic-block coverage via built-in `node:inspector` to guide corpus growth.
 */

const inspector = require('node:inspector');
const { parentPort, workerData } = require('node:worker_threads');

const {
  targetPath,
  sharedBuffer,
  maxInputBytes,
  enableCoverage
} = workerData;

const header = new Int32Array(sharedBuffer, 0, 4);
const payload = new Uint8Array(sharedBuffer, 16, maxInputBytes);

let activeFailure = null;
let targetMod = null;
let session = null;
const seenCoverage = new Uint8Array(65536);
let totalCoveredEdges = 0;

function recordFailure(kind, err) {
  if (!activeFailure) {
    const msg = err && err.message ? err.message : String(err);
    const stack = err && err.stack ? err.stack : msg;
    activeFailure = { kind, message: msg, stack };
  }
}

process.on('uncaughtException', (err) => {
  recordFailure('uncaughtException', err);
});

process.on('unhandledRejection', (reason) => {
  recordFailure('unhandledRejection', reason);
});

function fnv1a32(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function bucketCount(count) {
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count === 2) return 2;
  if (count <= 4) return 4;
  if (count <= 8) return 8;
  if (count <= 16) return 16;
  if (count <= 32) return 32;
  if (count <= 64) return 64;
  return 128;
}

function initInspectorCoverage() {
  if (!enableCoverage) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      session = new inspector.Session();
      session.connect();
      session.post('Profiler.enable', () => {
        session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true }, () => {
          resolve();
        });
      });
    } catch {
      session = null;
      resolve();
    }
  });
}

function collectNewCoverageEdges() {
  if (!session) return Promise.resolve(0);
  return new Promise((resolve) => {
    try {
      session.post('Profiler.takePreciseCoverage', (err, res) => {
        if (err || !res || !Array.isArray(res.result)) {
          return resolve(0);
        }
        let newlyDiscovered = 0;
        for (const script of res.result) {
          const url = script.url || '';
          // Focus coverage signal on project source modules & fuzz harnesses
          if (!url || url.startsWith('node:') || url.includes('_cflite-worker.js') || url.includes('run-cflite.js')) {
            continue;
          }
          const scriptHash = fnv1a32(url);
          const funcs = script.functions || [];
          for (const fn of funcs) {
            const ranges = fn.ranges || [];
            for (const r of ranges) {
              if (!r.count || r.count <= 0) continue;
              const edgeKey = (scriptHash ^ (r.startOffset * 2654435761) ^ (r.endOffset * 2246822519)) & 0xffff;
              const bucket = bucketCount(r.count);
              if ((seenCoverage[edgeKey] & bucket) === 0) {
                if (seenCoverage[edgeKey] === 0) {
                  totalCoveredEdges++;
                }
                seenCoverage[edgeKey] |= bucket;
                newlyDiscovered++;
              }
            }
          }
        }
        resolve(newlyDiscovered);
      });
    } catch {
      resolve(0);
    }
  });
}

async function runSingleInput(buf) {
  activeFailure = null;
  const len = Math.min(buf.length, maxInputBytes);
  payload.set(buf.subarray(0, len), 0);

  const now = Date.now();
  Atomics.store(header, 3, len);
  Atomics.store(header, 1, Math.floor(now / 0x100000000) | 0);
  Atomics.store(header, 2, now | 0);
  Atomics.store(header, 0, 1);

  try {
    const res = targetMod.fuzz(Buffer.from(buf));
    if (res && typeof res.then === 'function') {
      await res;
    }
    // Flush microtasks/immediates so async uncaught errors inside callbacks surface cleanly
    await new Promise((r) => setImmediate(r));
  } catch (err) {
    recordFailure('exception', err);
  } finally {
    Atomics.store(header, 0, 0);
  }

  return activeFailure;
}

async function boot() {
  targetMod = require(targetPath);
  if (!targetMod || typeof targetMod.fuzz !== 'function') {
    throw new Error(`Fuzz target ${targetPath} must export module.exports.fuzz`);
  }

  await initInspectorCoverage();

  parentPort.on('message', async (msg) => {
    if (!msg) return;

    if (msg.type === 'shutdown') {
      if (session) {
        try { session.disconnect(); } catch {}
      }
      process.exit(0);
    }

    if (msg.type === 'batch') {
      const inputs = msg.inputs || [];
      let batchNewEdges = 0;

      for (let i = 0; i < inputs.length; i++) {
        const buf = Buffer.from(inputs[i]);
        const failure = await runSingleInput(buf);
        if (failure) {
          parentPort.postMessage({
            type: 'crash',
            index: i,
            input: buf,
            failure,
            totalCoveredEdges
          });
          return;
        }
      }

      if (enableCoverage) {
        batchNewEdges = await collectNewCoverageEdges();
      }

      parentPort.postMessage({
        type: 'batch_done',
        executed: inputs.length,
        newEdges: batchNewEdges,
        totalCoveredEdges
      });
      return;
    }

    if (msg.type === 'run_one') {
      const buf = Buffer.from(msg.input || []);
      const failure = await runSingleInput(buf);
      const newEdges = (!failure && enableCoverage) ? await collectNewCoverageEdges() : 0;
      parentPort.postMessage({
        type: 'one_done',
        failure,
        newEdges,
        totalCoveredEdges
      });
    }
  });

  parentPort.postMessage({ type: 'ready' });
}

boot().catch((err) => {
  parentPort.postMessage({
    type: 'boot_error',
    message: err && err.message ? err.message : String(err),
    stack: err && err.stack ? err.stack : String(err)
  });
  process.exit(1);
});
