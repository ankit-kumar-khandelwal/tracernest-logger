#!/usr/bin/env node
'use strict';

/**
 * Conflict-free sync against origin/main when GitHub PRs are squash-merged.
 *
 * Detects whether origin/main is a squash-merge of an ancestor commit on the
 * current branch and automatically rebases only commits created AFTER that
 * ancestor (`git rebase --onto origin/main <matched_ancestor>`), eliminating
 * duplicate-commit merge conflicts on `git sync` / `git pull-main`.
 */

const { execFileSync, spawnSync } = require('node:child_process');

const REMOTE = process.argv[2] || 'origin';
const TARGET_BRANCH = process.argv[3] || 'main';
const UPSTREAM = `${REMOTE}/${TARGET_BRANCH}`;

function git(args, options = {}) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: options.stdio || ['ignore', 'pipe', 'pipe']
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
    } else if (gitStatusOk(['diff', '--quiet', UPSTREAM, 'HEAD'])) {
      console.log(`[git-sync] '${currentBranch}' tree matches squash-merged '${UPSTREAM}'. Fast-syncing branch pointer...`);
      runInherited(['reset', '--hard', UPSTREAM]);
    } else {
      const candidatesRaw = git(['rev-list', '-n', '100', 'HEAD']);
      const candidates = candidatesRaw ? candidatesRaw.split(/\r?\n/).filter(Boolean) : [];
      let matchedAncestor = null;

      for (const sha of candidates) {
        if (gitStatusOk(['diff', '--quiet', UPSTREAM, sha])) {
          matchedAncestor = sha;
          break;
        }
      }

      if (matchedAncestor) {
        console.log(
          `[git-sync] Detected squash-merged PR (${UPSTREAM} matches ancestor ${matchedAncestor.slice(0, 7)}).`
        );
        console.log(`[git-sync] Rebasing only newer commits onto ${UPSTREAM}...`);
        runInherited(['rebase', '--onto', UPSTREAM, matchedAncestor]);
      } else {
        console.log(`[git-sync] Rebasing '${currentBranch}' onto '${UPSTREAM}'...`);
        runInherited(['rebase', UPSTREAM]);
      }
    }

    if (currentBranch !== TARGET_BRANCH) {
      gitStatusOk(['branch', '-f', TARGET_BRANCH, UPSTREAM]);
    }

    console.log(`[git-sync] Done. '${currentBranch}' is cleanly synced with '${UPSTREAM}'.`);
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
