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
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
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
  assert.equal(res.status, 0, `${res.stderr}${res.stdout}`);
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
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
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

test('install-hooks refuses symlinked .claude, home targets, global hooksPath, and backs up replaced hooks', (t) => {
  const repo = makeGitRepo(t);
  // Symlinked .claude would redirect the write outside the repository.
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-install-outside-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  try {
    fs.symlinkSync(elsewhere, path.join(repo, '.claude'), 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip(`symlinks unavailable: ${error.code}`);
    throw error;
  }
  const symlinked = spawnSync(process.execPath, [installer, repo, '--claude', '--compact'], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(symlinked.status, 1);
  assert.match(symlinked.stdout + symlinked.stderr, /symlinked \.claude/);
  assert.equal(fs.existsSync(path.join(elsewhere, 'settings.json')), false);
  fs.unlinkSync(path.join(repo, '.claude'));

  // Refuse the home directory and non-root targets.
  const home = spawnSync(process.execPath, [installer, os.homedir(), '--claude', '--compact'], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(home.status, 1);
  const subdir = spawnSync(process.execPath, [installer, path.join(repo, 'sub'), '--claude', '--compact'], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(subdir.status, 1);

  // A global core.hooksPath must not leak the hook into other repositories.
  // A global core.hooksPath must not leak the hook into other repositories. It is simulated the
  // way git actually reads it — the per-user config file under HOME — because the GIT_CONFIG_GLOBAL
  // override is now stripped from every git subprocess: it is an environment-driven injection
  // channel (it can carry core.sshCommand), not a legitimate configuration surface.
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-home-'));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const globalHooks = path.join(fakeHome, 'global-hooks');
  const configFile = path.join(fakeHome, '.gitconfig');
  // Write through git: a raw Windows path contains backslashes, which git config treats as escapes.
  const configWrite = spawnSync('git', ['config', '--file', configFile, 'core.hooksPath', globalHooks], { encoding: 'utf8', shell: false });
  assert.equal(configWrite.status, 0, configWrite.stderr);
  const escaped = spawnSync(process.execPath, [installer, repo, '--git', '--compact'], {
    cwd: root, encoding: 'utf8', shell: false, env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
  });
  assert.equal(escaped.status, 1, escaped.stdout + escaped.stderr);
  assert.match(escaped.stdout + escaped.stderr, /escapes the repository git dir/);
  assert.equal(fs.existsSync(path.join(globalHooks, 'pre-commit')), false);

  // Replacing a user-managed hook with --force keeps a backup.
  const hookPath = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, '#!/bin/sh\necho user-managed\n');
  const replaced = spawnSync(process.execPath, [installer, repo, '--git', '--force', '--compact'], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(replaced.status, 0, replaced.stderr);
  const payload = JSON.parse(replaced.stdout);
  const preCommit = payload.actions.find((action) => action.target === 'git:pre-commit');
  assert.equal(preCommit.status, 'UPDATED');
  assert.ok(preCommit.backup && fs.existsSync(preCommit.backup), JSON.stringify(preCommit));
  assert.match(fs.readFileSync(preCommit.backup, 'utf8'), /user-managed/);

  // Uninstall removes only managed hooks and the managed Claude entries.
  const claude = spawnSync(process.execPath, [installer, repo, '--claude', '--compact'], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(claude.status, 0, claude.stderr);
  const removed = spawnSync(process.execPath, [installer, repo, '--claude', '--git', '--uninstall', '--compact'], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(removed.status, 0, removed.stderr);
  const removedPayload = JSON.parse(removed.stdout);
  assert.equal(removedPayload.uninstall, true);
  assert.equal(removedPayload.actions.find((action) => action.target === 'git:pre-commit').status, 'REMOVED');
  assert.equal(fs.existsSync(hookPath), false);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'));
  const commands = JSON.stringify(settings.hooks || {});
  assert.equal(commands.includes('hook-runner.mjs'), false, commands);
});
test('installed Claude hook entries block on failure and pin absolute commands', (t) => {
  const repo = makeGitRepo(t);
  const result = spawnSync(process.execPath, [installer, repo, '--claude', '--compact'], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(result.status, 0, result.stderr);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'));
  const preToolUse = settings.hooks.PreToolUse[0].hooks[0];
  const stop = settings.hooks.Stop[0].hooks[0];
  for (const hook of [preToolUse, stop]) {
    assert.equal(hook.onFailure, 'block');
    assert.equal(typeof hook.timeout, 'number');
    assert.ok(path.isAbsolute(hook.command.split('"')[1]), hook.command);
  }
  // SessionStart is informational: a failing preflight must not block the session.
  assert.equal('onFailure' in settings.hooks.SessionStart[0].hooks[0], false);
});

test('install-hooks accepts the common hooks dir of a linked worktree', (t) => {
  const repo = makeGitRepo(t);
  const worktree = path.join(path.dirname(repo), `wt-${Date.now()}`);
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  git(repo, 'worktree', 'add', '-q', '-b', 'install-probe', worktree);
  const result = spawnSync(process.execPath, [installer, worktree, '--git', '--compact'], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.ok(payload.actions.every((action) => action.status !== 'SKIPPED_SYMLINK'));
  assert.ok(fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-push')));
});
test('install-hooks replaces an older managed entry instead of appending a weaker duplicate', (t) => {
  const repo = makeGitRepo(t);
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: `node "${root}/scripts/hook-runner.mjs" pre-tool-use --compact` }] }],
    },
  }));
  const result = spawnSync(process.execPath, [installer, repo, '--claude', '--compact'], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.actions.find((action) => action.target === 'claude').upgraded >= 1, true, JSON.stringify(payload));
  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'));
  const entries = settings.hooks.PreToolUse;
  assert.equal(entries.length, 1, JSON.stringify(entries));
  assert.equal(entries[0].hooks[0].onFailure, 'block');
});
test('upgrading a managed entry keeps user hooks that share it', (t) => {
  const repo = makeGitRepo(t);
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [{
        matcher: 'Edit|Write|MultiEdit|NotebookEdit',
        hooks: [
          { type: 'command', command: `node "${root}/scripts/hook-runner.mjs" pre-tool-use --compact` },
          { type: 'command', command: 'echo USER-HOOK' },
        ],
      }],
    },
  }));
  const result = spawnSync(process.execPath, [installer, repo, '--claude', '--compact'], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(result.status, 0, result.stderr);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'));
  const commands = JSON.stringify(settings.hooks.PreToolUse);
  assert.ok(commands.includes('USER-HOOK'), commands);
  assert.equal((commands.match(/hook-runner\.mjs/g) || []).length, 1, commands);
  assert.ok(commands.includes('onFailure'), commands);
});

test('audit: uninstall removes only managed commands in a mixed entry', async () => {
  const {buildClaudeHookEntries,removeClaudeManagedEntries}=await import('../lib/install-hooks.mjs');
  const desired=buildClaudeHookEntries(root);
  const user={type:'command',command:'echo user-hook'};
  desired.PreToolUse[0].hooks.push(user);
  const result=removeClaudeManagedEntries({hooks:desired},root);
  assert.deepEqual(result.merged.hooks.PreToolUse,[{matcher:'Edit|Write|MultiEdit|NotebookEdit',hooks:[user]}]);
});
