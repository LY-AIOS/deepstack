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

test('installed git pre-push hook forwards remote args and stdin to block tags/wrong-remote and allow valid push', (t) => {
  if (process.platform === 'win32') {
    // Git for Windows executes POSIX sh hooks with /bin/sh; keep POSIX E2E here and cover hook-runner CLI cross-platform.
    t.skip('POSIX sh git hook execution test skipped on win32');
    return;
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-git-e2e-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const remote = path.join(home, 'origin.git');
  const remote2 = path.join(home, 'other.git');
  const repo = path.join(home, 'work');
  git(home, 'init', '--bare', '-b', 'main', remote);
  git(home, 'init', '--bare', '-b', 'main', remote2);
  git(home, 'init', '-b', 'main', repo);
  git(repo, 'config', 'user.email', 'e2e@example.test');
  git(repo, 'config', 'user.name', 'e2e');
  fs.writeFileSync(
    path.join(repo, 'deepstack.config.json'),
    JSON.stringify({ git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'origin', writerPolicy: 'none' } }),
  );
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'seed');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'remote', 'add', 'other', remote2);
  git(repo, 'push', '-u', 'origin', 'main');

  git(repo, 'switch', '-c', 'feat/hook-e2e');
  git(repo, 'push', '-u', 'origin', 'feat/hook-e2e');

  const inst = spawnSync(process.execPath, [installer, repo, '--git', '--compact'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(inst.status, 0, inst.stderr);

  const preflight = spawnSync(process.execPath, [path.join(root, 'scripts/scm-workflow.mjs'), 'preflight', repo], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(preflight.status, 0, preflight.stderr || preflight.stdout);

  fs.writeFileSync(path.join(repo, 'feature.txt'), 'hello\n');
  git(repo, 'add', 'feature.txt');
  git(repo, 'commit', '-m', 'feat commit');
  git(repo, 'tag', 'v9.9.9');

  const env = { ...process.env, DEEPSTACK_ROOT: root };
  const tagPush = spawnSync('git', ['push', 'origin', 'v9.9.9'], { cwd: repo, env, encoding: 'utf8' });
  assert.notEqual(tagPush.status, 0, 'tag push must be blocked by pre-push hook');

  const otherRemotePush = spawnSync('git', ['push', 'other', 'feat/hook-e2e'], { cwd: repo, env, encoding: 'utf8' });
  assert.notEqual(otherRemotePush.status, 0, 'wrong remote push must be blocked by pre-push hook');

  const validPush = spawnSync('git', ['push', 'origin', 'feat/hook-e2e'], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(validPush.status, 0, validPush.stderr || validPush.stdout);
});
