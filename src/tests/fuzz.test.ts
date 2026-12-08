import test from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT_DIR = join(__dirname, '../..');
const FUZZ_DIR = join(ROOT_DIR, 'fuzz');
const OSS_FUZZ_DIR = join(ROOT_DIR, 'oss-fuzz');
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

test('OSS-Fuzz configuration files (project.yaml, Dockerfile, build.sh) are valid', () => {
  const projectYamlPath = join(OSS_FUZZ_DIR, 'project.yaml');
  const dockerfilePath = join(OSS_FUZZ_DIR, 'Dockerfile');
  const buildShPath = join(OSS_FUZZ_DIR, 'build.sh');

  assert.ok(existsSync(projectYamlPath), 'oss-fuzz/project.yaml must exist');
  assert.ok(existsSync(dockerfilePath), 'oss-fuzz/Dockerfile must exist');
  assert.ok(existsSync(buildShPath), 'oss-fuzz/build.sh must exist');

  const projectYaml = readFileSync(projectYamlPath, 'utf8');
  assert.ok(projectYaml.includes('language: javascript'), 'project.yaml must target language: javascript');
  assert.ok(projectYaml.includes('libfuzzer'), 'project.yaml must configure libfuzzer engine');
  assert.ok(projectYaml.includes('sanitizers:') && projectYaml.includes('none'), 'project.yaml must set sanitizers: none');

  const dockerfile = readFileSync(dockerfilePath, 'utf8');
  assert.ok(dockerfile.includes('gcr.io/oss-fuzz-base/base-builder-javascript@sha256:'), 'Dockerfile must pin OSS-Fuzz JS base image by sha256 digest');
  assert.ok(dockerfile.includes('COPY build.sh $SRC/build.sh'), 'Dockerfile must copy build.sh to $SRC');

  const fuzzPkgPath = join(FUZZ_DIR, 'package.json');
  const fuzzLockPath = join(FUZZ_DIR, 'package-lock.json');
  assert.ok(existsSync(fuzzPkgPath), 'fuzz/package.json must exist');
  assert.ok(existsSync(fuzzLockPath), 'fuzz/package-lock.json must exist for deterministic pinned installs');
  const fuzzPkg = JSON.parse(readFileSync(fuzzPkgPath, 'utf8'));
  assert.ok(fuzzPkg?.devDependencies?.['@jazzer.js/core'], 'fuzz/package.json must pin @jazzer.js/core');

  const buildSh = readFileSync(buildShPath, 'utf8');
  assert.ok(buildSh.includes('compile_javascript_fuzzer'), 'build.sh must invoke compile_javascript_fuzzer');
  assert.ok(buildSh.includes('ci --ignore-scripts'), 'build.sh must use deterministic npm ci --ignore-scripts from lockfile');
  assert.ok(buildSh.includes('FUZZ_DIR="fuzz"'), 'build.sh FUZZ_DIR must point to fuzz/ where fuzz_*.js targets live');

  // Verify ClusterFuzzLite integration directory (.clusterfuzzlite/)
  const cflYamlPath = join(CFLITE_DIR, 'project.yaml');
  const cflDockerPath = join(CFLITE_DIR, 'Dockerfile');
  const cflBuildPath = join(CFLITE_DIR, 'build.sh');
  assert.ok(existsSync(cflYamlPath), '.clusterfuzzlite/project.yaml must exist');
  assert.ok(existsSync(cflDockerPath), '.clusterfuzzlite/Dockerfile must exist');
  assert.ok(existsSync(cflBuildPath), '.clusterfuzzlite/build.sh must exist');

  const cflYaml = readFileSync(cflYamlPath, 'utf8');
  assert.ok(cflYaml.includes('language: javascript'), '.clusterfuzzlite/project.yaml must target language: javascript');
  assert.ok(cflYaml.includes('libfuzzer'), '.clusterfuzzlite/project.yaml must configure libfuzzer');

  const cflDocker = readFileSync(cflDockerPath, 'utf8');
  assert.ok(cflDocker.includes('gcr.io/oss-fuzz-base/base-builder-javascript@sha256:'), '.clusterfuzzlite/Dockerfile must pin base-builder-javascript by sha256');
  assert.ok(cflDocker.includes('COPY .clusterfuzzlite/build.sh $SRC/build.sh'), '.clusterfuzzlite/Dockerfile must copy .clusterfuzzlite/build.sh');

  const cflBuild = readFileSync(cflBuildPath, 'utf8');
  assert.ok(cflBuild.includes('compile_javascript_fuzzer'), '.clusterfuzzlite/build.sh must invoke compile_javascript_fuzzer');
  assert.ok(cflBuild.includes('ci --ignore-scripts'), '.clusterfuzzlite/build.sh must install pinned deps with npm ci --ignore-scripts');
  assert.ok(cflBuild.includes('FUZZ_DIR="fuzz"'), '.clusterfuzzlite/build.sh FUZZ_DIR must point to fuzz/');
});

test('OSS-Fuzz targets execute cleanly against seed corpora and deterministic mutations', () => {
  assert.ok(existsSync(FUZZ_DIR), 'fuzz directory must exist');
  const targets = readdirSync(FUZZ_DIR)
    .filter((f) => f.startsWith('fuzz_') && f.endsWith('.js'))
    .sort();

  assert.ok(targets.length >= 4, `Expected at least 4 fuzz targets, found ${targets.length}`);

  for (const targetFile of targets) {
    const targetName = targetFile.replace(/\.js$/, '');
    const targetMod = require(join(FUZZ_DIR, targetFile));
    assert.strictEqual(typeof targetMod.fuzz, 'function', `${targetFile} must export module.exports.fuzz`);

    // Exercise empty buffer & edge lengths first
    targetMod.fuzz(Buffer.alloc(0));
    targetMod.fuzz(Buffer.from([0x00]));
    targetMod.fuzz(Buffer.from([0xff, 0xfe, 0xfd, 0x0a, 0x0d]));

    // Exercise seed corpus entries line-by-line and as full buffers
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

    // Run 250 deterministic pseudo-random byte mutations per target
    for (let i = 0; i < 250; i++) {
      const len = (i * 37) % 1024;
      const mutated = nextDeterministicBytes(i + targetName.length * 1000, len);
      targetMod.fuzz(mutated);
    }

    assert.strictEqual(({} as any).polluted, undefined, `Object.prototype must remain clean after fuzzing ${targetName}`);
  }
});
