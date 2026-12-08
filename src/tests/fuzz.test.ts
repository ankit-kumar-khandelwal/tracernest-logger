import test from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT_DIR = join(__dirname, '../..');
const FUZZ_DIR = join(ROOT_DIR, 'fuzz');
const CFLITE_DIR = join(ROOT_DIR, '.clusterfuzzlite');
const RUNNER_PATH = join(FUZZ_DIR, 'run-cflite.js');

function nextDeterministicBytes(seedCounter: number, length: number): Buffer {
  const chunks: Buffer[] = [];
  let remaining = length;
  let blockIdx = 0;
  while (remaining > 0) {
    const digest = createHash('sha256')
      .update(`tracernest-fuzz:${seedCounter}:${blockIdx}`)
      .digest();
    chunks.push(digest.subarray(0, Math.min(remaining, digest.length)));
    remaining -= digest.length;
    blockIdx++;
  }
  return Buffer.concat(chunks);
}

test('ClusterFuzzLite configuration files (project.yaml, Dockerfile, build.sh) are valid and dependency-free', () => {
  const cflYamlPath = join(CFLITE_DIR, 'project.yaml');
  const cflDockerPath = join(CFLITE_DIR, 'Dockerfile');
  const cflBuildPath = join(CFLITE_DIR, 'build.sh');

  assert.ok(existsSync(cflYamlPath), '.clusterfuzzlite/project.yaml must exist');
  assert.ok(existsSync(cflDockerPath), '.clusterfuzzlite/Dockerfile must exist');
  assert.ok(existsSync(cflBuildPath), '.clusterfuzzlite/build.sh must exist');
  assert.ok(existsSync(join(FUZZ_DIR, 'run-cflite.js')), 'fuzz/run-cflite.js dependency-free runner must exist');
  assert.ok(existsSync(join(FUZZ_DIR, '_cflite-worker.js')), 'fuzz/_cflite-worker.js worker runtime must exist');
  assert.strictEqual(existsSync(join(FUZZ_DIR, 'package.json')), false, 'fuzz/ must not contain external package.json dependencies');
  assert.strictEqual(existsSync(join(ROOT_DIR, 'oss-fuzz')), false, 'oss-fuzz directory must not exist');

  const cflYaml = readFileSync(cflYamlPath, 'utf8');
  assert.ok(cflYaml.includes('language: javascript'), '.clusterfuzzlite/project.yaml must target language: javascript');
  assert.ok(cflYaml.includes('builtin-node-mutation'), '.clusterfuzzlite/project.yaml must use builtin-node-mutation');

  const cflDocker = readFileSync(cflDockerPath, 'utf8');
  assert.ok(cflDocker.includes('node:22-alpine@sha256:'), '.clusterfuzzlite/Dockerfile must pin Node 22 Alpine by sha256');
  assert.ok(cflDocker.includes('.clusterfuzzlite/build.sh'), '.clusterfuzzlite/Dockerfile must run .clusterfuzzlite/build.sh');

  const cflBuild = readFileSync(cflBuildPath, 'utf8');
  assert.ok(cflBuild.includes('npm ci --ignore-scripts'), '.clusterfuzzlite/build.sh must use locked npm ci --ignore-scripts');
  assert.ok(cflBuild.includes('fuzz/run-cflite.js'), '.clusterfuzzlite/build.sh must execute dependency-free fuzz/run-cflite.js');
  assert.ok(cflBuild.includes('FUZZ_DIR="fuzz"'), '.clusterfuzzlite/build.sh FUZZ_DIR must point to fuzz/');
});

test('ClusterFuzzLite harnesses execute cleanly against seed corpora and deterministic mutations', () => {
  assert.ok(existsSync(FUZZ_DIR), 'fuzz directory must exist');
  const targets = readdirSync(FUZZ_DIR)
    .filter((f) => f.startsWith('fuzz_') && f.endsWith('.js'))
    .sort();

  assert.ok(targets.length >= 4, `Expected at least 4 fuzz targets, found ${targets.length}`);

  for (const targetFile of targets) {
    const targetName = targetFile.replace(/\.js$/, '');
    const targetMod = require(join(FUZZ_DIR, targetFile));
    assert.strictEqual(typeof targetMod.fuzz, 'function', `${targetFile} must export module.exports.fuzz`);

    targetMod.fuzz(Buffer.alloc(0));
    targetMod.fuzz(Buffer.from([0x00]));
    targetMod.fuzz(Buffer.from([0xff, 0xfe, 0xfd, 0x0a, 0x0d]));

    const corpusDir = join(FUZZ_DIR, 'corpus', targetName);
    if (existsSync(corpusDir)) {
      const corpusFiles = readdirSync(corpusDir);
      assert.ok(corpusFiles.length > 0, `Seed corpus for ${targetName} must not be empty`);
      for (const cf of corpusFiles) {
        const raw = readFileSync(join(corpusDir, cf));
        targetMod.fuzz(raw);
        const lines = raw.toString('utf8').split(/\r?\n/).filter(Boolean);
        for (const line of lines) {
          targetMod.fuzz(Buffer.from(line, 'utf8'));
        }
      }
    }

    for (let i = 0; i < 250; i++) {
      const len = (i * 37) % 1024;
      const mutated = nextDeterministicBytes(i + targetName.length * 1000, len);
      targetMod.fuzz(mutated);
    }

    assert.strictEqual(({} as any).polluted, undefined, `Object.prototype must remain clean after fuzzing ${targetName}`);
  }
});

test('ClusterFuzzLite detects sync & async exceptions, preserves crash artifacts, minimizes inputs, and replays fixes', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cflite-crash-'));
  try {
    const crashTarget = join(workDir, 'fuzz_async_bug.js');
    const artifactDir = join(workDir, 'artifacts');
    mkdirSync(artifactDir, { recursive: true });

    // Triggers on `[0xff, 0xfe, 0x0a, 0x0d]` with both a rejected Promise & trailing padding minimizable to 1 byte (0xff)
    writeFileSync(
      crashTarget,
      `'use strict';\nmodule.exports.fuzz = async function(buf) {\n  if (buf.includes(0xff)) {\n    throw new Error('simulated-async-crash');\n  }\n};\n`,
      'utf8'
    );

    const sarifOut = join(artifactDir, 'crash.sarif');
    const res = spawnSync(
      process.execPath,
      [
        RUNNER_PATH,
        crashTarget,
        '--max-runs=20',
        '--timeout-ms=1000',
        '--minimize-ms=2000',
        `--artifact-prefix=${join(artifactDir, 'crash-')}`,
        `--sarif-out=${sarifOut}`
      ],
      { encoding: 'utf8', timeout: 15000 }
    );

    assert.strictEqual(res.status, 1, `Expected runner exit code 1 on crash, got ${res.status}\n${res.stderr}`);
    assert.ok(res.stderr.includes('FAIL fuzz_async_bug'), `Expected FAIL banner in stderr: ${res.stderr}`);

    const files = readdirSync(artifactDir);
    const binFile = files.find((f) => f.startsWith('crash-fuzz_async_bug-') && !f.endsWith('.txt'));
    const metaFile = binFile ? `${binFile}.txt` : '';
    assert.ok(binFile, `Expected saved binary crash input in ${artifactDir}, found: ${files.join(', ')}`);
    assert.ok(files.includes(metaFile), `Expected diagnostic metadata ${metaFile}`);

    // Delta debugging minimizes `[0xff, 0xfe, 0x0a, 0x0d]` down to `[0xff]` (1 byte)
    const savedBytes = readFileSync(join(artifactDir, binFile));
    assert.deepStrictEqual(savedBytes, Buffer.from([0xff]), 'Crash artifact should hold minimized minimal trigger byte [0xff]');

    const sarif = JSON.parse(readFileSync(sarifOut, 'utf8'));
    assert.strictEqual(sarif.runs[0].results.length, 1);
    assert.strictEqual(sarif.runs[0].results[0].ruleId, 'CFL-FUZZ-EXCEPTION');

    // Crash replay against vulnerable target must reproduce (exit 1)
    const replayFail = spawnSync(
      process.execPath,
      [RUNNER_PATH, crashTarget, '--replay', join(artifactDir, binFile), '--timeout-ms=1000'],
      { encoding: 'utf8', timeout: 10000 }
    );
    assert.strictEqual(replayFail.status, 1, 'Replay against vulnerable target must fail with exit code 1');
    assert.ok(replayFail.stderr.includes('REPRODUCED'), `Expected REPRODUCED message in stderr: ${replayFail.stderr}`);

    // Fix target and replay same binary artifact -> must pass (exit 0)
    writeFileSync(crashTarget, `'use strict';\nmodule.exports.fuzz = async function() {};\n`, 'utf8');
    const replayPass = spawnSync(
      process.execPath,
      [RUNNER_PATH, crashTarget, '--replay', join(artifactDir, binFile), '--timeout-ms=1000'],
      { encoding: 'utf8', timeout: 10000 }
    );
    assert.strictEqual(replayPass.status, 0, `Replay against fixed target must exit 0: ${replayPass.stderr}`);
    assert.ok(replayPass.stdout.includes('REPLAY PASS'), `Expected REPLAY PASS message in stdout: ${replayPass.stdout}`);

    // Verify ddmin shrinks a 244-byte padded payload down to exact 'BOOM' bytes
    const { minimizeInput } = require(RUNNER_PATH);
    const ddminTarget = join(workDir, 'fuzz_ddmin.js');
    writeFileSync(
      ddminTarget,
      `'use strict';\nmodule.exports.fuzz = function(buf) {\n  if (buf.includes(Buffer.from('BOOM'))) throw new Error('boom');\n};\n`,
      'utf8'
    );
    const padded = Buffer.concat([Buffer.alloc(120, 0x41), Buffer.from('BOOM'), Buffer.alloc(120, 0x42)]);
    const minimized = await minimizeInput(ddminTarget, padded, 1000, 3000);
    assert.deepStrictEqual(minimized, Buffer.from('BOOM'));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('ClusterFuzzLite enforces timeouts on infinite loops and guides mutations with V8 coverage', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cflite-timeout-'));
  try {
    const hangTarget = join(workDir, 'fuzz_infinite_hang.js');
    const artifactDir = join(workDir, 'artifacts');
    mkdirSync(artifactDir, { recursive: true });

    writeFileSync(
      hangTarget,
      `'use strict';\nmodule.exports.fuzz = function(buf) {\n  if (buf.includes(0xff)) {\n    while (true) {}\n  }\n};\n`,
      'utf8'
    );

    const sarifOut = join(artifactDir, 'timeout.sarif');
    const res = spawnSync(
      process.execPath,
      [
        RUNNER_PATH,
        hangTarget,
        '--max-runs=10',
        '--timeout-ms=120',
        '--minimize-ms=800',
        `--artifact-prefix=${join(artifactDir, 'crash-')}`,
        `--sarif-out=${sarifOut}`
      ],
      { encoding: 'utf8', timeout: 15000 }
    );

    assert.strictEqual(res.status, 1, `Expected exit 1 on timeout, got ${res.status}`);
    const files = readdirSync(artifactDir);
    const timeoutBin = files.find((f) => f.startsWith('timeout-fuzz_infinite_hang-') && !f.endsWith('.txt'));
    assert.ok(timeoutBin, `Expected saved timeout binary input in ${artifactDir}, found: ${files.join(', ')}`);
    const sarif = JSON.parse(readFileSync(sarifOut, 'utf8'));
    assert.strictEqual(sarif.runs[0].results[0].ruleId, 'CFL-FUZZ-TIMEOUT');

    // Verify V8 inspector coverage tracking reports non-zero edges and favored seeds on real target
    const covRes = spawnSync(
      process.execPath,
      [RUNNER_PATH, join(FUZZ_DIR, 'fuzz_safe_regex.js'), '--max-runs=64', '--max-seconds=5'],
      { encoding: 'utf8', timeout: 15000 }
    );
    assert.strictEqual(covRes.status, 0, `Coverage run must succeed: ${covRes.stderr}`);
    const match = covRes.stdout.match(/covEdges=(\d+),\s*corpus=(\d+),\s*favored=(\d+)/);
    assert.ok(match, `Expected coverage summary line in stdout, got: ${covRes.stdout}`);
    assert.ok(Number(match[1]) > 0, `Expected covEdges > 0, got ${match[1]}`);
    assert.ok(Number(match[3]) > 0, `Expected favored > 0, got ${match[3]}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
