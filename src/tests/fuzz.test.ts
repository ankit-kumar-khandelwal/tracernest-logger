import test from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT_DIR = join(__dirname, '../..');
const FUZZ_DIR = join(ROOT_DIR, 'fuzz');
const CFLITE_DIR = join(ROOT_DIR, '.clusterfuzzlite');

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
