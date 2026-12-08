#!/usr/bin/env node
'use strict';

/**
 * Squash-merge aware Git 3-way merge driver (`%O %A %B %P`).
 *
 * 1. Runs standard `git merge-file` first (identical behavior for normal merges).
 * 2. When a conflict occurs during `git pull origin main` / `git merge` because an
 *    earlier commit from this branch was squash-merged into `main` while newer local
 *    commits edited the same lines, resolves the true post-squash ancestor blob as
 *    the virtual merge base and retries `git merge-file` cleanly.
 */

const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

function gitOut(args) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

function gitBuf(args) {
  try {
    return execFileSync('git', args, {
      stdio: ['ignore', 'pipe', 'ignore']
    });
  } catch {
    return null;
  }
}

function gitOk(args) {
  const res = spawnSync('git', args, { stdio: 'ignore' });
  return res.status === 0;
}

function runMergeFile(oursPath, basePath, theirsPath) {
  const res = spawnSync(
    'git',
    ['merge-file', '-q', '--', oursPath, basePath, theirsPath],
    { stdio: 'ignore' }
  );
  return res.status === 0;
}

function findVirtualSquashBase(relPath) {
  const mergeHead = gitOut(['rev-parse', '--verify', 'MERGE_HEAD']);
  if (!mergeHead) return null;

  const mergeBase = gitOut(['merge-base', 'HEAD', mergeHead]);
  if (!mergeBase) return null;

  const devRaw = gitOut(['rev-list', '-n', '80', `${mergeBase}..HEAD`]);
  const mainRaw = gitOut(['rev-list', '-n', '40', `${mergeBase}..${mergeHead}`]);
  const devCommits = devRaw ? devRaw.split(/\r?\n/).filter(Boolean) : [];
  const mainCommits = mainRaw ? mainRaw.split(/\r?\n/).filter(Boolean) : [];
  if (devCommits.length === 0 || mainCommits.length === 0) return null;

  // Strategy 1: Exact whole-tree squash-merge match between a commit on main and an ancestor on HEAD
  for (const mSha of mainCommits) {
    for (const dSha of devCommits) {
      if (gitOk(['diff', '--quiet', mSha, dSha])) {
        return dSha;
      }
    }
  }

  // Strategy 2: Per-file match when MERGE_HEAD:<path> already equals an ancestor on HEAD after mergeBase
  if (relPath) {
    const cleanRel = relPath.replace(/\\/g, '/');
    const theirsBlob = gitOut(['rev-parse', '--verify', `${mergeHead}:${cleanRel}`]);
    if (theirsBlob) {
      for (const dSha of devCommits) {
        const devBlob = gitOut(['rev-parse', '--verify', `${dSha}:${cleanRel}`]);
        if (devBlob && devBlob === theirsBlob) {
          return dSha;
        }
      }
    }
  }

  return null;
}

function main() {
  const [, , basePath, oursPath, theirsPath, relPath] = process.argv;
  if (!basePath || !oursPath || !theirsPath) {
    process.exit(1);
  }

  const originalOurs = readFileSync(oursPath);
  const theirsBuf = readFileSync(theirsPath);
  const isBinary = originalOurs.includes(0) || theirsBuf.includes(0);

  if (!isBinary && runMergeFile(oursPath, basePath, theirsPath)) {
    process.exit(0);
  }

  // Save default conflicted output (if text) so genuine conflicts stay untouched
  const defaultConflicted = isBinary ? null : readFileSync(oursPath);

  const virtualCommit = findVirtualSquashBase(relPath);
  if (!virtualCommit) {
    if (defaultConflicted) writeFileSync(oursPath, defaultConflicted);
    process.exit(1);
  }

  const cleanRel = (relPath || '').replace(/\\/g, '/');
  const virtualBuf = cleanRel ? gitBuf(['show', `${virtualCommit}:${cleanRel}`]) : null;
  const effectiveBase = virtualBuf || Buffer.alloc(0);

  // If binary and incoming matches virtual base, our newer local bytes win cleanly
  if (isBinary) {
    if (effectiveBase.equals(theirsBuf)) {
      writeFileSync(oursPath, originalOurs);
      process.exit(0);
    }
    process.exit(1);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'tn-git-merge-'));
  const vBasePath = join(tmpDir, 'base');
  try {
    writeFileSync(vBasePath, effectiveBase);
    writeFileSync(oursPath, originalOurs);

    if (runMergeFile(oursPath, vBasePath, theirsPath)) {
      process.exit(0);
    }

    // Fall back cleanly if virtual merge still produced genuine line-level conflict
    process.exit(1);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
