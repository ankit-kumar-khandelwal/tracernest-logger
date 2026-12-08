#!/usr/bin/env node
'use strict';

/**
 * Conflict-free sync against origin/main (and origin/<branch>) that preserves
 * published remote history so `git push origin <branch>` remains a clean fast-forward.
 */

const { execFileSync, spawnSync } = require('node:child_process');

const REMOTE = process.argv[2] || 'origin';
const TARGET_BRANCH = process.argv[3] || 'main';
const UPSTREAM = `${REMOTE}/${TARGET_BRANCH}`;

function git(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function gitStatusOk(args) {
  const res = spawnSync('git', args, { stdio: 'ignore' });
  return res.status === 0;
}

function runInherited(args) {
  const res = spawnSync('git', args, { stdio: 'inherit' });
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

function main() {
  const currentBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const isDirty = git(['status', '--porcelain']).length > 0;
  let stashed = false;

  try {
    if (isDirty) {
      console.log('[git-sync] Stashing uncommitted local changes...');
      runInherited(['stash', 'push', '--include-untracked', '-m', 'git-sync-autostash']);
      stashed = true;
    }

    console.log(`[git-sync] Fetching ${REMOTE} --prune...`);
    runInherited(['fetch', REMOTE, '--prune']);

    if (gitStatusOk(['merge-base', '--is-ancestor', UPSTREAM, 'HEAD'])) {
      console.log(`[git-sync] '${currentBranch}' already contains all commits from '${UPSTREAM}'.`);
    } else {
      // Check whether UPSTREAM is tree-identical to an ancestor already on HEAD (squash merge)
      const candidatesRaw = git(['rev-list', '-n', '100', 'HEAD']);
      const candidates = candidatesRaw ? candidatesRaw.split(/\r?\n/).filter(Boolean) : [];
      const squashMatched = candidates.some((sha) => gitStatusOk(['diff', '--quiet', UPSTREAM, sha]));

      if (squashMatched) {
        console.log(`[git-sync] Recording squash-matched merge with '${UPSTREAM}' (preserving remote ancestry)...`);
        runInherited(['merge', '-s', 'ours', '--no-edit', '-m', `Merge ${UPSTREAM} into ${currentBranch}`, UPSTREAM]);
      } else {
        console.log(`[git-sync] Merging '${UPSTREAM}' into '${currentBranch}'...`);
        runInherited(['merge', '--no-edit', UPSTREAM]);
      }
    }

    const remoteSelf = `${REMOTE}/${currentBranch}`;
    if (currentBranch !== TARGET_BRANCH && gitStatusOk(['rev-parse', '--verify', remoteSelf])) {
      if (!gitStatusOk(['merge-base', '--is-ancestor', remoteSelf, 'HEAD'])) {
        console.log(`[git-sync] Merging '${remoteSelf}' into '${currentBranch}'...`);
        runInherited(['merge', '--no-edit', remoteSelf]);
      }
    }

    if (currentBranch !== TARGET_BRANCH) {
      gitStatusOk(['branch', '-f', TARGET_BRANCH, UPSTREAM]);
    }

    console.log(`[git-sync] Done. '${currentBranch}' is cleanly synced and ready for fast-forward push.`);
  } finally {
    if (stashed) {
      console.log('[git-sync] Restoring stashed local changes...');
      const pop = spawnSync('git', ['stash', 'pop'], { stdio: 'inherit' });
      if (pop.status !== 0) {
        console.error('[git-sync] Note: Automatic stash pop hit a conflict; resolve manually or check `git stash list`.');
      }
    }
  }
}

main();
