#!/usr/bin/env node
'use strict';

/**
 * Dependency-free Node.js ClusterFuzzLite Mutation Fuzzer.
 *
 * Uses built-in Node.js modules only (`node:crypto`, `node:fs`, `node:path`)
 * to execute ClusterFuzzLite harnesses across seed corpora and dictionary-guided
 * byte mutations, emitting crash artifacts and optional SARIF 2.1.0 output.
 */

const { createHash, randomBytes } = require('node:crypto');
const { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { basename, join, resolve } = require('node:path');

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
  // xorshift32 PRNG
  let x = state[0] | 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  state[0] = x >>> 0;
  return state[0];
}

function mutateBuffer(base, rngState, maxLen) {
  const src = base.length > 0 ? base : randomBytes(16);
  const op = nextRng(rngState) % 6;
  const buf = Buffer.from(src.subarray(0, maxLen));

  if (op === 0 && buf.length > 0) {
    // Bit/byte flip
    const idx = nextRng(rngState) % buf.length;
    buf[idx] ^= (nextRng(rngState) & 0xff) || 1;
    return buf;
  }
  if (op === 1 && buf.length < maxLen) {
    // Insert dictionary token
    const tok = DICTIONARY_TOKENS[nextRng(rngState) % DICTIONARY_TOKENS.length];
    const pos = buf.length > 0 ? nextRng(rngState) % (buf.length + 1) : 0;
    return Buffer.concat([buf.subarray(0, pos), tok, buf.subarray(pos)]).subarray(0, maxLen);
  }
  if (op === 2 && buf.length > 2) {
    // Byte delete / slice
    const start = nextRng(rngState) % buf.length;
    const delLen = Math.min(buf.length - start, 1 + (nextRng(rngState) % 8));
    return Buffer.concat([buf.subarray(0, start), buf.subarray(start + delLen)]);
  }
  if (op === 3) {
    // Splice with another dictionary token + random tail
    const tok = DICTIONARY_TOKENS[nextRng(rngState) % DICTIONARY_TOKENS.length];
    const extraLen = nextRng(rngState) % 64;
    return Buffer.concat([tok, buf.subarray(0, extraLen), randomBytes(extraLen % 16)]).subarray(0, maxLen);
  }
  if (op === 4 && buf.length > 0) {
    // Duplicate chunk (triggers ReDoS / depth limits if unguarded)
    const repeatCount = 2 + (nextRng(rngState) % 6);
    const chunk = buf.subarray(0, Math.min(buf.length, 64));
    return Buffer.concat(Array(repeatCount).fill(chunk)).subarray(0, maxLen);
  }
  // Fresh random bytes bounded to maxLen
  return randomBytes(1 + (nextRng(rngState) % Math.min(maxLen, 512)));
}

function loadCorpus(corpusDir) {
  const seeds = [
    Buffer.alloc(0),
    Buffer.from([0x00]),
    Buffer.from([0xff, 0xfe, 0x0a, 0x0d])
  ];
  if (!corpusDir || !existsSync(corpusDir)) return seeds;

  for (const name of readdirSync(corpusDir)) {
    const p = join(corpusDir, name);
    try {
      const raw = readFileSync(p);
      seeds.push(raw);
      for (const line of raw.toString('utf8').split(/\r?\n/)) {
        if (line) seeds.push(Buffer.from(line, 'utf8'));
      }
    } catch {
      // Skip non-file entries
    }
  }
  return seeds;
}

function parseArgs(argv) {
  const opts = {
    targets: [],
    maxTotalTimeSec: 15,
    maxRuns: 0,
    maxLen: 4096,
    artifactPrefix: join(__dirname, 'artifacts', 'crash-'),
    sarifOut: ''
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--max-seconds=')) {
      opts.maxTotalTimeSec = Math.max(1, parseInt(arg.split('=')[1], 10) || 15);
    } else if (arg.startsWith('--max-runs=')) {
      opts.maxRuns = Math.max(0, parseInt(arg.split('=')[1], 10) || 0);
    } else if (arg.startsWith('--max-len=')) {
      opts.maxLen = Math.max(64, parseInt(arg.split('=')[1], 10) || 4096);
    } else if (arg.startsWith('--artifact-prefix=')) {
      opts.artifactPrefix = arg.slice('--artifact-prefix='.length);
    } else if (arg.startsWith('--sarif-out=')) {
      opts.sarifOut = arg.slice('--sarif-out='.length);
    } else if (!arg.startsWith('-')) {
      opts.targets.push(arg);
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
            version: '1.0.0',
            rules: [
              {
                id: 'CFL-FUZZ-EXCEPTION',
                shortDescription: { text: 'ClusterFuzzLite fuzzing harness failure' }
              }
            ]
          }
        },
        results: findings.map((f) => ({
          ruleId: 'CFL-FUZZ-EXCEPTION',
          level: 'error',
          message: { text: `${f.target}: ${f.message}` },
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

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const findings = [];
  const rngState = new Uint32Array([0x9e3779b9]);

  for (const targetArg of opts.targets) {
    const absTarget = resolve(targetArg);
    const targetName = basename(absTarget, '.js');
    const targetMod = require(absTarget);
    if (typeof targetMod.fuzz !== 'function') {
      throw new Error(`Fuzz target ${absTarget} does not export .fuzz(Buffer)`);
    }

    const corpusDir = join(__dirname, 'corpus', targetName);
    const pool = loadCorpus(corpusDir);
    const startMs = Date.now();
    const deadlineMs = startMs + opts.maxTotalTimeSec * 1000;
    let execs = 0;

    try {
      // 1. Deterministic seed corpus pass
      for (const seed of pool) {
        targetMod.fuzz(seed);
        execs++;
      }

      // 2. Timed / bounded mutation pass
      while (Date.now() < deadlineMs && (opts.maxRuns === 0 || execs < opts.maxRuns)) {
        const base = pool[nextRng(rngState) % pool.length];
        const mutated = mutateBuffer(base, rngState, opts.maxLen);
        targetMod.fuzz(mutated);
        execs++;

        if (pool.length < 512 && (execs % 64 === 0)) {
          pool.push(mutated);
        }
      }

      const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
      console.log(`[ClusterFuzzLite] PASS ${targetName}: ${execs} executions in ${elapsedSec}s`);
    } catch (err) {
      const digest = createHash('sha256').update(String(err && err.stack ? err.stack : err)).digest('hex').slice(0, 12);
      const artifactDir = resolve(opts.artifactPrefix, '..');
      if (!existsSync(artifactDir)) mkdirSync(artifactDir, { recursive: true });
      const crashFile = `${opts.artifactPrefix}${targetName}-${digest}`;
      writeFileSync(crashFile, String(err && err.stack ? err.stack : err), 'utf8');
      console.error(`[ClusterFuzzLite] FAIL ${targetName} at exec ${execs}: ${err && err.message ? err.message : err}`);
      findings.push({
        target: targetName,
        targetUri: `fuzz/${targetName}.js`,
        message: err && err.message ? err.message : String(err)
      });
    }
  }

  if (opts.sarifOut) {
    writeSarif(opts.sarifOut, findings);
  }

  if (findings.length > 0) {
    process.exit(1);
  }
}

main();
