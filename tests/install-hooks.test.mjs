import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installer = path.join(root, 'scripts/install-hooks.mjs');

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false });
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function makeGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'install@example.test');
  git(dir, 'config', 'user.name', 'install');
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-m', 'seed');
  return dir;
}

test('install-hooks --dry-run previews without creating files', (t) => {
  const repo = makeGitRepo(t);
  const res = spawnSync(process.execPath, [installer, repo, '--claude', '--git', '--dry-run', '--compact'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.dryRun, true);
  assert.equal(out.actions.every((a) => a.status === 'DRY_RUN'), true);
  assert.equal(fs.existsSync(path.join(repo, '.claude/settings.json')), false);
  assert.equal(fs.existsSync(path.join(repo, '.git/hooks/pre-commit')), false);
  assert.equal(fs.existsSync(path.join(repo, '.git/hooks/pre-push')), false);
});

test('install-hooks --claude merges settings safely and stays idempotent', (t) => {
  const repo = makeGitRepo(t);
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.claude/settings.json'),
    JSON.stringify({
      customKey: 'keep-me',
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }],
      },
    }),
  );

  const first = spawnSync(process.execPath, [installer, repo, '--claude', '--compact'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(first.status, 0, first.stderr);
  const firstOut = JSON.parse(first.stdout);
  assert.equal(firstOut.actions[0].status, 'UPDATED');
  assert.equal(firstOut.actions[0].added, 3);

  const saved = JSON.parse(fs.readFileSync(path.join(repo, '.claude/settings.json'), 'utf8'));
  assert.equal(saved.customKey, 'keep-me');
  assert.equal(saved.hooks.SessionStart.length, 2);
  assert.equal(saved.hooks.PreToolUse.length, 1);
  assert.equal(saved.hooks.Stop.length, 1);

  const second = spawnSync(process.execPath, [installer, repo, '--claude', '--compact'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(second.status, 0, second.stderr);
  const secondOut = JSON.parse(second.stdout);
  assert.equal(secondOut.actions[0].status, 'UNCHANGED');
  assert.equal(secondOut.actions[0].added, 0);
  assert.equal(secondOut.actions[0].skipped, 3);
});

test('install-hooks --git installs managed hooks, skips existing without --force, and updates with --force', (t) => {
  const repo = makeGitRepo(t);
  const preCommitPath = path.join(repo, '.git/hooks/pre-commit');
  const prePushPath = path.join(repo, '.git/hooks/pre-push');
  fs.mkdirSync(path.dirname(preCommitPath), { recursive: true });
  fs.writeFileSync(preCommitPath, '#!/bin/sh\necho custom\n');

  const first = spawnSync(process.execPath, [installer, repo, '--git', '--compact'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(first.status, 0, first.stderr);
  const firstOut = JSON.parse(first.stdout);
  const pc = firstOut.actions.find((a) => a.target === 'git:pre-commit');
  const pp = firstOut.actions.find((a) => a.target === 'git:pre-push');
  assert.equal(pc.status, 'SKIPPED_EXISTING');
  assert.equal(pp.status, 'CREATED');
  assert.ok(fs.readFileSync(preCommitPath, 'utf8').includes('echo custom'));
  assert.ok(fs.readFileSync(prePushPath, 'utf8').includes('hook-runner.mjs'));

  const forced = spawnSync(process.execPath, [installer, repo, '--git', '--force', '--compact'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(forced.status, 0, forced.stderr);
  const forcedOut = JSON.parse(forced.stdout);
  assert.equal(forcedOut.actions.find((a) => a.target === 'git:pre-commit').status, 'UPDATED');
  assert.equal(forcedOut.actions.find((a) => a.target === 'git:pre-push').status, 'UNCHANGED');
  assert.ok(fs.readFileSync(preCommitPath, 'utf8').includes('hook-runner.mjs'));
});
